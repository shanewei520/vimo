import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ROOT, DATA, APP_PORT, PROXY_PORT, HOSTS, ORIGINS, LOCAL_ORIGIN, BRIDGE_BASE, RELEASE_VERSION, XHS_ARCHIVE_NAME, WECHAT_ARCHIVE_NAME, INSTALLERS } from './config.mjs';
import { prepareCertificates } from './certificates.mjs';
import { createProxy } from './proxy.mjs';
import { normalizeFeed, publicFeed, insideDirectory } from './media.mjs';
import { saveVideo } from './download.mjs';
import { networkStatus, restoreNetwork, enableNetwork, certificateTrusted, setupWechat, untrustCertificate } from './platform.mjs';
import { createExtensionGateway } from './extension-gateway.mjs';
import { createLinkQueue } from './xiaohongshu-link.mjs';
import { resolveWechatArticle, buildArticleFeed } from './wechat-article.mjs';

const exec=promisify(execFile);
function json(response,status,data) {
  response.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
  response.end(JSON.stringify(data));
}
async function readJSON(request) {
  if(!/^application\/json(?:;|$)/i.test(request.headers['content-type']||''))throw new Error('请求必须为 JSON');
  let bytes=0;const chunks=[];
  for await(const chunk of request){bytes+=chunk.length;if(bytes>512*1024)throw new Error('请求过大');chunks.push(chunk);}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function constantEqual(a,b) {const x=Buffer.from(String(a||'')),y=Buffer.from(b);return x.length===y.length&&crypto.timingSafeEqual(x,y);}
function loadHistory(file) {try{return JSON.parse(fs.readFileSync(file,'utf8')).slice(-120).map(j=>({...j,platform:j.platform||'wechat',...(['queued','downloading'].includes(j.status)?{status:'failed',error:'服务已重启，请回到视频页面重新下载'}:{})}));}catch{return [];}}
function saveHistory(file,jobs) {
  const done=jobs.slice(-120);
  const temp=file+'.tmp';fs.writeFileSync(temp,JSON.stringify(done,null,2),{mode:0o600});fs.renameSync(temp,file);
}
export async function createApplication(options={}) {
  const data=options.data||DATA, downloads=options.downloads||path.join(os.homedir(),'Downloads','视频号');
  const xhsDownloads=options.xhsDownloads||(options.downloads?path.join(options.downloads,'小红书'):path.join(os.homedir(),'Desktop','小红书视频'));
  const articleDownloads=options.articleDownloads||(options.downloads?path.join(options.downloads,'公众号视频'):path.join(os.homedir(),'Downloads','公众号视频'));
  const directoryFor=job=>job.platform==='xiaohongshu'?xhsDownloads:job.platform==='wechat_article'?articleDownloads:downloads;
  const appPort=options.appPort??APP_PORT, proxyPort=options.proxyPort??PROXY_PORT;
  fs.mkdirSync(data,{recursive:true,mode:0o700});
  const tokenFile=path.join(data,'session-token');
  let token;
  try{const saved=fs.readFileSync(tokenFile,'utf8').trim();if(/^[a-f0-9]{48}$/.test(saved))token=saved;}catch{}
  if(!token){token=crypto.randomBytes(24).toString('hex');fs.writeFileSync(tokenFile,token,{mode:0o600});}
  const bridgePath=BRIDGE_BASE+token+'/';
  const origin=`http://127.0.0.1:${appPort}`, manager=`${origin}/dashboard`;
  const bridgeURL=host=>host==='mp.weixin.qq.com'?`https://mp.weixin.qq.com${bridgePath}article-bridge.js`:`https://channels.weixin.qq.com${bridgePath}bridge.js`;
  function loadBridge(kind='channels') {
    const channels=fs.readFileSync(path.join(ROOT,'public/bridge.js'),'utf8');
    const parser=fs.readFileSync(path.join(ROOT,'extension/xiaohongshu/article-parser.js'),'utf8');
    const article=fs.readFileSync(path.join(ROOT,'public/article-bridge.js'),'utf8');
    const revision=crypto.createHash('sha256').update(channels).update(parser).update(article).update(manager).digest('hex').slice(0,16);
    if(kind==='article') {
      const source=parser+'\n'+article.replace('__LOCAL_ARTICLE_CONFIG__',JSON.stringify({base:`https://mp.weixin.qq.com${bridgePath}`,token,manager,revision}));
      return {revision,source};
    }
    return {revision,source:channels.replace('__LOCAL_CHANNELS_CONFIG__',JSON.stringify({base:`https://channels.weixin.qq.com${bridgePath}`,token,manager,revision}))};
  }
  const {contexts,rootCert}=options.certificates||(fs.existsSync(path.join(data,'certs/root.crt'))?prepareCertificates(data):{contexts:new Map(),rootCert:path.join(data,'certs/root.crt')});
  const historyFile=path.join(data,'history.json');
  const feeds=new Map(), jobs=loadHistory(historyFile), queue=[], running=new Map();
  const gateway=createExtensionGateway(data),libraryFile=path.join(data,'library.json'),library=new Map();
  try{for(const item of JSON.parse(fs.readFileSync(libraryFile,'utf8')))if(item.id&&['wechat','xiaohongshu','wechat_article'].includes(item.platform))library.set(String(item.id),item);}catch{}
  function viewed(id){const feed=feeds.get(String(id));if(!feed)return;const old=library.get(feed.id);library.delete(feed.id);library.set(feed.id,{...publicFeed(feed),firstSeenAt:old?.firstSeenAt||new Date().toISOString(),lastSeenAt:new Date().toISOString()});while(library.size>500)library.delete(library.keys().next().value);}
  function saveLibrary(){fs.writeFileSync(libraryFile+'.tmp',JSON.stringify([...library.values()]),{mode:0o600});fs.renameSync(libraryFile+'.tmp',libraryFile);}
  let active=0, lastPageAt=null, lastInjectedAt=null, currentRecognized=false, injectedCount=0, lastError='', closing=false, lastDiagnostics={};
  const getNetwork=options.networkStatus||networkStatus;
  const openPath=options.openPath||(async(file,reveal=false)=>{
    if(process.platform==='darwin')await exec('/usr/bin/open',reveal?['-R',file]:[file]);
    else if(process.platform==='win32')await exec('explorer.exe',reveal?['/select,',file]:[file]);
    else throw new Error('文件管理器目前支持 Mac 与 Windows。');
  });
  const fileExists=job=>job.status==='done'&&!!job.filename&&fs.existsSync(insideDirectory(directoryFor(job),job.filename));
  function displayedJobs() {
    const unique=new Map();
    for(const job of jobs){
      const old=unique.get(job.feedId),activeJob=j=>j&&['queued','downloading'].includes(j.status);
      if(activeJob(old)&&!activeJob(job))continue;
      unique.delete(job.feedId);unique.set(job.feedId,job);
    }
    return [...unique.values()].reverse();
  }
  function enqueue(feed,quality) {
    const same=jobs.findLast(j=>j.feedId===feed.id&&j.quality===quality&&(['queued','downloading'].includes(j.status)||fileExists(j)));
    if(same)return {...same,reused:true,exists:same.status==='done'?true:undefined};
    if(jobs.filter(j=>!['done','failed'].includes(j.status)).length>=20)throw new Error('下载队列已满，请等待当前任务完成');
    // Validate the quality before creating a queue entry.
    if(quality && quality!=='original'&&!feed.specs.some(s=>s.fileFormat===quality))throw new Error('页面未提供这个清晰度');
    const job={id:crypto.randomUUID(),feedId:feed.id,platform:feed.platform||'wechat',...(feed.videoId?{videoId:feed.videoId}:{}),title:feed.title,author:feed.author,quality,status:'queued',bytes:0,total:0,createdAt:new Date().toISOString()};
    jobs.push(job);queue.push({feed:{...feed},quality,job});
    while(jobs.length>120){const i=jobs.findIndex(x=>['done','failed'].includes(x.status));if(i<0)break;jobs.splice(i,1);}
    saveHistory(historyFile,jobs);pump();return job;
  }
  function pump() {
    if(closing || active>=2 || !queue.length)return;
    const {feed,quality,job}=queue.shift();active++;
    const controller=new AbortController();
    const task=saveVideo(feed,quality,job,directoryFor(job),options.openMedia,controller.signal).then(()=>saveHistory(historyFile,jobs)).catch(()=>{if(job.status!=='done'){job.status='failed';job.error='保存下载记录失败';}}).finally(()=>{running.delete(job.id);active--;pump();});
    running.set(job.id,{controller,task});
    pump();
  }
  function storeFeed(feed){
    preserveStats(feed);
    feeds.delete(feed.id);feeds.set(feed.id,feed);viewed(feed.id);saveLibrary();
    while(feeds.size>200)feeds.delete(feeds.keys().next().value);
    return feed;
  }
  function rememberFeed(feed){
    preserveStats(feed);feeds.delete(feed.id);feeds.set(feed.id,feed);
    while(feeds.size>200)feeds.delete(feeds.keys().next().value);
    return feed;
  }
  const storeXhs=feed=>storeFeed(feed);
  const linkQueue=createLinkQueue({resolve:options.resolveNoteLink,onFeed:feed=>enqueue(storeXhs(feed),'')});
  function preserveStats(feed){
    const old=feeds.get(feed.id)?.stats||library.get(feed.id)?.stats;
    feed.stats=Object.fromEntries(['likes','shares','comments'].map(key=>[key,feed.stats?.[key]??old?.[key]??null]));
    return feed;
  }
  async function api(route,payload) {
    if(route==='setup-wechat'){
      const result=setupWechat(data);contexts.clear();for(const [host,context]of result.contexts)contexts.set(host,context);
      return {ok:result.ok,service:result.service};
    }
    if(route==='restore-network')return {ok:true,restored:restoreNetwork(true)};
    if(route==='remove-certificate'){untrustCertificate(data);contexts.clear();return {ok:true};}
    if(route==='xiaohongshu/link')return linkQueue.create(payload.url);
    if(route==='wechat-article/link') {
      const resolved=await resolveWechatArticle(payload.url,{open:options.openArticle});
      if(!resolved.videos.length)throw new Error('文章中没有找到可直接下载的视频；视频号嵌入内容请在微信视频号中下载');
      const video=resolved.videos.find(item=>item.videoId===payload.videoId)||resolved.videos[0];
      const feed=storeFeed(normalizeFeed(buildArticleFeed(resolved.articleUrl,video)));
      return {job:enqueue(feed,''),feedId:feed.id,videoCount:resolved.videos.length};
    }
    if(route==='capture') {
      if(!Array.isArray(payload.feeds)||payload.feeds.length>100)throw new Error('视频列表无效');
      const accepted=[],rejected=[];
      for(const raw of payload.feeds) {
        try{
          const incoming=raw?.platform==='wechat_article'?raw:{...raw,platform:'wechat'};
          const feed=rememberFeed(normalizeFeed(incoming));
          if(!feed.id)throw new Error('缺少视频标识');
          if(feed.platform==='wechat_article'&&!/^mp:[a-f0-9]{24}$/.test(feed.id))throw new Error('无效的公众号视频标识');
          accepted.push(feed.id);
        }catch(e){rejected.push(e.message);}
      }
      while(feeds.size>100)feeds.delete(feeds.keys().next().value);
      lastPageAt=Date.now();return {accepted,rejected};
    }
    if(route==='heartbeat'){
      lastPageAt=Date.now();currentRecognized=payload.recognized===true;
      if(payload.diagnostics&&typeof payload.diagnostics==='object'&&JSON.stringify(payload.diagnostics).length<8192)lastDiagnostics=payload.diagnostics;
      if(Array.isArray(lastDiagnostics.viewedIds)){for(const id of lastDiagnostics.viewedIds)viewed(id);saveLibrary();}
      return {ok:true,revision:loadBridge().revision};
    }
    if(route==='download') {const feed=feeds.get(String(payload.id));if(!feed)throw new Error('视频信息已失效，请回到原平台重新播放');return enqueue(feed,String(payload.quality||''));}
    if(route==='job') {const job=jobs.find(j=>j.id===payload.id);if(!job)throw new Error('未找到下载任务');return job;}
    if(route==='jobs')return {jobs:jobs.map(job=>({id:job.id,feedId:job.feedId,platform:job.platform,...(job.videoId?{videoId:job.videoId}:{}),quality:job.quality,status:job.status,bytes:job.bytes,total:job.total,filename:job.filename,error:job.error,exists:job.status==='done'?fileExists(job):undefined}))};
    if(route==='extensions/code')return gateway.createCode();
    if(route==='extensions/revoke')return gateway.revoke();
    if(route==='open-folder') {const directory=payload.platform==='xiaohongshu'?xhsDownloads:payload.platform==='wechat_article'?articleDownloads:downloads;fs.mkdirSync(directory,{recursive:true,mode:0o700});await openPath(directory);return {ok:true};}
    if(route==='reveal') {
      const job=jobs.find(j=>j.id===payload.id&&j.status==='done');if(!job)throw new Error('文件尚未下载完成');
      const file=insideDirectory(directoryFor(job),job.filename);if(!fs.existsSync(file))throw new Error('文件已被移动或删除');
      await openPath(file,true);return {ok:true};
    }
    throw new Error('未知操作');
  }
  function bridge(request,response,host) {
    if(!request.url.startsWith(BRIDGE_BASE))return false;
    const url=new URL(request.url,`https://${host}`);
    if(!url.pathname.startsWith(bridgePath)){json(response,404,{error:'Not found'});return true;}
    const requestOrigin=request.headers.origin;
    if(requestOrigin && !ORIGINS.includes(requestOrigin)){json(response,403,{error:'Origin denied'});return true;}
    if(requestOrigin)response.setHeader('Access-Control-Allow-Origin',requestOrigin);
    response.setHeader('Vary','Origin');
    if(request.method==='OPTIONS'){
      response.setHeader('Access-Control-Allow-Methods','POST');response.setHeader('Access-Control-Allow-Headers','Content-Type, X-Local-Token');
      response.writeHead(204);response.end();return true;
    }
    const route=url.pathname.slice(bridgePath.length);
    if(['bridge.js','article-bridge.js'].includes(route)&&request.method==='GET') {
      const kind=route==='article-bridge.js'?'article':'channels';
      response.writeHead(200,{'Content-Type':'application/javascript; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});response.end(loadBridge(kind).source);return true;
    }
    if(request.method!=='POST'||!constantEqual(request.headers['x-local-token'],token)) {json(response,403,{error:'本地会话验证失败，请重新打开视频页面'});return true;}
    if(!['capture','heartbeat','download','job','jobs'].includes(route)){json(response,404,{error:'Not found'});return true;}
    readJSON(request).then(payload=>api(route,payload)).then(result=>json(response,200,result)).catch(e=>json(response,400,{error:e.message}));
    return true;
  }
  const proxy=createProxy({certificates:contexts,bridgeURL,bridgeSource:()=>loadBridge().source,handleBridge:bridge,
    onInject(){lastInjectedAt=Date.now();injectedCount++;},onError(error){lastError=error;}});
  const app=http.createServer(async(request,response)=>{
    try {
      const allowedHosts=[`127.0.0.1:${appPort}`,`localhost:${appPort}`];
      if(!allowedHosts.includes(request.headers.host)){json(response,403,{error:'Host denied'});return;}
      const url=new URL(request.url,origin);
      if(url.pathname.startsWith('/extension/')){
        const extensionOrigin=request.headers.origin;
        if(extensionOrigin&&!/^chrome-extension:\/\/[a-p]{32}$/.test(extensionOrigin)){json(response,403,{error:'Origin denied'});return;}
        if(extensionOrigin){response.setHeader('Access-Control-Allow-Origin',extensionOrigin);response.setHeader('Vary','Origin');}
        if(request.method==='OPTIONS'){response.setHeader('Access-Control-Allow-Headers','Content-Type, X-Extension-Id, X-Extension-Token');response.setHeader('Access-Control-Allow-Methods','POST');response.writeHead(204);response.end();return;}
        if(request.method!=='POST'){json(response,405,{error:'Method not allowed'});return;}
        const payload=await readJSON(request),route=url.pathname.slice('/extension/'.length);
        if(route==='pair'){json(response,200,gateway.pair(payload,extensionOrigin));return;}
        if(!gateway.authorize(request)){json(response,403,{error:'请先在本地后台生成连接码，完成插件配对'});return;}
        if(route==='heartbeat'){json(response,200,{ok:true});return;}
        if(route==='link-next'){json(response,200,{task:linkQueue.claim(request.headers['x-extension-id'])});return;}
        if(route==='link-result'){json(response,200,linkQueue.complete(request.headers['x-extension-id'],payload));return;}
        if(route==='state'){json(response,200,{jobs:displayedJobs().filter(j=>['xiaohongshu','wechat_article'].includes(j.platform)).map(j=>({...j,exists:j.status==='done'?fileExists(j):undefined})),downloads:xhsDownloads,articleDownloads});return;}
        if(['capture','download'].includes(route)){
          const feed=normalizeFeed({...payload.feed,platform:'xiaohongshu'});
          if(!/^xhs:[a-zA-Z0-9_-]{6,100}$/.test(feed.id))throw new Error('无效的小红书笔记标识');
          storeXhs(feed);
          json(response,200,route==='download'?enqueue(feed,String(payload.quality||'')):{ok:true,id:feed.id});return;
        }
        if(['article-capture','article-download'].includes(route)){
          const feed=normalizeFeed({...payload.feed,platform:'wechat_article'});
          if(!/^mp:[a-f0-9]{24}$/.test(feed.id))throw new Error('无效的公众号视频标识');
          storeFeed(feed);
          json(response,200,route==='article-download'?enqueue(feed,String(payload.quality||'')):{ok:true,id:feed.id});return;
        }
        json(response,404,{error:'Not found'});return;
      }
      if(request.headers.origin && ![origin,`http://localhost:${appPort}`].includes(request.headers.origin)){json(response,403,{error:'Origin denied'});return;}
      if(request.method==='GET'&&url.pathname==='/health'){json(response,200,{app:'local-channels-saver',version:RELEASE_VERSION});return;}
      if(request.method==='GET'&&url.pathname==='/proxy.pac') {
        const pac=`function FindProxyForURL(url, host) {\n if (${HOSTS.map(h=>`host === ${JSON.stringify(h)}`).join(' || ')}) return "PROXY 127.0.0.1:${proxyPort}; DIRECT";\n return "DIRECT";\n}\n`;
        response.writeHead(200,{'Content-Type':'application/x-ns-proxy-autoconfig','Cache-Control':'no-store'});response.end(pac);return;
      }
      if(url.pathname.startsWith('/api/')) {
        if(!constantEqual(request.headers['x-local-token'],token)){json(response,403,{error:'请从本地管理页操作'});return;}
        const route=url.pathname.slice(5);
        if(route==='state'&&request.method==='GET') {
          const network=getNetwork();
          json(response,200,{version:RELEASE_VERSION,platform:process.platform,downloads,downloadDirectories:{wechat:downloads,xiaohongshu:xhsDownloads,wechat_article:articleDownloads},extensions:gateway.status(),proxy:network,pageConnected:!!lastPageAt&&Date.now()-lastPageAt<20000,lastPageAt,lastInjectedAt,injectedCount,currentRecognized,lastError,
            linkTasks:linkQueue.list(),feeds:[...feeds.values()].reverse().map(publicFeed),library:[...library.values()].reverse().map(item=>({...item,available:feeds.has(item.id)})),jobs:displayedJobs().map(j=>({...j,exists:j.status==='done'?fileExists(j):undefined})),active,certificate:rootCert,diagnostics:lastDiagnostics});return;
        }
        if(request.method==='POST') {
          const payload=await readJSON(request);
          if(route==='shutdown'){json(response,200,{ok:true});setTimeout(()=>options.onShutdown?.(),200);return;}
          json(response,200,await api(route,payload));return;
        }
        json(response,404,{error:'Not found'});return;
      }
      if(request.method!=='GET'){json(response,405,{error:'Method not allowed'});return;}
      const archives={'/downloads/xiaohongshu-extension.zip':XHS_ARCHIVE_NAME,'/downloads/wechat-tool-macos.zip':WECHAT_ARCHIVE_NAME,
        ...Object.fromEntries(Object.entries(INSTALLERS).map(([platform,name])=>['/downloads/'+platform,name])),
        ['/downloads/'+encodeURIComponent(XHS_ARCHIVE_NAME)]:XHS_ARCHIVE_NAME,['/downloads/'+encodeURIComponent(WECHAT_ARCHIVE_NAME)]:WECHAT_ARCHIVE_NAME};
      if(archives[url.pathname]){
        const release=path.join(ROOT,'dist','releases',RELEASE_VERSION);
        const filename=archives[url.pathname];
        const bases=[process.env.VIDEO_SAVER_DOWNLOADS,path.join(data,'releases',RELEASE_VERSION),release,path.join(ROOT,'dist')].filter(Boolean);
        const file=bases.map(base=>path.join(base,filename.endsWith('.zip')?'':'installers',filename)).find(candidate=>{try{return fs.statSync(candidate).isFile();}catch{return false;}});
        if(!file){
          if(Object.values(INSTALLERS).includes(filename)||filename===XHS_ARCHIVE_NAME){
            response.writeHead(302,{Location:`https://github.com/shanewei520/vimo/releases/download/v${RELEASE_VERSION}/${encodeURIComponent(filename)}`,'Cache-Control':'no-store'});response.end();return;
          }
          json(response,404,{error:'此安装包尚未发布，请前往官网获取对应系统的版本。'});return;
        }
        const fallback=filename===XHS_ARCHIVE_NAME?'xiaohongshu-plugin-v1.1.zip':`video-saver-${RELEASE_VERSION}${path.extname(filename)}`;
        const mime=filename.endsWith('.zip')?'application/zip':filename.endsWith('.dmg')?'application/x-apple-diskimage':'application/vnd.microsoft.portable-executable';
        response.writeHead(200,{'Content-Type':mime,'Content-Disposition':`attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`,'Content-Length':fs.statSync(file).size,'Cache-Control':'no-store'});fs.createReadStream(file).pipe(response);return;
      }
      const assets={'/':'index.html','/dashboard':'dashboard.html','/dashboard/':'dashboard.html','/app.js':'app.js','/downloads.js':'downloads.js','/download-device.js':'download-device.js','/style.css':'style.css','/dashboard.js':'dashboard.js','/extension-autoconnect.js':'extension-autoconnect.js','/dashboard.css':'dashboard.css','/brand/mark.svg':'brand/mark.svg',
        '/brand/platforms/wechat-channels.png':'brand/platforms/wechat-channels.png','/brand/platforms/xiaohongshu.png':'brand/platforms/xiaohongshu.png'};
      const file=assets[url.pathname];if(!file){json(response,404,{error:'Not found'});return;}
      if(/\.(?:png|jpg)$/.test(file)){
        const body=fs.readFileSync(path.join(ROOT,'public',file));
        response.writeHead(200,{'Content-Type':file.endsWith('.png')?'image/png':'image/jpeg','Content-Length':body.length,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});response.end(body);return;
      }
      let body=fs.readFileSync(path.join(ROOT,'public',file),'utf8');
      if(file.endsWith('.html'))body=body.replace('__LOCAL_TOKEN__',token);
      const mime=file.endsWith('.js')?'application/javascript':file.endsWith('.css')?'text/css':file.endsWith('.svg')?'image/svg+xml':'text/html';
      response.writeHead(200,{'Content-Type':`${mime}; charset=utf-8`,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',
        'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"});response.end(body);
    }catch(e){if(!response.headersSent)json(response,400,{error:e.message});else response.destroy();}
  });
  app.requestTimeout=15000;app.headersTimeout=10000;
  app.on('clientError',(_e,s)=>s.destroy());
  const listen=(server,port)=>new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',()=>{server.removeListener('error',reject);resolve();});});
  try{await listen(proxy.server,proxyPort);await listen(app,appPort);}catch(e){await proxy.close();throw e;}
  return {app,proxy,token,bridgePath,downloads,xhsDownloads,articleDownloads,feeds,jobs,origin,async close(){closing=true;for(const {job}of queue){job.status='failed';job.error='下载已停止';}queue.length=0;for(const {controller}of running.values())controller.abort();await Promise.all([...running.values()].map(x=>x.task));app.closeAllConnections();await Promise.all([new Promise(r=>app.close(r)),proxy.close()]);}};
}

async function main() {
  let application,exiting=false;
  async function shutdown() {
    if(exiting)return;exiting=true;
    try{restoreNetwork(false);}catch(e){console.error(e.message);}
    await application?.close();
    try{fs.unlinkSync(path.join(DATA,'server.pid'));}catch{}
    console.log('下载器已停止。');process.exit(0);
  }
  application=await createApplication({onShutdown:shutdown});
  fs.writeFileSync(path.join(DATA,'server.pid'),String(process.pid),{mode:0o600});
  process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
  let setupMessage='首次使用请在后台「工具与连接」点击「启用微信接入」。';
  try {
    if(!certificateTrusted())throw new Error('证书尚未受信任');
    try{enableNetwork();setupMessage='本机证书已受信任，视频号分流已启用。';}catch(e){setupMessage='视频号分流未启用：'+e.message;}
  }catch{}
  console.log(`本地管理页：${LOCAL_ORIGIN}\n保存位置：${application.downloads}、${application.articleDownloads}\n${setupMessage}\n关闭时会尝试恢复由本工具设置的代理。按 Ctrl+C 停止。`);
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(e=>{console.error(e.code==='EADDRINUSE'?`端口已被占用。若已启动，请访问 ${LOCAL_ORIGIN}`:e.message);process.exitCode=1;});
