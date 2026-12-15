import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { isTarget } from './config.mjs';

const hopHeaders=['connection','proxy-connection','proxy-authorization','proxy-authenticate','keep-alive','transfer-encoding','te','trailer','upgrade'];
export function cleanHeaders(source) {const copy={...source};for(const key of hopHeaders)delete copy[key];return copy;}
export function injectHTML(html,sourceURL) {
  // Only target video pages are modified. Remove policies that reject the added
  // same-installation bridge; keep ordinary upstream TLS certificate validation.
  html=html.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi,'');
  const tag=`<script src="${sourceURL}"></script>`;
  if(/<head\b[^>]*>/i.test(html))return html.replace(/<head\b[^>]*>/i,m=>m+tag);
  return tag+html;
}
export function shouldInjectPage(host,requestURL) {
  if(host==='mp.weixin.qq.com') {
    try {
      const url=new URL(requestURL,'https://mp.weixin.qq.com');
      if(/^\/s(?:\/|$)/.test(url.pathname)||/^\/mp\/appmsg\/show\/?$/.test(url.pathname))return true;
      return /^\/mp\/readtemplate\/?$/.test(url.pathname)&&(url.searchParams.get('t')==='pages/video_player_tmpl'||url.searchParams.get('action')==='mpvideo');
    }catch{return false;}
  }
  return ['channels.weixin.qq.com','liteapp.weixin.qq.com'].includes(host);
}
export function createProxy({certificates,bridgeURL,bridgeSource,handleBridge,onInject=()=>{},onError=()=>{},upstream=https.request}) {
  const sockets=new Set();
  const parser=http.createServer((request,response)=>{
    const host=request.socket.channelsTarget;
    if(!isTarget(host) || request.headers.host?.split(':')[0]?.toLowerCase()!==host || !request.url.startsWith('/') || request.url.startsWith('//')) {
      response.writeHead(421);response.end('Host mismatch');return;
    }
    if(handleBridge(request,response,host))return;
    const headers=cleanHeaders(request.headers);
    headers.host=host;headers['accept-encoding']='identity';
    const htmlHost=shouldInjectPage(host,request.url);
    // Cached video HTML cannot receive a new script; make these requests fresh.
    if(htmlHost || (host==='res.wx.qq.com' && /finder|channels|liteapp/i.test(request.url))) {
      delete headers['if-none-match'];delete headers['if-modified-since'];
    }
    const remote=upstream({hostname:host,port:443,path:request.url,method:request.method,headers,ALPNProtocols:['http/1.1']},incoming=>{
      const content=String(incoming.headers['content-type']||'');
      const html=htmlHost && /text\/html/.test(content);
      const js=host==='res.wx.qq.com' && /javascript/.test(content) && /finder|channels|liteapp/i.test(request.url) && !/wasm_video_decode/.test(request.url);
      const outgoing=cleanHeaders(incoming.headers);
      const status=incoming.statusCode||502;
      if(status!==200 || (!html&&!js)) {
        response.writeHead(status,outgoing);incoming.pipe(response);
        incoming.on('error',()=>response.destroy());return;
      }
      let bytes=0;const chunks=[];
      incoming.on('data',chunk=>{
        bytes+=chunk.length;
        if(bytes>12*1024*1024){incoming.destroy(new Error('视频页面资源超过处理上限'));return;}
        chunks.push(chunk);
      });
      incoming.on('error',()=>{if(!response.headersSent){response.writeHead(502);response.end('Video page resource could not be loaded');}else response.destroy();});
      incoming.on('end',()=>{
        try {
          let body=Buffer.concat(chunks);
          const encoding=incoming.headers['content-encoding'];
          const decodeOptions={maxOutputLength:16*1024*1024};
          if(encoding==='gzip')body=zlib.gunzipSync(body,decodeOptions);
          else if(encoding==='br')body=zlib.brotliDecompressSync(body,decodeOptions);
          else if(encoding==='deflate')body=zlib.inflateSync(body,decodeOptions);
          else if(encoding && encoding!=='identity')throw new Error('未知压缩类型');
          const text=body.toString('utf8');
          const sourceURL=typeof bridgeURL==='function'?bridgeURL(host,request):bridgeURL;
          const modified=html?injectHTML(text,sourceURL):(typeof bridgeSource==='function'?bridgeSource():bridgeSource)+'\n'+text;
          for(const key of ['content-length','content-encoding','etag','content-security-policy','content-security-policy-report-only','content-md5','digest'])delete outgoing[key];
          outgoing['cache-control']='no-store';outgoing['content-length']=Buffer.byteLength(modified);
          response.writeHead(status,outgoing);response.end(modified);onInject(host,html?'html':'script');
        }catch{if(!response.headersSent){response.writeHead(502);response.end('Video page injection failed');}else response.destroy();}
      });
    });
    remote.setTimeout(30000,()=>remote.destroy(new Error('上游响应超时')));
    remote.on('error',()=>{onError('视频号上游连接失败');if(!response.headersSent){response.writeHead(502);response.end('Upstream unavailable');}else response.destroy();});
    request.on('aborted',()=>remote.destroy());response.on('close',()=>{if(!response.writableFinished)remote.destroy();});
    request.pipe(remote);
  });
  parser.on('clientError',(_error,socket)=>socket.destroy());
  const proxy=http.createServer((_request,response)=>{response.writeHead(403);response.end('HTTPS video page proxy only');});
  proxy.on('connection',socket=>{
    sockets.add(socket);
    // HTTP removes its socket error listener when CONNECT hands over the
    // connection, including rejected tunnels that can still receive a reset.
    socket.on('error',()=>socket.destroy());
    socket.on('close',()=>sockets.delete(socket));
  });
  proxy.on('connect',(request,socket,head)=>{
    const match=/^([a-z0-9.-]+):443$/i.exec(request.url||'');
    const host=match?.[1].toLowerCase();
    if(!host || !isTarget(host)){socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\nOnly video page hosts are allowed');return;}
    if(!certificates.has(host)){socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\nEnable WeChat in the local dashboard first');return;}
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if(head.length)socket.unshift(head);
    const secured=new tls.TLSSocket(socket,{isServer:true,secureContext:tls.createSecureContext(certificates.get(host)),ALPNProtocols:['http/1.1']});
    secured.channelsTarget=host;
    secured.on('error',()=>{onError('视频号 TLS 连接未建立，请检查本机证书信任');socket.destroy();});
    parser.emit('connection',secured);
  });
  proxy.on('clientError',(_error,socket)=>socket.destroy());
  return {server:proxy,close(){for(const socket of sockets)socket.destroy();return new Promise(resolve=>proxy.close(resolve));}};
}
