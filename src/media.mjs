import path from 'node:path';
import { articleFeedId, normalizeArticleURL } from './wechat-article.mjs';

const PLATFORM_HOSTS={wechat:['video.qq.com','tc.qq.com'],xiaohongshu:['xhscdn.com'],wechat_article:['mpvideo.qpic.cn']};
const PLATFORM_NAMES={wechat:'腾讯视频 CDN',xiaohongshu:'小红书视频 CDN',wechat_article:'公众号视频 CDN'};

export function mediaURL(value, platform='wechat') {
  const u=new URL(value);
  const h=u.hostname.toLowerCase();
  const hosts=PLATFORM_HOSTS[platform];
  if(u.protocol!=='https:' || u.username || u.password || (u.port && u.port!=='443') ||
    !hosts || !hosts.some(base=>h===base || h.endsWith(`.${base}`))) {
    throw new Error(`仅接受${PLATFORM_NAMES[platform]||'受支持视频 CDN'}的 HTTPS 地址`);
  }
  return u;
}

export function safeFilename(title, id, quality='', fallback='视频号视频') {
  const clean=s=>String(s||'').normalize('NFC').replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g,'_').replace(/^\.+|[. ]+$/g,'').trim();
  const name=Array.from(clean(title)||fallback).slice(0,60).join('');
  const suffix=`_${clean(id).slice(-16)||'video'}${quality?'_'+clean(quality).slice(0,24):''}.mp4`;
  let stem=name;
  while(Buffer.byteLength(stem+suffix)>220)stem=Array.from(stem).slice(0,-1).join('');
  return stem+suffix;
}

export function normalizeStats(raw) {
  const count=value=>{
    if(typeof value==='number')return Number.isSafeInteger(value)&&value>=0?value:null;
    if(typeof value!=='string')return null;
    const text=value.trim().replace(/,/g,'');
    if(/^\d{1,15}$/.test(text)){const n=Number(text);return Number.isSafeInteger(n)?n:null;}
    if(/^\d{1,6}(?:\.\d{1,2})?[万亿千wWkK]\+?$/.test(text))return text.replace(/[wW]/,'万').replace(/[kK]/,'千');
    return null;
  };
  return Object.fromEntries(['likes','shares','comments'].map(key=>[key,count(raw?.[key])]));
}

export function normalizeFeed(raw) {
  if(!raw || typeof raw!=='object') throw new Error('视频信息为空');
  const platform=raw.platform||'wechat';
  if(!['wechat','xiaohongshu','wechat_article'].includes(platform))throw new Error('不支持的平台');
  if(platform==='wechat_article') {
    const article=normalizeArticleURL(raw.articleUrl),videoId=String(raw.videoId||'');
    const variants={},specs=[],seen=new Set();
    for(const [key,value] of Object.entries(raw.variants||{}).slice(0,16)) {
      if(!/^\d{5,8}$/.test(key)||seen.has(key))continue;
      try{variants[key]=mediaURL(String(value).replace(/^http:/,'https:'),platform).href;seen.add(key);}catch{}
    }
    if(raw.url) {
      const source=mediaURL(String(raw.url).replace(/^http:/,'https:'),platform);
      const format=/\.f(\d{5,8})\.mp4$/i.exec(source.pathname)?.[1];
      if(format&&!variants[format])variants[format]=source.href;
    }
    const preference=['10002','10102','10004','10104'];
    for(const item of (Array.isArray(raw.specs)?raw.specs:[]).slice(0,16)) {
      const format=String(item?.fileFormat||'');if(!variants[format]||seen.has('spec:'+format))continue;
      seen.add('spec:'+format);specs.push({fileFormat:format,width:Math.max(0,Number(item.width)||0),height:Math.max(0,Number(item.height)||0),label:String(item.label||format).slice(0,80)});
    }
    for(const format of Object.keys(variants))if(!specs.some(item=>item.fileFormat===format))specs.push({fileFormat:format,width:0,height:0,label:'平台画质'});
    specs.sort((a,b)=>{const ai=preference.indexOf(a.fileFormat),bi=preference.indexOf(b.fileFormat);return (ai<0?99:ai)-(bi<0?99:bi)||b.width*b.height-a.width*a.height;});
    if(!specs.length)throw new Error('这条公众号视频没有可下载的直链');
    const id=articleFeedId(article.href,videoId);
    return {id,platform,articleUrl:article.href,videoId,url:variants[specs[0].fileFormat],variants,
      title:String(raw.title||'公众号视频').slice(0,300),author:String(raw.author||'').slice(0,100),caption:String(raw.caption||'').slice(0,300),
      key:'',encLimit:0,specs,stats:normalizeStats(raw.stats)};
  }
  const source=new URL(String(raw.url||''));
  // Some Channels metadata advertises HTTP CDN URLs; download over HTTPS.
  if(source.protocol==='http:')source.protocol='https:';
  const url=mediaURL(source,platform);
  const key=String(raw.key??'');
  if(key && (!/^\d{1,20}$/.test(key) || BigInt(key)>0xffffffffffffffffn)) throw new Error('视频解码参数无效');
  if(typeof raw.key==='number' && !Number.isSafeInteger(raw.key)) throw new Error('解码参数精度已丢失，请重新打开视频页面');
  const encLimit=Number(raw.encLimit??131072);
  if(!Number.isInteger(encLimit) || encLimit<0 || encLimit>2097152) throw new Error('不支持此视频的加密范围');
  const variants={};
  const specs=(Array.isArray(raw.specs)?raw.specs:[]).slice(0,16).filter(x=>x && /^[\w.-]{1,64}$/.test(String(x.fileFormat||''))).map(x=>{
    if(platform==='xiaohongshu'&&x.url){const variant=new URL(x.url);if(variant.protocol==='http:')variant.protocol='https:';variants[String(x.fileFormat)]=mediaURL(variant,platform).href;}
    return {
    fileFormat:String(x.fileFormat),width:Math.max(0,Number(x.width)||0),height:Math.max(0,Number(x.height)||0),
    label:String(x.label||x.fileFormat).slice(0,80),
  };}).sort((a,b)=>b.width*b.height-a.width*a.height);
  let id=String(raw.id||url.searchParams.get('encfilekey')||'').slice(0,180);
  if(/^\d+$/.test(id))id=BigInt(id).toString();
  if(platform==='xiaohongshu')id='xhs:'+id.replace(/^xhs:/,'');
  return {id,platform,...(platform==='xiaohongshu'?{variants}:{}),
    title:String(raw.title||'视频号视频').slice(0,300),author:String(raw.author||'').slice(0,100),
    url:url.href,key:platform==='xiaohongshu'?'':key,encLimit:platform==='xiaohongshu'?0:encLimit,specs,stats:normalizeStats(raw.stats)};
}

export function qualityURL(feed, quality) {
  const url=mediaURL(feed.url,feed.platform);
  if(feed.platform==='wechat_article'){
    if(!quality||quality==='original') {
      const first=feed.specs?.[0]?.fileFormat;return mediaURL(feed.variants?.[first]||url.href,feed.platform);
    }
    if(!feed.specs.some(x=>x.fileFormat===quality)||!feed.variants?.[quality])throw new Error('该清晰度不在页面提供的列表中');
    return mediaURL(feed.variants[quality],feed.platform);
  }
  if(feed.platform==='xiaohongshu'){
    if(!quality||quality==='original')return url;
    if(!feed.specs.some(x=>x.fileFormat===quality)||!feed.variants?.[quality])throw new Error('该清晰度不在页面提供的列表中');
    return mediaURL(feed.variants[quality],feed.platform);
  }
  if(quality==='original') url.searchParams.set('X-snsvideoflag','original');
  else if(quality) {
    if(!feed.specs.some(x=>x.fileFormat===quality)) throw new Error('该清晰度不在页面提供的列表中');
    url.searchParams.set('X-snsvideoflag',quality);
  }
  return url;
}

export function publicFeed(feed) {
  const {url,key,variants,articleUrl,...safe}=feed;
  return safe;
}

export function insideDirectory(dir, name) {
  const candidate=path.resolve(dir,name);
  if(path.dirname(candidate)!==path.resolve(dir)) throw new Error('无效文件名');
  return candidate;
}
