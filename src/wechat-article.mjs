import crypto from 'node:crypto';
import https from 'node:https';
import { lookup } from './network.mjs';

export const ARTICLE_HOST='mp.weixin.qq.com';
const VIDEO_ID=/^wxv_[A-Za-z0-9_-]{6,90}$/;
const FORMAT_ID=/^\d{5,8}$/;

export function normalizeArticleURL(value) {
  const url=new URL(String(value||''));
  if(url.protocol==='http:')url.protocol='https:';
  const articlePath=/^\/s(?:\/|$)/.test(url.pathname)||/^\/mp\/appmsg\/show\/?$/.test(url.pathname);
  if(url.protocol!=='https:'||url.hostname.toLowerCase()!==ARTICLE_HOST||url.username||url.password||(url.port&&url.port!=='443')||!articlePath) {
    throw new Error('仅接受 https://mp.weixin.qq.com/s/ 的公众号文章地址');
  }
  if(url.href.length>10000)throw new Error('公众号文章地址过长');
  url.hash='';
  return url;
}

export function articleFeedId(articleUrl,videoId) {
  const url=normalizeArticleURL(articleUrl);
  if(!VIDEO_ID.test(String(videoId||'')))throw new Error('无效的公众号视频标识');
  const identity=new URL(url);
  const keep=new Set(['__biz','mid','idx','sn','chksm']);
  identity.search='';
  for(const [key,value] of [...url.searchParams].filter(([key])=>keep.has(key)).sort(([a],[b])=>a.localeCompare(b)))identity.searchParams.append(key,value);
  const canonical=(/^\/s\/[^/]+/.test(url.pathname)?url.origin+url.pathname:identity.href)+'\n'+videoId;
  return 'mp:'+crypto.createHash('sha256').update(canonical).digest('hex').slice(0,24);
}

export function decodeArticleText(value) {
  return String(value||'')
    .replace(/\\x([0-9a-f]{2})/gi,(_,hex)=>String.fromCharCode(Number.parseInt(hex,16)))
    .replace(/\\u([0-9a-f]{4})/gi,(_,hex)=>String.fromCharCode(Number.parseInt(hex,16)))
    .replace(/\\\//g,'/')
    .replace(/\\'/g,"'")
    .replace(/\\"/g,'"')
    .replace(/&amp;/gi,'&')
    .replace(/&quot;/gi,'"')
    .replace(/&#39;|&apos;/gi,"'")
    .replace(/&#x([0-9a-f]+);/gi,(_,hex)=>String.fromCodePoint(Number.parseInt(hex,16)))
    .replace(/&#(\d+);/g,(_,digits)=>String.fromCodePoint(Number(digits)));
}

function stripMarkup(value) {
  return decodeArticleText(String(value||'').replace(/<[^>]*>/g,' ')).replace(/\s+/g,' ').trim();
}

function metaContent(html,property) {
  const escaped=property.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const direct=new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`,'i').exec(html)
    ||new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`,'i').exec(html);
  return direct?.[1]||'';
}

function articleTitle(html) {
  const element=/<h1[^>]*id=["']activity-name["'][^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1];
  const variable=/var\s+msg_title\s*=\s*(['"])([\s\S]*?)\1/.exec(html)?.[2];
  return stripMarkup(element||metaContent(html,'og:title')||variable||'').slice(0,300);
}

function articleAuthor(html) {
  const element=/<(?:a|strong|span)[^>]*id=["']js_name["'][^>]*>([\s\S]*?)<\/(?:a|strong|span)>/i.exec(html)?.[1];
  const variable=/var\s+nickname\s*=\s*(['"])([\s\S]*?)\1/.exec(html)?.[2];
  return stripMarkup(element||metaContent(html,'og:article:author')||variable||'').slice(0,100);
}

function bracketArray(text,start) {
  const open=text.indexOf('[',start);if(open<0)return null;
  let depth=0,quote='',escaped=false;
  for(let i=open;i<text.length;i++){
    const char=text[i];
    if(quote){if(escaped)escaped=false;else if(char==='\\')escaped=true;else if(char===quote)quote='';continue;}
    if(char==='\''||char==='"'||char==='`'){quote=char;continue;}
    if(char==='[')depth++;else if(char===']'&&--depth===0)return text.slice(open,i+1);
  }
  return null;
}

function field(window,names) {
  for(const name of names){
    const match=new RegExp(`(?:^|[,{\\s])${name}\\s*:\\s*(['"])([\\s\\S]*?)\\1`).exec(window);
    if(match)return decodeArticleText(match[2]);
  }
  return '';
}

function safeArticleMedia(raw) {
  try {
    let url=decodeArticleText(raw).trim();
    if(url.startsWith('//'))url='https:'+url;
    const parsed=new URL(url);
    if(parsed.protocol==='http:')parsed.protocol='https:';
    if(parsed.protocol!=='https:'||parsed.hostname.toLowerCase()!=='mpvideo.qpic.cn'||parsed.username||parsed.password||(parsed.port&&parsed.port!=='443'))return null;
    if(!/\.mp4$/i.test(parsed.pathname)||/\.m3u8(?:\?|$)/i.test(parsed.href))return null;
    return parsed;
  }catch{return null;}
}

function parseVideoInfo(info) {
  const variants={},specs=[],seen=new Set();
  const starts=[...info.matchAll(/format_id\s*:\s*['"]?(\d{5,8})['"]?/g)];
  for(let i=0;i<starts.length;i++){
    const format=starts[i][1],end=starts[i+1]?.index??info.length,part=info.slice(starts[i].index,end);
    if(seen.has(format)||!FORMAT_ID.test(format))continue;
    const rawURL=/\burl\s*:\s*\(?\s*(['"])([\s\S]*?)\1/.exec(part)?.[2];
    const media=safeArticleMedia(rawURL);if(!media)continue;
    seen.add(format);variants[format]=media.href;
    const width=Math.max(0,Number(field(part,['width']))||0),height=Math.max(0,Number(field(part,['height']))||0);
    const quality=field(part,['video_quality_wording','quality_wording']).slice(0,24);
    const dimensions=width&&height?`${width} × ${height}`:'';
    specs.push({fileFormat:format,width,height,label:[quality,dimensions].filter(Boolean).join(' · ')||'平台画质'});
  }
  const preference=['10002','10102','10004','10104'];
  specs.sort((a,b)=>{const ai=preference.indexOf(a.fileFormat),bi=preference.indexOf(b.fileFormat);return (ai<0?99:ai)-(bi<0?99:bi)||b.width*b.height-a.width*a.height;});
  return {variants,specs};
}

function findVideoIds(html) {
  const ids=[...html.matchAll(/\bvideo_id\s*:\s*['"](wxv_[A-Za-z0-9_-]{6,90})['"]/g)];
  return ids;
}

export function extractWechatArticleVideos(html) {
  const text=String(html||'');
  const title=articleTitle(text)||'公众号视频';
  const author=articleAuthor(text);
  const occurrences=findVideoIds(text),videos=[],seen=new Set();
  for(let i=0;i<occurrences.length;i++){
    const videoId=occurrences[i][1];
    const start=occurrences[i].index,end=occurrences[i+1]?.index??text.length;
    const block=text.slice(start,Math.min(end,start+50000));
    const infoAt=block.search(/mp_video_trans_info\s*:/);
    if(infoAt<0)continue;
    const array=bracketArray(block,infoAt);if(!array)continue;
    const parsed=parseVideoInfo(array);
    if(!parsed.specs.length)continue;
    if(seen.has(videoId))continue;
    seen.add(videoId);
    const caption=(field(block,['content_noencode','content'])||field(block.slice(infoAt+array.length),['content_noencode','content'])).replace(/\s+/g,' ').trim().slice(0,300);
    videos.push({videoId,title,caption,author,variants:parsed.variants,specs:parsed.specs});
  }
  return {title,author,videos};
}

export function openArticle(url,signal,hops=0) {
  const safe=normalizeArticleURL(url);
  return new Promise((resolve,reject)=>{
    const req=https.get(safe,{lookup,signal,headers:{
      'User-Agent':'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 MicroMessenger/8.0.50',
      'Referer':'https://mp.weixin.qq.com/','Accept':'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8','Accept-Encoding':'identity',
    }},response=>{
      if([301,302,303,307,308].includes(response.statusCode)){
        response.resume();
        if(hops>=3)return reject(new Error('公众号文章重定向过多'));
        try{resolve(openArticle(new URL(response.headers.location,safe),signal,hops+1));}catch(error){reject(error);}return;
      }
      if(response.statusCode!==200){response.resume();reject(new Error(`公众号文章返回 ${response.statusCode}，请确认文章可公开访问`));return;}
      if(response.headers['content-encoding']&&response.headers['content-encoding']!=='identity'){response.resume();reject(new Error('不支持压缩的文章响应'));return;}
      resolve(response);
    });
    req.setTimeout(20000,()=>req.destroy(new Error('读取公众号文章超时')));
    req.on('error',reject);
  });
}

export async function loadWechatArticle(value,{open=openArticle,signal}={}) {
  const safe=normalizeArticleURL(value);
  const response=await open(safe.href,signal||AbortSignal.timeout(30000));
  const chunks=[];let bytes=0;
  for await(const chunk of response){
    bytes+=chunk.length;if(bytes>12*1024*1024)throw new Error('公众号文章超过 12 MB，无法处理');chunks.push(chunk);
  }
  return {url:safe.href,html:Buffer.concat(chunks).toString('utf8')};
}

export async function resolveWechatArticle(value,options={}) {
  const page=await loadWechatArticle(value,options);
  const article=extractWechatArticleVideos(page.html);
  return {articleUrl:page.url,...article};
}

export function buildArticleFeed(articleUrl,video) {
  if(!video?.variants||!video.specs?.length)throw new Error('这条公众号视频没有可下载的直链');
  return {
    id:articleFeedId(articleUrl,video.videoId),platform:'wechat_article',articleUrl,videoId:video.videoId,
    title:video.title||'公众号视频',author:video.author||'',caption:video.caption||'',
    url:video.variants[video.specs[0].fileFormat],variants:video.variants,specs:video.specs,
    key:'',encLimit:0,stats:{likes:null,shares:null,comments:null},
  };
}
