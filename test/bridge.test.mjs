import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source=fs.readFileSync(new URL('../public/bridge.js',import.meta.url),'utf8');
test('page bridge preserves uint64 metadata and only forwards normalized media fields',async()=>{
  const timers=[],requests=[];
  const send=async(url,options)=>{
    const body=JSON.parse(options.body);requests.push({url,body});
    return {ok:true,json:async()=>({accepted:(body.feeds||[]).map(f=>f.id)}),headers:{get:()=>null}};
  };
  class XHR {open(){} addEventListener(){}}
  const window={fetch:send,addEventListener(){}};
  const document={body:null,readyState:'loading',querySelectorAll:()=>[],addEventListener(){}};
  const context=vm.createContext({window,document,XMLHttpRequest:XHR,Node:class{},URL,location:{pathname:'/web/pages/feed',href:'https://channels.weixin.qq.com/web/pages/feed'},
    setInterval:(callback,ms)=>timers.push({callback,ms}),setTimeout,innerHeight:800,console});
  vm.runInContext(source.replace('__LOCAL_CHANNELS_CONFIG__',JSON.stringify({base:'https://channels.weixin.qq.com/local/',token:'fixture',manager:'http://127.0.0.1/'})),context);
  const raw='{"id":"fixture","likeCount":0,"forwardCount":12,"commentCount":34,"objectDesc":{"mediaType":4,"description":"标题","media":[{"url":"https://finder.video.qq.com/test","decodeKey":18446744073709551615}]},"contact":{"nickname":"作者"},"unrelatedPrivateField":"never forward"}';
  const result=vm.runInContext(`JSON.parse(${JSON.stringify(raw)})`,context);
  assert.equal(result.objectDesc.media[0].decodeKey,'18446744073709551615');
  await timers.find(t=>t.ms===5000).callback();
  const capture=requests.find(r=>r.url.endsWith('capture'));
  assert.equal(capture.body.feeds[0].key,'18446744073709551615');
  assert.equal(capture.body.feeds[0].title,'标题');
  assert.deepEqual(capture.body.feeds[0].stats,{likes:0,shares:12,comments:34});
  assert.equal(JSON.stringify(capture).includes('never forward'),false);
  assert.equal(requests.find(r=>r.url.endsWith('heartbeat')).body.recognized,false);
});
test('bridge is a no-op inside a web worker',()=>{
  assert.doesNotThrow(()=>vm.runInNewContext(source.replace('__LOCAL_CHANNELS_CONFIG__','{}'),{}));
});
test('Channels bridge stays out of Official Account article pages',()=>{
  let touched=false;
  const target={fetch(){touched=true;}};
  const context=vm.createContext({window:target,document:{},location:{hostname:'mp.weixin.qq.com'},XMLHttpRequest:class{}});
  vm.runInContext(source.replace('__LOCAL_CHANNELS_CONFIG__',JSON.stringify({base:'https://channels.weixin.qq.com/local/',token:'fixture',manager:'http://127.0.0.1/'})),context);
  assert.equal(target.__LOCAL_CHANNELS_SAVER__,undefined);assert.equal(touched,false);
});
test('blob playback is matched to visible description, never to the last preloaded clip',async()=>{
  const timers=[],requests=[];
  const bounds=()=>({width:320,height:400,left:0,right:320,top:0,bottom:400});
  const video={paused:false,currentSrc:'blob:https://channels.weixin.qq.com/fixture',getBoundingClientRect:bounds,parentElement:null};
  const text={innerText:'这一条才是正在播放的视频',getBoundingClientRect:bounds,closest:()=>null};
  const send=async(url,options)=>{const body=JSON.parse(options.body);requests.push({url,body});return {ok:true,json:async()=>({accepted:(body.feeds||[]).map(f=>f.id)}),headers:{get:()=>null}};};
  class XHR{open(){}addEventListener(){}}
  const document={body:null,readyState:'loading',querySelectorAll:selector=>selector==='video'?[video]:selector.startsWith('.feed-desc')?[text]:[],addEventListener(){}};
  const context=vm.createContext({window:{fetch:send,addEventListener(){}},document,XMLHttpRequest:XHR,Node:class{},URL,location:{pathname:'/web/pages/home',href:'https://channels.weixin.qq.com/web/pages/home'},
    setInterval:(callback,ms)=>timers.push({callback,ms}),setTimeout,innerHeight:800,innerWidth:1000,console});
  vm.runInContext(source.replace('__LOCAL_CHANNELS_CONFIG__',JSON.stringify({base:'https://channels.weixin.qq.com/local/',token:'fixture',manager:'http://127.0.0.1/'})),context);
  const fixtures=[{id:'playing',title:'这一条才是正在播放的视频'},{id:'preloaded',title:'这是预加载的下一条视频'}].map(f=>({id:f.id,objectDesc:{mediaType:4,description:f.title,media:[{url:'https://finder.video.qq.com/'+f.id,decodeKey:'1'}]}}));
  vm.runInContext(`JSON.parse(${JSON.stringify(JSON.stringify(fixtures))})`,context);
  timers.find(t=>t.ms===1500).callback();
  await timers.find(t=>t.ms===5000).callback();
  const heartbeat=requests.find(r=>r.url.endsWith('heartbeat')).body;
  assert.equal(heartbeat.recognized,true);assert.equal(heartbeat.diagnostics.currentId,'playing');
});
test('current slide context wins over a stale Vue preload feed',async()=>{
  const timers=[],requests=[];
  const bounds=()=>({width:720,height:640,left:0,right:720,top:0,bottom:640});
  const video={paused:false,ended:false,currentTime:4,readyState:4,currentSrc:'blob:https://channels.weixin.qq.com/current',getBoundingClientRect:bounds,parentElement:null};
  const slide={className:'slides-item h-full w-full',innerText:'Palantir Ontology 官方 本体设计最佳实践 Ontology design: Best practices',textContent:'Palantir Ontology 官方 本体设计最佳实践 Ontology design: Best practices',getBoundingClientRect:bounds,parentElement:null,attributes:[],dataset:{}};
  video.parentElement=slide;
  const send=async(url,options)=>{const body=JSON.parse(options.body);requests.push({url,body});return {ok:true,json:async()=>({accepted:(body.feeds||[]).map(f=>f.id)}),headers:{get:()=>null}};};
  class XHR{open(){}addEventListener(){}}
  const document={body:null,readyState:'loading',visibilityState:'visible',querySelectorAll:selector=>selector==='video'?[video]:[],addEventListener(){}};
  const context=vm.createContext({window:{fetch:send,addEventListener(){}},document,video,slide,XMLHttpRequest:XHR,Node:class{},URL,location:{pathname:'/web/pages/home',href:'https://channels.weixin.qq.com/web/pages/home'},getComputedStyle:()=>({display:'block',visibility:'visible',opacity:'1',zIndex:'0'}),setInterval:(callback,ms)=>timers.push({callback,ms}),setTimeout,innerHeight:800,innerWidth:1000,console});
  vm.runInContext(source.replace('__LOCAL_CHANNELS_CONFIG__',JSON.stringify({base:'https://channels.weixin.qq.com/local/',token:'fixture',manager:'http://127.0.0.1/'})),context);
  const fixtures=[{id:'playing',title:'Palantir Ontology 官方 本体设计最佳实践 Ontology design: Best practices'},{id:'preloaded',title:'多数人以为 FDE 就只是把工程师派到客户现场'}].map(f=>({id:f.id,objectDesc:{mediaType:4,description:f.title,media:[{url:'https://finder.video.qq.com/'+f.id,decodeKey:'1'}]}}));
  vm.runInContext(`JSON.parse(${JSON.stringify(JSON.stringify(fixtures))})`,context);
  vm.runInContext(`slide.__vueParentComponent={props:{feed:${JSON.stringify(fixtures[1])}}};`,context);
  timers.find(t=>t.ms===1500).callback();
  await timers.find(t=>t.ms===5000).callback();
  const heartbeat=requests.find(r=>r.url.endsWith('heartbeat')).body;
  assert.equal(heartbeat.diagnostics.currentId,'playing');
  assert.ok(heartbeat.diagnostics.currentTitle.includes('Palantir Ontology'));
});
test('viewed list excludes preload-only, paused, hidden and offscreen videos',async()=>{
  const timers=[],requests=[];
  let position={width:320,height:400,left:0,right:320,top:0,bottom:400};
  const video={paused:true,ended:false,currentTime:2,readyState:4,currentSrc:'https://finder.video.qq.com/watched?encfilekey=watched',getBoundingClientRect:()=>position,parentElement:null};
  const send=async(url,options)=>{const body=JSON.parse(options.body);requests.push({url,body});return {ok:true,json:async()=>({accepted:(body.feeds||[]).map(f=>f.id)}),headers:{get:()=>null}};};
  class XHR{open(){}addEventListener(){}}
  const document={body:null,readyState:'loading',visibilityState:'visible',querySelectorAll:selector=>selector==='video'?[video]:[],addEventListener(){}};
  const context=vm.createContext({window:{fetch:send,addEventListener(){}},document,XMLHttpRequest:XHR,Node:class{},URL,location:{pathname:'/web/pages/home',href:'https://channels.weixin.qq.com/web/pages/home'},
    getComputedStyle:()=>({display:'block',visibility:'visible',opacity:'1'}),
    setInterval:(callback,ms)=>timers.push({callback,ms}),setTimeout,innerHeight:800,innerWidth:1000,console});
  vm.runInContext(source.replace('__LOCAL_CHANNELS_CONFIG__',JSON.stringify({base:'https://channels.weixin.qq.com/local/',token:'fixture',manager:'http://127.0.0.1/'})),context);
  const fixtures=['watched','preloaded'].map(id=>({id,objectDesc:{mediaType:4,description:id,media:[{url:'https://finder.video.qq.com/'+id+'?encfilekey='+id,decodeKey:'1'}]}}));
  vm.runInContext(`JSON.parse(${JSON.stringify(JSON.stringify(fixtures))})`,context);
  const tick=timers.find(t=>t.ms===1500).callback;
  const snapshot=async()=>{tick();await timers.find(t=>t.ms===5000).callback();return requests.filter(r=>r.url.endsWith('heartbeat')).at(-1).body.diagnostics.viewedIds;};
  assert.deepEqual(Array.from(await snapshot()),[],'paused preload has not been watched');
  video.paused=false;document.visibilityState='hidden';
  assert.deepEqual(Array.from(await snapshot()),[],'background playback is not a view');
  document.visibilityState='visible';position={...position,left:1500,right:1820};
  assert.deepEqual(Array.from(await snapshot()),[],'offscreen playback is not a view');
  position={...position,left:0,right:320};video.currentTime=0;
  assert.deepEqual(Array.from(await snapshot()),[],'a loaded first frame is not a view');
  video.currentTime=2;
  assert.deepEqual(Array.from(await snapshot()),['watched']);
  video.paused=true;
  assert.deepEqual(Array.from(await snapshot()),['watched'],'pausing does not remove an actual view');
});
