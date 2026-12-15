import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { noteLink, feedFromHTML, createLinkQueue } from '../src/xiaohongshu-link.mjs';

const id='6afb139e0000000018025b6b',url=`https://www.xiaohongshu.com/explore/${id}?xsec_token=private-link&xsec_source=pc_feed`;
const raw={id,platform:'xiaohongshu',title:'测试视频',url:'https://sns-video-bd.xhscdn.com/video.mp4',specs:[]};
const turn=()=>new Promise(resolve=>setImmediate(resolve));
test('note links reject unrelated hosts and credentials; private query data is limited to the request',()=>{
  assert.equal(noteLink(url+'&unrelated=secret').url,url);
  for(const u of ['https://127.0.0.1/explore/'+id,'http://www.xiaohongshu.com/explore/'+id,'https://www.xiaohongshu.com.evil.example/explore/'+id,'https://user:pass@www.xiaohongshu.com/explore/'+id,'https://www.xiaohongshu.com:8443/explore/'+id,'https://www.xiaohongshu.com/login'])assert.throws(()=>noteLink(u));
});
test('page state is parsed as data, preserves quoted undefined and chooses the requested note H264 stream',()=>{
  const note={title:'undefined 不应被改写',user:{nickname:'作者'},video:{media:{stream:{h264:[{masterUrl:raw.url,width:720,height:1280},{masterUrl:'https://sns-video-bd.xhscdn.com/high.mp4',width:1080,height:1920}],h265:[{masterUrl:'https://sns-video-bd.xhscdn.com/hevc.mp4',width:2160,height:3840}]}}}};
  const state=JSON.stringify({note:{noteDetailMap:{[id]:{note},unrelated:{note:{...note,title:'其他视频'}}}},empty:null}).replace('"empty":null','"empty":undefined');
  const feed=feedFromHTML(`<script>window.__INITIAL_STATE__=${state};</script>`,id);
  assert.equal(feed.title,note.title);assert.equal(feed.specs.length,2);assert.match(feed.url,/high\.mp4$/);assert.equal(feed.id,'xhs:'+id);
  assert.throws(()=>feedFromHTML(`<script>window.__INITIAL_STATE__=${state};globalThis.compromised=true;</script>`,id));
  assert.throws(()=>feedFromHTML(`<script>window.__INITIAL_STATE__=${state}</script>`,'other123'));
});
test('link queue uses the paired browser after login redirects, binds results to owner and note, and hides signed URLs',async()=>{
  let enqueued=0;
  const queue=createLinkQueue({resolve:async()=>{throw new Error('登录');},onFeed:feed=>{assert.equal(feed.id,'xhs:'+id);enqueued++;return {id:'download-1'};}});
  const task=queue.create(url);assert.equal(queue.create(url).id,task.id);await turn();
  assert.equal(queue.list()[0].status,'waiting_browser');assert.doesNotMatch(JSON.stringify(queue.list()),/private-link|xsec_token/);
  const claim=queue.claim('extension-a');assert.equal(claim.url,url);assert.equal(queue.claim('extension-b'),null);
  assert.throws(()=>queue.complete('extension-b',{id:task.id,feed:raw}));
  assert.throws(()=>queue.complete('extension-a',{id:task.id,feed:{...raw,id:'other123'}}));
  assert.equal(queue.complete('extension-a',{id:task.id,feed:raw}).jobId,'download-1');
  assert.equal(enqueued,1);assert.throws(()=>queue.complete('extension-a',{id:task.id,feed:raw}));
});
test('extension opens only requested notes, keeps background extraction available and closes only its own completed tab',async()=>{
  let listener;const session={},local={token:'test-only'},actions=[];
  const area=values=>({get:async key=>({[key]:values[key]}),set:async data=>Object.assign(values,data),remove:async key=>{delete values[key];}});
  const routes=[];
  const chrome={runtime:{id:'a'.repeat(32),getURL:path=>'chrome-extension://'+'a'.repeat(32)+'/'+path,onMessage:{addListener:fn=>{listener=fn;}}},storage:{local:area(local),session:area(session)},tabs:{create:async options=>{actions.push(['create',options]);return {id:42};},update:async(tab,options)=>actions.push(['update',tab,options]),remove:async tab=>actions.push(['remove',tab])}};
  const fetch=async (address,options)=>{const route=new URL(address).pathname;routes.push(route);return {ok:true,json:async()=>route==='/extension/link-next'?{task:{id:'link-1',noteId:id,url}}:{ok:true}};};
  vm.runInNewContext(fs.readFileSync(new URL('../extension/xiaohongshu/background.js',import.meta.url),'utf8'),{chrome,fetch,URL,AbortSignal,Date});
  const sender={id:chrome.runtime.id,tab:{id:1},url:'http://127.0.0.1:19865/dashboard'};
  const send=(message,s)=>new Promise(resolve=>{const accepted=listener(message,s,resolve);if(!accepted)resolve(null);});
  assert.equal(await send({type:'CHECK_LINKS'},{...sender,url:'https://evil.example/'}),null);
  assert.equal((await send({type:'CHECK_LINKS'},sender)).ok,true);assert.equal(actions[1][2].url,url);assert.equal(session['link:42'].noteId,id);
  const noteSender={...sender,tab:{id:42},url};
  assert.equal((await send({type:'LINK_CONTEXT'},noteSender)).data.requested,true);
  assert.equal((await send({type:'CAPTURE',feed:raw},noteSender)).ok,true);
  assert.ok(routes.includes('/extension/link-result'));assert.deepEqual(actions.at(-1),['remove',42]);assert.equal(session['link:42'],undefined);
  const articleUrl='https://mp.weixin.qq.com/s?__biz=MzA1&mid=42&idx=1&sn=abc123';
  const articleSender={...sender,tab:{id:43},url:articleUrl};
  const articleFeed={...raw,platform:'wechat_article',articleUrl,videoId:'wxv_4826684625689346048',variants:{10002:'https://mpvideo.qpic.cn/a.f10002.mp4'},specs:[{fileFormat:'10002',width:1920,height:1080,label:'超清'}]};
  assert.equal((await send({type:'ARTICLE_CAPTURE',feed:articleFeed},articleSender)).ok,true);
  assert.ok(routes.includes('/extension/article-capture'));
});
