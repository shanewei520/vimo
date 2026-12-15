import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import vm from 'node:vm';
import { Readable } from 'node:stream';
import { extractWechatArticleVideos, buildArticleFeed, articleFeedId, normalizeArticleURL } from '../src/wechat-article.mjs';
import { normalizeFeed, publicFeed, qualityURL, mediaURL } from '../src/media.mjs';
import { saveVideo, validateMediaResponse } from '../src/download.mjs';
import { createApplication } from '../src/server.mjs';
import { prepareCertificates } from '../src/certificates.mjs';
import { createProxy } from '../src/proxy.mjs';

const mp4=Buffer.concat([Buffer.from('000000186674797069736f6d0000020069736f6d69736f326d703431','hex'),Buffer.alloc(2048,0x42)]);
const articleUrl='https://mp.weixin.qq.com/s/zQdcWebVlwnWZMJpaC0QjA?scene=1';
const html=`<!doctype html><html><body><h1 id="activity-name">测试公众号文章</h1><a id="js_name">机器之心</a><script>
var videoPageInfos = [{
  video_id: 'wxv_4826684625689346048',
  content_noencode: '看屏幕、听指令，直接操作 Mac。',
  mp_video_trans_info: [{
    width: '1920', height: '1080', format_id: '10002', video_quality_wording: '超清',
    url: ('http://mpvideo.qpic.cn/0bc3siaa4aaao4aguhjaozvvbewdb2jaadqa.f10002.mp4?dis_k=private-token\\x26amp;auth_key=private-key').replace(/^http(s?):/, location.protocol)
  },{
    width: '854', height: '480', format_id: '10004', video_quality_wording: '流畅',
    url: ('http://mpvideo.qpic.cn/0bc3siaa4aaao4aguhjaozvvbewdb2jaadqa.f10004.mp4?dis_k=low-token\\x26amp;auth_key=low-key').replace(/^http(s?):/, location.protocol)
  },{
    width: '1920', height: '1080', format_id: '10002', video_quality_wording: '恶意',
    url: ('https://evil.example/video.mp4')
  }]
}];</script></body></html>`;

test('article parser extracts safe MP4 variants and stable private IDs',()=>{
  const parsed=extractWechatArticleVideos(html);
  assert.equal(parsed.title,'测试公众号文章');
  assert.equal(parsed.author,'机器之心');
  assert.equal(parsed.videos.length,1);
  const video=parsed.videos[0];
  assert.equal(video.videoId,'wxv_4826684625689346048');
  assert.equal(video.caption,'看屏幕、听指令，直接操作 Mac。');
  assert.deepEqual(video.specs.map(item=>item.fileFormat),['10002','10004']);
  assert.equal(video.variants['10002'],'https://mpvideo.qpic.cn/0bc3siaa4aaao4aguhjaozvvbewdb2jaadqa.f10002.mp4?dis_k=private-token&auth_key=private-key');
  assert.equal(parsed.videos.some(item=>Object.values(item.variants).some(url=>url.includes('evil.example'))),false);
  const a=articleFeedId(articleUrl,video.videoId),b=articleFeedId('https://mp.weixin.qq.com/s/zQdcWebVlwnWZMJpaC0QjA?scene=9&pass_ticket=changed',video.videoId);
  assert.equal(a,b);assert.match(a,/^mp:[a-f0-9]{24}$/);
  const longA=articleFeedId('https://mp.weixin.qq.com/s?__biz=MzA1&mid=42&idx=1&sn=abc123&scene=1',video.videoId);
  const longB=articleFeedId('https://mp.weixin.qq.com/s?sn=abc123&idx=1&mid=42&__biz=MzA1&pass_ticket=changed',video.videoId);
  assert.equal(longA,longB);assert.notEqual(longA,a);
  assert.throws(()=>normalizeArticleURL('https://evil.example/s/test'),/仅接受/);
  const feed=normalizeFeed(buildArticleFeed(articleUrl,video));
  assert.equal(feed.platform,'wechat_article');assert.equal(feed.key,'');assert.equal(feed.encLimit,0);
  assert.match(qualityURL(feed,'10004').pathname,/f10004\.mp4$/);
  assert.throws(()=>qualityURL(feed,'99999'),/清晰度/);
  assert.throws(()=>mediaURL('https://video.qq.com/test','wechat_article'),/公众号视频/);
  const exposed=JSON.stringify(publicFeed(feed));
  assert.doesNotMatch(exposed,/private-token|private-key|auth_key|mpvideo|variants|articleUrl|"url"/);
});

test('article MP4 accepts a complete 206 range and rejects partial or unsafe responses',async t=>{
  assert.equal(validateMediaResponse(206,{'content-range':`bytes 0-${mp4.length-1}/${mp4.length}`,'content-length':String(mp4.length)},true),'');
  assert.match(validateMediaResponse(206,{'content-range':`bytes 0-99/${mp4.length}`,'content-length':'100'},true),/不完整/);
  assert.match(validateMediaResponse(200,{'content-range':`bytes 0-${mp4.length-1}/${mp4.length}`},true),/异常/);
  assert.match(validateMediaResponse(403,{},true),/403/);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vimo-article-save-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const feed=normalizeFeed(buildArticleFeed(articleUrl,extractWechatArticleVideos(html).videos[0]));
  const job={id:'range-job',bytes:0};
  await saveVideo(feed,'',job,dir,async()=>{const stream=Readable.from([mp4]);stream.statusCode=206;stream.headers={'content-length':String(mp4.length),'content-range':`bytes 0-${mp4.length-1}/${mp4.length}`};return stream;});
  assert.equal(job.status,'done');assert.equal(job.total,mp4.length);assert.deepEqual(fs.readFileSync(path.join(dir,job.filename)),mp4);
});

const listen=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve(server.address().port)));
const freePort=async()=>{const server=http.createServer();const port=await listen(server);await new Promise(resolve=>server.close(resolve));return port;};
async function proxied(port,target,requestPath,options={}){
  const socket=net.connect(port,'127.0.0.1');
  const established=new Promise((resolve,reject)=>{socket.once('error',reject);socket.once('data',chunk=>resolve(chunk.toString()));});
  socket.write(`CONNECT ${target}:443 HTTP/1.1\r\nHost: ${target}:443\r\n\r\n`);const initial=await established;
  assert.match(initial,/200 Connection Established/);
  const secured=tls.connect({socket,servername:target,ca:fs.readFileSync(options.rootCert),ALPNProtocols:['http/1.1']});
  await new Promise((resolve,reject)=>{secured.once('secureConnect',resolve);secured.once('error',reject);});
  const body=options.body?JSON.stringify(options.body):'';const headers={Host:target,Connection:'close',...(body?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}:{}),...options.headers};
  const done=new Promise((resolve,reject)=>{const chunks=[];secured.on('data',chunk=>chunks.push(chunk));secured.on('end',()=>resolve(Buffer.concat(chunks).toString()));secured.on('error',reject);});
  secured.write(`${options.method||'GET'} ${requestPath} HTTP/1.1\r\n${Object.entries(headers).map(([key,value])=>`${key}: ${value}`).join('\r\n')}\r\n\r\n${body}`);return done;
}
function httpJSON(raw){
  const body=raw.slice(raw.indexOf('\r\n\r\n')+4),start=body.indexOf('{'),end=body.lastIndexOf('}');
  return JSON.parse(body.slice(start,end+1));
}

test('Mac WeChat article bridge uses the shared queue, folder, CORS and deduplication',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'vimo-article-integration-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const data=path.join(root,'data'),downloads=path.join(root,'downloads'),articleDownloads=path.join(root,'article'),appPort=await freePort(),proxyPort=await freePort();
  const certificates=prepareCertificates(data);let opened=null;
  const app=await createApplication({data,appPort,proxyPort,downloads,articleDownloads,certificates,networkStatus:()=>({enabled:false}),openMedia:async(url,signal,platform)=>{opened={url:String(url),platform};const stream=Readable.from([mp4]);stream.statusCode=206;stream.headers={'content-length':String(mp4.length),'content-range':`bytes 0-${mp4.length-1}/${mp4.length}`};return stream;}});
  t.after(()=>app.close());
  const origin=`http://127.0.0.1:${appPort}`,bridge=app.bridgePath;
  const feed=buildArticleFeed(articleUrl,extractWechatArticleVideos(html).videos[0]);
  const captured=await proxied(proxyPort,'mp.weixin.qq.com',bridge+'capture',{rootCert:certificates.rootCert,method:'POST',headers:{Origin:'https://mp.weixin.qq.com','X-Local-Token':app.token},body:{feeds:[feed]}});
  assert.match(captured,/200 OK/);assert.match(captured,/Access-Control-Allow-Origin: https:\/\/mp\.weixin\.qq\.com/i);
  const id=httpJSON(captured).accepted[0];assert.match(id,/^mp:[a-f0-9]{24}$/);
  const download=async()=>httpJSON(await proxied(proxyPort,'mp.weixin.qq.com',bridge+'download',{rootCert:certificates.rootCert,method:'POST',headers:{Origin:'https://mp.weixin.qq.com','X-Local-Token':app.token},body:{id,quality:''}}));
  const first=await download();assert.equal(first.feedId,id);
  const duplicate=await download();assert.equal(duplicate.id,first.id);assert.equal(duplicate.reused,true);
  let state;
  const manager=route=>fetch(origin+'/api/'+route,{headers:{'X-Local-Token':app.token}}).then(response=>response.json());
  for(let i=0;i<80;i++){state=await manager('state');if(state.jobs[0]?.status==='done')break;await new Promise(resolve=>setTimeout(resolve,10));}
  assert.equal(state.jobs.length,1);assert.equal(state.jobs[0].platform,'wechat_article');assert.equal(state.jobs[0].status,'done');assert.equal(opened.platform,'wechat_article');
  assert.equal(state.downloadDirectories.wechat_article,articleDownloads);assert.deepEqual(fs.readFileSync(path.join(articleDownloads,state.jobs[0].filename)),mp4);
  await proxied(proxyPort,'mp.weixin.qq.com',bridge+'heartbeat',{rootCert:certificates.rootCert,method:'POST',headers:{Origin:'https://mp.weixin.qq.com','X-Local-Token':app.token},body:{page:'article',recognized:true,diagnostics:{mode:'article-player',viewedIds:[id]}}});
  state=await manager('state');assert.equal(state.library.length,1);assert.equal(state.library[0].available,true);assert.equal(state.feeds.length,1);
  for(const file of ['history.json','library.json']){const text=fs.readFileSync(path.join(data,file),'utf8');assert.doesNotMatch(text,/private-token|private-key|auth_key|mpvideo/);}
});

test('proxy routes Official Account HTML through the article bridge',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'vimo-article-proxy-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const certificates=prepareCertificates(root);let observed;
  const fixture=http.createServer((request,response)=>{observed=request.headers;const body='<html><head></head><body><h1>article</h1></body></html>';response.writeHead(200,{'Content-Type':'text/html; charset=UTF-8','Content-Length':Buffer.byteLength(body),'Content-Security-Policy':"script-src 'none'"});response.end(body);});
  const fixturePort=await listen(fixture);
  const proxy=createProxy({certificates:certificates.contexts,bridgeURL:host=>`https://${host}/local/article-bridge.js`,bridgeSource:'',handleBridge:()=>false,upstream:(options,callback)=>http.request({...options,hostname:'127.0.0.1',port:fixturePort},callback)});
  const port=await listen(proxy.server);t.after(async()=>{await proxy.close();fixture.closeAllConnections();await new Promise(resolve=>fixture.close(resolve));});
  const response=await proxied(port,'mp.weixin.qq.com','/s/test',{rootCert:certificates.rootCert});
  assert.match(response,/200 OK/);assert.match(response,/<script src="https:\/\/mp\.weixin\.qq\.com\/local\/article-bridge\.js"><\/script>/);assert.doesNotMatch(response,/content-security-policy:/i);assert.equal(observed.host,'mp.weixin.qq.com');
  const player=await proxied(port,'mp.weixin.qq.com','/mp/readtemplate?t=pages/video_player_tmpl&action=mpvideo&vid=wxv_4826684625689346048',{rootCert:certificates.rootCert});
  assert.match(player,/200 OK/);assert.match(player,/article-bridge\.js/);assert.doesNotMatch(player,/content-security-policy:/i);
  const untouched=await proxied(port,'mp.weixin.qq.com','/mp/not-an-article',{rootCert:certificates.rootCert});
  assert.match(untouched,/200 OK/);assert.doesNotMatch(untouched,/article-bridge\.js/);assert.match(untouched,/content-security-policy: script-src 'none'/i);
});

function bridgeFixture(){
  const intervals=[],timeouts=new Map(),requests=[];let sequence=0;
  class Element {
    constructor(tag='div'){this.tagName=tag.toUpperCase();this.children=[];this.parentElement=null;this.attributes={};this.listeners=new Map();this.style={};this.dataset={};this.classList={add(){}};this.isConnected=false;this.disabled=false;this.textContent='';this.title='';}
    append(...nodes){for(const node of nodes){node.remove();node.parentElement=this;markConnected(node,this.isConnected);this.children.push(node);}}
    insertBefore(node,reference){node.remove();node.parentElement=this;markConnected(node,this.isConnected);const index=this.children.indexOf(reference);if(index<0)this.children.push(node);else this.children.splice(index,0,node);}
    remove(){if(this.parentElement){this.parentElement.children=this.parentElement.children.filter(item=>item!==this);markConnected(this,false);}this.parentElement=null;}
    markConnectedTree(value){markConnected(this,value);}
    setAttribute(name,value){this.attributes[name]=String(value);this[name]=String(value);}
    getAttribute(name){return this.attributes[name]??null;}
    addEventListener(type,callback){this.listeners.set(type,callback);}
    async emit(type,extra={}){return this.listeners.get(type)?.({type,preventDefault(){},stopPropagation(){},...extra});}
    getBoundingClientRect(){return {width:24,height:24,top:10,left:10,right:34,bottom:34};}
    attachShadow(){const owner=this;this.shadowRoot={querySelector(selector){return owner.shadowNodes?.get(selector)||null;},set innerHTML(html){owner.shadowNodes=new Map();if(html.includes('role="status"'))owner.shadowNodes.set('span',new Element('span'));}};return this.shadowRoot;}
    querySelector(selector){if(selector==='.screenSize_control,.js_full_screen_control')return this.fullscreen||null;return null;}
  }
  function markConnected(node,value){node.isConnected=value;for(const child of node.children||[])markConnected(child,value);}
  const body=new Element('body');body.isConnected=true;
  const frame=new Element('div');frame.className='opr_inner_fr';const fullscreen=new Element('div');fullscreen.className='screenSize_control full';frame.fullscreen=fullscreen;frame.append(fullscreen);body.append(frame);
  const video=new Element('video');video.paused=false;video.ended=false;video.currentTime=3;video.currentSrc='https://mpvideo.qpic.cn/current.mp4';video.getBoundingClientRect=()=>({width:640,height:360,top:0,left:0,right:640,bottom:360});body.append(video);
  let visibleVideo=video;
  const document={
    body,documentElement:body,readyState:'complete',visibilityState:'visible',scripts:[],title:'公众号测试文章',
    querySelector(selector){if(selector==='.video_opr .opr_inner_fr'||selector==='.opr_inner_fr')return frame;if(selector==='.screenSize_control,.js_full_screen_control')return fullscreen;if(selector==='#activity-name')return {textContent:'公众号测试文章'};if(selector==='#js_name')return {textContent:'测试账号'};return null;},
    querySelectorAll(selector){
      if(selector==='video')return [visibleVideo];
      if(selector.includes('.opr_inner_fr'))return [frame];
      return [];
    },
    getElementById(id){function find(node){if(node.id===id&&node.isConnected)return node;for(const child of node.children){const hit=find(child);if(hit)return hit;}return null;}return find(body);},
    createElement:tag=>new Element(tag),addEventListener(){},removeEventListener(){},
  };
  const jobs=new Map();
  const fetch=async(url,options)=>{const body=JSON.parse(options.body);requests.push({url,body});let result={ok:true};
    if(url.endsWith('capture'))result={accepted:['mp:0123456789abcdef01234567']};
    else if(url.endsWith('download')){let job=[...jobs.values()].find(item=>item.feedId===body.id);if(!job){job={id:'job-1',feedId:body.id,platform:'wechat_article',videoId:'wxv_4826684625689346048',status:'downloading',bytes:10,total:100,quality:''};jobs.set(job.feedId,job);}result={...job};}
    else if(url.endsWith('jobs'))result={jobs:[...jobs.values()].map(job=>({...job}))};
    else if(url.endsWith('heartbeat'))result={ok:true,revision:'r1'};
    return {ok:true,json:async()=>result};
  };
  const window={fetch,addEventListener(){},removeEventListener(){},msg_title:'公众号测试文章',nickname:'测试账号',cgiData:{vid:'wxv_4826684625689346048'},__videoPageInfos:[{video_id:'wxv_4826684625689346048',content_noencode:'说明',mp_video_trans_info:[{format_id:'10002',width:1920,height:1080,video_quality_wording:'超清',url:'http://mpvideo.qpic.cn/a.f10002.mp4?a=1&amp;b=2'}]}]};
  window.parent=window;
  const location={hostname:'mp.weixin.qq.com',pathname:'/mp/readtemplate',search:'?t=pages/video_player_tmpl&action=mpvideo&vid=wxv_4826684625689346048',href:'https://mp.weixin.qq.com/mp/readtemplate?t=pages/video_player_tmpl&action=mpvideo&vid=wxv_4826684625689346048',reload(){}};
  const context=vm.createContext({window,document,location,fetch,URL,URLSearchParams,Node:class{},innerWidth:1000,innerHeight:700,console,
    setInterval:(callback,ms)=>{const id=++sequence;intervals.push({id,callback,ms});return id;},clearInterval(){},setTimeout:(callback,ms)=>{const id=++sequence;timeouts.set(id,{callback,ms});return id;},clearTimeout:id=>timeouts.delete(id),
    MutationObserver:class{constructor(callback){this.callback=callback;}observe(){}disconnect(){}},Promise,Date,Map,Set});
  vm.runInContext(fs.readFileSync(new URL('../extension/xiaohongshu/article-parser.js',import.meta.url),'utf8'),context);
  window.VimoWechatArticleParser=vm.runInContext('globalThis.VimoWechatArticleParser',context);
  vm.runInContext(fs.readFileSync(new URL('../public/article-bridge.js',import.meta.url),'utf8').replace('__LOCAL_ARTICLE_CONFIG__',JSON.stringify({base:'https://mp.weixin.qq.com/local/',token:'fixture',manager:'http://127.0.0.1/',revision:'r1'})),context);
  return {window,document,body,frame,fullscreen,video,jobs,intervals,timeouts,requests,context};
}

test('article bridge mounts a native text control, shows 2s toast, tracks progress and deduplicates jobs',async()=>{
  const fixture=bridgeFixture();await fixture.window.__VIMO_ARTICLE_BRIDGE__.sync();
  fixture.window.__VIMO_ARTICLE_BRIDGE__.tick();
  const host=fixture.document.getElementById('__vimo_article_control');
  assert.ok(host);assert.equal(host.parentElement,fixture.frame);assert.equal(fixture.frame.children.indexOf(host),0);assert.equal(fixture.frame.children[1],fixture.fullscreen);
  assert.match(host.className,/play_setting_mode/);assert.equal(host.style.position,undefined);assert.equal(host.querySelector('svg'),null);
  const caption=host.children.find(child=>child.className==='play_setting');assert.equal(caption.textContent,'下载');
  await host.emit('click');await new Promise(resolve=>setImmediate(resolve));await new Promise(resolve=>setImmediate(resolve));
  assert.equal(fixture.requests.filter(item=>item.url.endsWith('download')).length,1);
  assert.equal(fixture.timeouts.size>=1,true);assert.equal([...fixture.timeouts.values()].at(-1).ms,2000);
  assert.match(fixture.document.getElementById('__vimo_article_toast').shadowRoot.querySelector('span').textContent,/已开始下载/);
  fixture.jobs.get('mp:0123456789abcdef01234567').bytes=42;await fixture.window.__VIMO_ARTICLE_BRIDGE__.pollJobs(true);
  assert.equal(caption.textContent,'42%');
  host.remove();fixture.window.__VIMO_ARTICLE_BRIDGE__.tick();
  const remounted=fixture.document.getElementById('__vimo_article_control');assert.notEqual(remounted,host);assert.equal(remounted.children.find(child=>child.className==='play_setting').textContent,'42%');
  await remounted.emit('click');assert.equal(fixture.requests.filter(item=>item.url.endsWith('download')).length,1,'in-progress click reuses the same task');
  const job=fixture.jobs.get('mp:0123456789abcdef01234567');job.status='done';job.exists=true;job.filename='article.mp4';await fixture.window.__VIMO_ARTICLE_BRIDGE__.pollJobs(true);
  assert.equal(remounted.children.find(child=>child.className==='play_setting').textContent,'完成');
});

function inlineArticleFixture(){
  const intervals=[],timeouts=new Map(),requests=[],documentListeners=new Map(),windowListeners=new Map(),fullscreenCalls=[];
  let sequence=0,document;
  class Event {constructor(type,options={}){this.type=type;this.bubbles=!!options.bubbles;}}
  class Element {
    constructor(tag='div'){
      this.tagName=tag.toUpperCase();this.children=[];this.parentElement=null;this.attributes={};this.listeners=new Map();
      this.style={};this.dataset={};this.isConnected=false;this.disabled=false;this.textContent='';this.title='';this.id='';this._className='';this.events=[];
      this.classList={
        add:(...names)=>{const set=new Set(String(this._className).split(/\s+/).filter(Boolean));names.forEach(name=>set.add(name));this._className=[...set].join(' ');},
        remove:(...names)=>{const set=new Set(String(this._className).split(/\s+/).filter(Boolean));names.forEach(name=>set.delete(name));this._className=[...set].join(' ');},
        contains:name=>String(this._className).split(/\s+/).includes(name),
      };
    }
    get className(){return this._className;}
    set className(value){this._className=String(value||'');}
    append(...nodes){for(const node of nodes){node.remove();node.parentElement=this;markConnected(node,this.isConnected);this.children.push(node);}}
    insertBefore(node,reference){node.remove();node.parentElement=this;markConnected(node,this.isConnected);const index=this.children.indexOf(reference);if(index<0)this.children.push(node);else this.children.splice(index,0,node);}
    remove(){if(this.parentElement){this.parentElement.children=this.parentElement.children.filter(item=>item!==this);markConnected(this,false);}this.parentElement=null;}
    setAttribute(name,value){this.attributes[name]=String(value);if(name==='id')this.id=String(value);}
    getAttribute(name){return this.attributes[name]??null;}
    hasAttribute(name){return Object.prototype.hasOwnProperty.call(this.attributes,name);}
    addEventListener(type,callback){this.listeners.set(type,callback);}
    removeEventListener(type){this.listeners.delete(type);}
    dispatchEvent(event){
      this.events.push(event.type);
      let node=this;
      while(node){node.listeners.get(event.type)?.(event);if(!event.bubbles)break;node=node.parentElement;}
      return true;
    }
    async emit(type,extra={}){return this.listeners.get(type)?.({type,preventDefault(){},stopPropagation(){},...extra});}
    contains(node){for(let current=node;current;current=current.parentElement)if(current===this)return true;return false;}
    matches(selector){return matchesSelector(this,selector);}
    closest(selector){for(let node=this;node;node=node.parentElement)if(matchesSelector(node,selector))return node;return null;}
    querySelectorAll(selector){const result=[];const walk=node=>{for(const child of node.children){if(matchesSelector(child,selector))result.push(child);walk(child);}};walk(this);return result;}
    querySelector(selector){return this.querySelectorAll(selector)[0]||null;}
    getBoundingClientRect(){return this._rect||{width:24,height:24,top:10,left:10,right:34,bottom:34,toJSON(){return {x:10,y:10,width:24,height:24,top:10,left:10,right:34,bottom:34};}};}
    attachShadow(){const owner=this;this.shadowRoot={querySelector(selector){return owner.shadowNodes?.get(selector)||null;},set innerHTML(html){owner.shadowNodes=new Map();if(html.includes('role="status"'))owner.shadowNodes.set('span',new Element('span'));}};return this.shadowRoot;}
  }
  class HTMLVideoElement extends Element {
    constructor(){super('video');this.paused=false;this.ended=false;this.currentTime=3;this.currentSrc='';this.src='';this.readyState=4;}
  }
  function tokenMatches(node,token){
    let value=token.trim();if(!value)return false;if(value==='*')return true;
    if(value.startsWith('#'))return node.id===value.slice(1);
    const attrs=[];value=value.replace(/\[([^\]]+)\]/g,(_match,body)=>{const equal=body.indexOf('=');const name=(equal<0?body:body.slice(0,equal)).trim();let expected=equal<0?null:body.slice(equal+1).trim().replace(/^['"]|['"]$/g,'');attrs.push([name,expected]);return '';});
    for(const [name,expected] of attrs){if(!node.hasAttribute(name))return false;if(expected!==null&&String(node.getAttribute(name)).toLowerCase()!==expected.toLowerCase())return false;}
    const tag=/^[a-z][a-z0-9-]*/i.exec(value)?.[0];
    if(tag&&node.tagName.toLowerCase()!==tag.toLowerCase())return false;
    if(tag)value=value.slice(tag.length);
    for(const part of value.split('.').filter(Boolean))if(!node.classList.contains(part))return false;
    return true;
  }
  function matchesSelector(node,selector){
    return String(selector).split(',').some(group=>{
      const parts=group.trim().split(/\s+/).filter(Boolean);if(!parts.length||!tokenMatches(node,parts.at(-1)))return false;
      let current=node.parentElement;
      for(let i=parts.length-2;i>=0;i--){while(current&&!tokenMatches(current,parts[i]))current=current.parentElement;if(!current)return false;current=current.parentElement;}
      return true;
    });
  }
  function markConnected(node,value){node.isConnected=value;for(const child of node.children||[])markConnected(child,value);}
  const head=new Element('head'),body=new Element('body');body.isConnected=true;
  const videoIds=['wxv_4826684625689346048','wxv_6698028532780875778'];
  const videos=[],frames=[],containers=[];
  for(let index=0;index<videoIds.length;index++){
    const page=new Element('div');page.className='infinity-list__page';page.setAttribute('data-key',videoIds[index]);
    const outer=new Element('div');outer.className='mp-video-player';page.append(outer);
    const container=new Element('div');container.className='js_mpvedio page_video_wrapper';outer.append(container);
    const pageVideo=new Element('div');pageVideo.className='js_page_video page_video page_video_skin-normal';container.append(pageVideo);
    const inner=new Element('div');inner.className='js_inner inner not_fullscreen';pageVideo.append(inner);
    const poster=new Element('div');poster.className='js_video_poster video_poster';inner.append(poster);
    const video=new HTMLVideoElement();video.src='https://mpvideo.qpic.cn/video_'+index+'.f10002.mp4?vid='+videoIds[index];video.currentSrc=video.src;video._rect={width:640,height:360,top:index*100,left:20,right:660,bottom:index*100+360,toJSON(){return {x:20,y:index*100,width:640,height:360,top:index*100,left:20,right:660,bottom:index*100+360};}};poster.append(video);videos.push(video);
    const bar=new Element('div');bar.className='js_control video_opr video_opr_sns';pageVideo.append(bar);
    const barInner=new Element('div');barInner.className='opr_inner';bar.append(barInner);
    const left=new Element('div');left.className='opr_inner_fl';barInner.append(left);
    const frame=new Element('div');frame.className='opr_inner_fr';barInner.append(frame);
    const rate=new Element('div');rate.className='play_setting_mode play_setting_mode__rate';frame.append(rate);
    const fullscreen=new Element('div');fullscreen.className='screenSize_control js_full_screen_control full';frame.append(fullscreen);
    body.append(page);frames.push(frame);containers.push(container);
  }
  document={
    head,body,documentElement:body,readyState:'complete',visibilityState:'visible',scripts:[],title:'公众号测试文章',fullscreenElement:null,webkitFullscreenElement:null,
    querySelector(selector){return body.querySelector(selector);},querySelectorAll(selector){return body.querySelectorAll(selector);},
    getElementById(id){return [head,body].map(root=>root.id===id?root:root.querySelector('#'+id)).find(Boolean)||null;},
    createElement:tag=>tag.toLowerCase()==='video'?new HTMLVideoElement():new Element(tag),
    addEventListener(type,callback){documentListeners.set(type,callback);},removeEventListener(type){documentListeners.delete(type);},
    fire(type,extra={}){documentListeners.get(type)?.(Object.assign(new Event(type,{bubbles:true}),extra));},
    exitFullscreen(){document.fullscreenElement=null;document.webkitFullscreenElement=null;document.fire('fullscreenchange');return Promise.resolve();},
  };
  Element.prototype.requestFullscreen=function(){
    fullscreenCalls.push(this);document.fullscreenElement=this;document.webkitFullscreenElement=this;document.fire('fullscreenchange');return Promise.resolve();
  };
  const jobs=new Map(),feedIds=new Map();
  const fetch=async(url,options)=>{const payload=JSON.parse(options.body);requests.push({url,body:payload});let result={ok:true};
    if(url.endsWith('capture')){for(const feed of payload.feeds||[])if(!feedIds.has(feed.videoId))feedIds.set(feed.videoId,'mp:'+String(feedIds.size+1).padStart(24,'0'));result={accepted:payload.feeds.map(feed=>feedIds.get(feed.videoId))};}
    else if(url.endsWith('download')){let job=jobs.get(payload.id);if(!job){const feed=requests.flatMap(item=>item.url.endsWith('capture')?item.body.feeds:[]).find(item=>feedIds.get(item.videoId)===payload.id);job={id:'job-'+(jobs.size+1),feedId:payload.id,platform:'wechat_article',videoId:feed?.videoId,status:'downloading',bytes:10,total:100,quality:''};jobs.set(payload.id,job);}result={...job};}
    else if(url.endsWith('jobs'))result={jobs:[...jobs.values()].map(job=>({...job}))};
    else if(url.endsWith('heartbeat'))result={ok:true,revision:'r1'};
    return {ok:true,json:async()=>result};
  };
  const window={fetch,innerWidth:1000,innerHeight:700,Element,HTMLVideoElement,Event,addEventListener(type,callback){windowListeners.set(type,callback);},removeEventListener(type){windowListeners.delete(type);},
    msg_title:'公众号测试文章',nickname:'测试账号',parent:null,location:{},document,
    __videoPageInfos:videoIds.map((videoId,index)=>({video_id:videoId,content_noencode:'说明'+index,mp_video_trans_info:[{format_id:'10002',width:1920,height:1080,video_quality_wording:'超清',url:'https://mpvideo.qpic.cn/video_'+index+'.f10002.mp4?vid='+videoId}]}))};
  window.parent=window;
  const location={hostname:'mp.weixin.qq.com',pathname:'/s/test',search:'',href:'https://mp.weixin.qq.com/s/test',reload(){}};window.location=location;
  const context=vm.createContext({window,document,location,fetch,URL,URLSearchParams,Node:class{},Event,innerWidth:1000,innerHeight:700,console,
    setInterval:(callback,ms)=>{const id=++sequence;intervals.push({id,callback,ms});return id;},clearInterval(){},setTimeout:(callback,ms)=>{const id=++sequence;timeouts.set(id,{callback,ms});return id;},clearTimeout:id=>timeouts.delete(id),
    MutationObserver:class{constructor(callback){this.callback=callback;}observe(){}disconnect(){}},Promise,Date,Map,Set});
  vm.runInContext(fs.readFileSync(new URL('../extension/xiaohongshu/article-parser.js',import.meta.url),'utf8'),context);
  window.VimoWechatArticleParser=vm.runInContext('globalThis.VimoWechatArticleParser',context);
  vm.runInContext(fs.readFileSync(new URL('../public/article-bridge.js',import.meta.url),'utf8').replace('__LOCAL_ARTICLE_CONFIG__',JSON.stringify({base:'https://mp.weixin.qq.com/local/',token:'fixture',manager:'http://127.0.0.1/',revision:'r1'})),context);
  return {window,document,body,videos,frames,containers,jobs,feedIds,intervals,timeouts,requests,fullscreenCalls};
}

test('inline article player mounts in its native control bar and intercepts native video fullscreen',async()=>{
  const fixture=inlineArticleFixture();await new Promise(resolve=>setImmediate(resolve));
  const bridge=fixture.window.__VIMO_ARTICLE_BRIDGE__;
  await bridge.sync();bridge.tick();
  const controls=fixture.document.querySelectorAll('.vimo-article-download');
  assert.equal(controls.length,2);
  for(let index=0;index<2;index++){
    const host=controls[index],frame=fixture.frames[index];
    assert.equal(host.parentElement,frame);
    assert.equal(frame.children.indexOf(host),1,'download is placed before the native fullscreen control');
    assert.equal(frame.children[2].className.includes('screenSize_control'),true);
    assert.equal(host.children.find(child=>child.className==='play_setting').textContent,'下载');
  }
  assert.deepEqual([...fixture.feedIds.keys()],['wxv_4826684625689346048','wxv_6698028532780875778']);
  const secondFeed=fixture.requests.flatMap(item=>item.url.endsWith('capture')?item.body.feeds:[]).find(feed=>feed.videoId==='wxv_6698028532780875778');
  assert.equal(secondFeed.specs[0].fileFormat,'10002');
  await controls[1].emit('click');await new Promise(resolve=>setImmediate(resolve));await new Promise(resolve=>setImmediate(resolve));
  const started=fixture.requests.filter(item=>item.url.endsWith('download'));
  assert.equal(started.length,1);
  assert.equal(fixture.jobs.get(started[0].body.id).videoId,'wxv_6698028532780875778');
  await fixture.videos[0].requestFullscreen();
  assert.equal(fixture.fullscreenCalls.length,1);
  assert.equal(fixture.fullscreenCalls[0],fixture.containers[0],'fullscreen is delegated to the complete player, not the bare video element');
  assert.equal(fixture.document.fullscreenElement,fixture.containers[0]);
  assert.equal(fixture.containers[0].classList.contains('vimo-article-fullscreen'),true);
  assert.equal(fixture.videos[0].events.includes('webkitbeginfullscreen'),true);
  await controls[1].emit('click');
  const fullscreenToast=fixture.document.getElementById('__vimo_article_toast');
  assert.ok(fullscreenToast);
  assert.equal(fullscreenToast.parentElement,fixture.containers[0],'toast belongs to the fullscreen top layer');
  assert.match(fullscreenToast.shadowRoot.querySelector('span').textContent,/正在后台下载/);
  const nativeExit=fixture.frames[0].children[2];
  fixture.document.fire('click',{target:nativeExit,preventDefault(){},stopPropagation(){},stopImmediatePropagation(){}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(fixture.document.fullscreenElement,null);
  assert.equal(fixture.containers[0].classList.contains('vimo-article-fullscreen'),false);
  assert.equal(fixture.videos[0].events.includes('webkitendfullscreen'),true);
  assert.equal(fixture.document.getElementById('__vimo_article_toast').parentElement,fixture.body,'active toast returns to the document after fullscreen');
});
