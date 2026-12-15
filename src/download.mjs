import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { keystream, xorPrefix, isMP4 } from './isaac64.mjs';
import { mediaURL, qualityURL, safeFilename, insideDirectory } from './media.mjs';
import { lookup } from './network.mjs';

export { publicAddress, lookup } from './network.mjs';
export function validateMediaResponse(status,headers={},article=false) {
  const allowed=article?[200,206]:[200];
  if(!allowed.includes(status))return `视频服务器返回 ${status}，请重新打开视频后重试`;
  if(headers['content-encoding']&&headers['content-encoding']!=='identity')return '不支持压缩的视频响应';
  if(!article)return '';
  if(status===206){
    const range=/^bytes 0-(\d+)\/(\d+)$/i.exec(String(headers['content-range']||'')),total=Number(headers['content-length']||0);
    if(!range||!Number.isSafeInteger(total)||Number(range[2])!==total||Number(range[1])!==total-1)return '公众号视频服务器返回了不完整的文件范围';
  }else if(headers['content-range'])return '公众号视频服务器返回了异常的响应范围';
  return '';
}
export function openMedia(url,signal,platform='wechat',hops=0) {
  const safe=mediaURL(url,platform);
  const article=platform==='wechat_article';
  const headers={
    'User-Agent':article?'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 MicroMessenger/8.0.50':'Mozilla/5.0',
    'Referer':article?'https://mp.weixin.qq.com/':platform==='xiaohongshu'?'https://www.xiaohongshu.com/':'https://channels.weixin.qq.com/',
    'Accept-Encoding':'identity',...(article?{'Accept':'video/mp4,video/*;q=0.9,*/*;q=0.8','Range':'bytes=0-'}:{}),
  };
  return new Promise((resolve,reject)=>{
    const req=https.get(safe,{lookup,signal,headers},response=>{
      if([301,302,303,307,308].includes(response.statusCode)) {
        response.resume();
        if(hops>=3)return reject(new Error('视频地址重定向过多'));
        try{resolve(openMedia(new URL(response.headers.location,safe),signal,platform,hops+1));}catch(e){reject(e);}return;
      }
      const error=validateMediaResponse(response.statusCode,response.headers,article);
      if(error){response.resume();reject(new Error(error));return;}
      resolve(response);
    });
    req.setTimeout(30000,()=>req.destroy(new Error('视频服务器响应超时')));
    req.on('error',reject);
  });
}

export class MP4Decoder extends Transform {
  constructor(key,encLimit) {super();this.key=key;this.encLimit=encLimit;this.pending=[];this.pendingSize=0;this.offset=0;this.mask=null;this.ready=false;}
  _transform(chunk,encoding,callback) {
    try {
      if(!this.ready) {
        this.pending.push(chunk);this.pendingSize+=chunk.length;
        if(this.pendingSize<12)return callback();
        chunk=Buffer.concat(this.pending);this.pending=[];
        if(!isMP4(chunk)) {
          if(!this.key || !this.encLimit)throw new Error('未取得可用的解码参数，文件没有保存为 MP4');
          this.mask=keystream(this.key,this.encLimit);
          xorPrefix(chunk,0,this.mask);
          if(!isMP4(chunk))throw new Error('视频解码校验失败，请重新打开视频；此版本可能尚未适配');
        }
        this.ready=true;
      }else if(this.mask)xorPrefix(chunk,this.offset,this.mask);
      this.offset+=chunk.length;this.push(chunk);callback();
    }catch(e){callback(e);}
  }
  _flush(callback){callback(this.ready?null:new Error('下载内容过短，不是完整视频'));}
}

export async function saveVideo(feed,quality,job,directory,open=openMedia,externalSignal) {
  const timeout=AbortSignal.timeout(10*60*1000);
  const signal=externalSignal?AbortSignal.any([timeout,externalSignal]):timeout;
  let temporary;
  try {
    const response=await open(qualityURL(feed,quality),signal,feed.platform||'wechat');
    const expected=Number(response.headers['content-length']||0);
    if(!Number.isSafeInteger(expected) || expected<0 || expected>8*1024**3){response.destroy();throw new Error('视频文件大小超出支持范围（最大 8 GB）');}
    job.total=expected;job.status='downloading';
    fs.mkdirSync(directory,{recursive:true,mode:0o700});
    temporary=insideDirectory(directory,`.${job.id}.part`);
    const progress=new Transform({transform(chunk,encoding,callback){
      job.bytes+=chunk.length;
      if(job.bytes>8*1024**3)return callback(new Error('视频超过 8 GB，已停止下载'));
      callback(null,chunk);
    }});
    await pipeline(response,progress,new MP4Decoder(feed.key,feed.encLimit),fs.createWriteStream(temporary,{flags:'wx',mode:0o600}),{signal});
    if(expected && job.bytes!==expected)throw new Error('下载不完整，请重试');
    const fallback=feed.platform==='wechat_article'?'公众号视频':feed.platform==='xiaohongshu'?'小红书视频':'视频号视频';
    const base=safeFilename(feed.title,feed.id,quality,fallback);
    let filename=base;
    for(let i=0;;i++) {
      try{fs.linkSync(temporary,insideDirectory(directory,filename));break;}
      catch(e){if(e.code!=='EEXIST' || i>999)throw e;filename=base.replace(/\.mp4$/,`_${i+1}.mp4`);}
    }
    fs.unlinkSync(temporary);temporary=null;
    job.filename=filename;job.status='done';job.finishedAt=new Date().toISOString();
  } catch(e) {
    job.status='failed';
    job.error=e.name==='TimeoutError'?'下载超过十分钟，已停止':e.name==='AbortError'?'下载已停止':e.message.replace(/https?:\/\/\S+/g,'[视频地址]');
    job.finishedAt=new Date().toISOString();
  } finally {if(temporary)try{fs.unlinkSync(temporary);}catch{}}
  return job;
}
