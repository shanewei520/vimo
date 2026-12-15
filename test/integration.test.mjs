import { test,before,after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { prepareCertificates } from '../src/certificates.mjs';
import { createProxy } from '../src/proxy.mjs';
import { createApplication } from '../src/server.mjs';
import { BRIDGE_BASE, HOSTS } from '../src/config.mjs';

const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'channels-integration-'));
let certificates;
before(()=>{certificates=prepareCertificates(temporary);});
after(()=>fs.rmSync(temporary,{recursive:true,force:true}));
const listen=(server)=>new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve(server.address().port)));
async function freePort(){const s=net.createServer();const port=await listen(s);await new Promise(r=>s.close(r));return port;}
async function proxied(port,target,requestPath,options={}) {
  const socket=net.connect(port,'127.0.0.1');
  const established=new Promise((resolve,reject)=>{
    socket.once('error',reject);
    socket.once('data',chunk=>resolve(chunk.toString()));
  });
  socket.write(`CONNECT ${target}:443 HTTP/1.1\r\nHost: ${target}:443\r\n\r\n`);
  const initial=await established;
  if(!initial.includes('200 Connection Established')){socket.destroy();return initial;}
  const secured=tls.connect({socket,servername:target,ca:fs.readFileSync(certificates.rootCert),ALPNProtocols:['http/1.1']});
  await new Promise((resolve,reject)=>{secured.once('secureConnect',resolve);secured.once('error',reject);});
  const body=options.body?JSON.stringify(options.body):'';
  const headers={Host:options.host||target,Connection:'close',...(body?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}:{}),...options.headers};
  const done=new Promise((resolve,reject)=>{const chunks=[];secured.on('data',c=>chunks.push(c));secured.on('end',()=>resolve(Buffer.concat(chunks).toString()));secured.on('error',reject);});
  secured.write(`${options.method||'GET'} ${requestPath} HTTP/1.1\r\n${Object.entries(headers).map(([k,v])=>`${k}: ${v}`).join('\r\n')}\r\n\r\n${body}`);
  return done;
}
test('root CA cannot authenticate an unrelated domain',()=>{
  const config=path.join(temporary,'unrelated.cnf'),key=path.join(temporary,'unrelated.key'),csr=path.join(temporary,'unrelated.csr'),crt=path.join(temporary,'unrelated.crt');
  fs.writeFileSync(config,'subjectAltName=DNS:unrelated.example\nbasicConstraints=CA:FALSE\n');
  const openssl=args=>execFileSync(process.platform==='win32'?'openssl':'/usr/bin/openssl',args,{stdio:'pipe'});
  openssl(['req','-new','-newkey','rsa:2048','-nodes','-subj','/CN=unrelated.example','-keyout',key,'-out',csr]);
  openssl(['x509','-req','-in',csr,'-CA',certificates.rootCert,'-CAkey',path.join(temporary,'certs/root.key'),'-CAserial',path.join(temporary,'certs/root.srl'),'-CAcreateserial','-days','1','-extfile',config,'-out',crt]);
  assert.throws(()=>openssl(['verify','-CAfile',certificates.rootCert,crt]),error=>/permitted subtree violation/.test(String(error.stdout)+String(error.stderr)));
});
test('upgrading certificate hosts retires the old root and creates the article host leaf',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vimo-cert-migration-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const old=prepareCertificates(dir),oldRoot=fs.readFileSync(old.rootCert);
  fs.unlinkSync(path.join(dir,'certs/hosts.json'));
  const next=prepareCertificates(dir),retired=fs.readdirSync(path.join(dir,'certs')).filter(name=>/^retired-root-[a-fA-F0-9]+\.crt$/i.test(name));
  assert.equal(retired.length,1);assert.deepEqual(fs.readFileSync(path.join(dir,'certs',retired[0])),oldRoot);
  assert.notDeepEqual(fs.readFileSync(next.rootCert),oldRoot);assert.ok(next.contexts.has('mp.weixin.qq.com'));
  const leaf=new crypto.X509Certificate(fs.readFileSync(path.join(dir,'certs/mp.weixin.qq.com.crt')));
  assert.equal(leaf.checkIssued(new crypto.X509Certificate(fs.readFileSync(next.rootCert))),true);
});
test('HTTPS proxy injects compressed video HTML and refuses unrelated hosts',async t=>{
  let observed;
  const fixture=http.createServer((req,res)=>{observed=req.headers;const body=zlib.gzipSync('<html><head><title>Fixture</title></head><body>clip</body></html>');res.writeHead(200,{'Content-Type':'text/html','Content-Encoding':'gzip','Content-Length':body.length,'Content-Security-Policy':"script-src 'none'"});res.end(body);});
  const fixturePort=await listen(fixture);
  const proxy=createProxy({certificates:certificates.contexts,bridgeURL:'https://channels.weixin.qq.com/local-test.js',bridgeSource:'/* fixture bridge */',handleBridge:()=>false,
    upstream:(options,cb)=>http.request({...options,hostname:'127.0.0.1',port:fixturePort},cb)});
  const port=await listen(proxy.server);
  t.after(async()=>{await proxy.close();fixture.closeAllConnections();await new Promise(r=>fixture.close(r));});
  const html=await proxied(port,HOSTS[0],'/web/pages/feed');
  assert.match(html,/200 OK/);assert.match(html,/<head><script src="https:\/\/channels.weixin.qq.com\/local-test.js"><\/script>/);assert.doesNotMatch(html,/content-security-policy:/i);
  assert.equal(observed.host,HOSTS[0]);
  assert.match(await proxied(port,'example.com','/'),/403 Forbidden/);
  assert.match(await proxied(port,HOSTS[0],'/',{host:'example.com'}),/421/);
});
test('a reset during a rejected CONNECT keeps the homepage and proxy available',{timeout:5000},async t=>{
  const appPort=await freePort(),proxyPort=await freePort();
  const application=await createApplication({appPort,proxyPort,data:path.join(temporary,'reset-data'),downloads:path.join(temporary,'reset-downloads'),certificates,networkStatus:()=>({enabled:false})});
  t.after(()=>application.close());
  // The rejection has already detached Node's HTTP socket error listener.
  // Inject the transport error here to reproduce the crash deterministically.
  application.proxy.server.once('connect',(_request,socket)=>socket.destroy(Object.assign(new Error('read ECONNRESET'),{code:'ECONNRESET'})));
  const client=net.connect(proxyPort,'127.0.0.1');
  client.on('error',()=>{});
  const closed=new Promise(resolve=>client.once('close',resolve));
  client.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n');
  client.resume();await closed;
  const origin=`http://127.0.0.1:${appPort}`;
  assert.equal((await fetch(origin+'/health')).status,200);
  assert.equal((await fetch(origin+'/')).status,200);
  assert.match(await proxied(proxyPort,'example.com','/'),/403 Forbidden/);
});
test('local session authentication, secure bridge, download and private history',async t=>{
  const appPort=await freePort(),proxyPort=await freePort(),data=path.join(temporary,'app-data'),downloads=path.join(temporary,'downloads');
  const mp4=Buffer.concat([Buffer.from('000000186674797069736f6d0000020069736f6d69736f326d703431','hex'),Buffer.alloc(2000)]);
  const application=await createApplication({appPort,proxyPort,data,downloads,certificates,networkStatus:()=>({enabled:false,service:'Fixture'}),openMedia:async()=>{const r=Readable.from([mp4]);r.headers={'content-length':String(mp4.length)};return r;}});
  t.after(()=>application.close());
  const origin=`http://127.0.0.1:${appPort}`;
  const request=(route,payload,headers={})=>fetch(origin+route,{method:payload?'POST':'GET',headers:{'X-Local-Token':application.token,...(payload?{'Content-Type':'application/json'}:{}),...headers},...(payload?{body:JSON.stringify(payload)}:{})});
  assert.equal((await fetch(origin+'/api/state')).status,403);
  assert.equal((await request('/api/state',null,{Origin:'https://evil.example'})).status,403);
  const hostileHost=await new Promise(resolve=>http.get(origin+'/api/state',{headers:{Host:'evil.example','X-Local-Token':application.token}},r=>{r.resume();resolve(r.statusCode);}));
  assert.equal(hostileHost,403);
  const pac=await fetch(origin+'/proxy.pac').then(r=>r.text());assert.match(pac,/PROXY 127.0.0.1/);assert.match(pac,/; DIRECT/);assert.doesNotMatch(pac,/shExpMatch/);
  const feed={id:'fixture-video',title:'中文标题 / 测试',author:'Fixture',url:'https://finder.video.qq.com/a?token=private-token',key:'1',specs:[]};
  const bridge=BRIDGE_BASE+application.token+'/';
  const captured=await proxied(proxyPort,HOSTS[0],bridge+'capture',{method:'POST',headers:{Origin:'https://liteapp.weixin.qq.com','X-Local-Token':application.token},body:{feeds:[feed]}});
  assert.match(captured,/200 OK/);assert.match(captured,/fixture-video/);assert.match(captured,/Access-Control-Allow-Origin: https:\/\/liteapp.weixin.qq.com/i);
  const rejected=await proxied(proxyPort,HOSTS[0],bridge+'capture',{method:'POST',headers:{Origin:'https://evil.example','X-Local-Token':application.token},body:{feeds:[feed]}});assert.match(rejected,/403/);
  const job=await request('/api/download',{id:feed.id,quality:''}).then(r=>r.json());
  let result;
  for(let i=0;i<40;i++){result=await request('/api/state').then(r=>r.json());if(result.jobs[0]?.status==='done')break;await new Promise(r=>setTimeout(r,25));}
  assert.equal(result.jobs[0].id,job.id);assert.equal(result.jobs[0].status,'done');assert.deepEqual(fs.readFileSync(path.join(downloads,result.jobs[0].filename)),mp4);
  assert.equal(result.feeds[0].url,undefined);assert.equal(result.feeds[0].key,undefined);
  const history=fs.readFileSync(path.join(data,'history.json'),'utf8');assert.doesNotMatch(history,/private-token|finder.video.qq.com|"key"/);
  const repeat=await request('/api/download',{id:feed.id,quality:''}).then(r=>r.json());
  assert.equal(repeat.id,job.id);assert.equal(repeat.reused,true);
  assert.equal(fs.readdirSync(downloads).length,1,'a repeated completed download does not create another file');
  await request('/api/capture',{feeds:[{...feed,title:'同一个视频更新了描述'}]});
  const revisited=await request('/api/state').then(r=>r.json());
  assert.equal(revisited.feeds.length,1);assert.equal(revisited.jobs.length,1);
  const snapshots=await request('/api/jobs',{}).then(r=>r.json());
  assert.equal(snapshots.jobs[0].exists,true);assert.equal(snapshots.jobs[0].status,'done');
});
test('downloads survive revisits without duplicate queue entries; missing files can be downloaded again',async t=>{
  const appPort=await freePort(),proxyPort=await freePort(),data=path.join(temporary,'dedupe-data'),downloads=path.join(temporary,'dedupe-downloads');
  const mp4=Buffer.from('000000186674797069736f6d0000020069736f6d69736f326d7034310000000866726565','hex');
  let release;const gate=new Promise(resolve=>release=resolve);
  const application=await createApplication({appPort,proxyPort,data,downloads,certificates,networkStatus:()=>({enabled:false}),openMedia:async()=>{await gate;const r=Readable.from([mp4]);r.headers={'content-length':String(mp4.length)};return r;}});
  t.after(()=>application.close());
  const origin=`http://127.0.0.1:${appPort}`,headers={'X-Local-Token':application.token,'Content-Type':'application/json'};
  const post=(route,payload)=>fetch(origin+'/api/'+route,{method:'POST',headers,body:JSON.stringify(payload)}).then(r=>r.json());
  await post('capture',{feeds:[{id:'revisited',title:'反复浏览同一视频',url:'https://finder.video.qq.com/revisited',key:'1'}]});
  const first=await post('download',{id:'revisited'}),second=await post('download',{id:'revisited'});
  assert.equal(second.id,first.id);assert.equal(application.jobs.length,1);
  release();
  for(let i=0;i<40&&application.jobs[0].status!=='done';i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(application.jobs[0].status,'done');
  const complete=await post('download',{id:'revisited'});assert.equal(complete.id,first.id);
  fs.unlinkSync(path.join(downloads,complete.filename));
  const retry=await post('download',{id:'revisited'});assert.notEqual(retry.id,first.id);
  for(let i=0;i<40&&application.jobs.at(-1).status!=='done';i++)await new Promise(r=>setTimeout(r,10));
  const state=await fetch(origin+'/api/state',{headers}).then(r=>r.json());
  assert.equal(state.jobs.length,1);assert.equal(state.jobs[0].id,retry.id);assert.equal(fs.readdirSync(downloads).length,1);
  assert.equal(fs.readFileSync(path.join(data,'session-token'),'utf8'),application.token);
  assert.equal(fs.statSync(path.join(data,'session-token')).mode&0o777,0o600);
});

test('a fresh XHS-only installation starts without generating a video proxy certificate',async t=>{
  const data=path.join(temporary,'xhs-only'),appPort=await freePort(),proxyPort=await freePort();
  const application=await createApplication({data,appPort,proxyPort,networkStatus:()=>({enabled:false})});
  t.after(()=>application.close());
  assert.equal((await fetch(`http://127.0.0.1:${appPort}/health`)).status,200);
  assert.equal(fs.existsSync(path.join(data,'certs')),false);
  const socket=net.connect(proxyPort,'127.0.0.1');
  const reply=new Promise((resolve,reject)=>{socket.once('data',chunk=>resolve(chunk.toString()));socket.once('error',reject);});
  socket.write('CONNECT channels.weixin.qq.com:443 HTTP/1.1\r\nHost: channels.weixin.qq.com:443\r\n\r\n');
  assert.match(await reply,/503 Service Unavailable/);socket.destroy();
});
