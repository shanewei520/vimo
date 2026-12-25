/* Runs only inside the three explicitly intercepted video-page hosts. */
(() => {
  'use strict';
  if(typeof window==='undefined' || typeof document==='undefined')return;
  // Official Account pages load a Channels asset from res.wx.qq.com. That
  // script runs in the article's own origin, so the Channels bridge must stop
  // here or two injected scripts would compete on the same page.
  if(String(location.hostname||'').toLowerCase()==='mp.weixin.qq.com')return;
  const config=__LOCAL_CHANNELS_CONFIG__;
  const previous=window.__LOCAL_CHANNELS_SAVER__;
  if(previous?.revision && previous.revision===config.revision)return;
  previous?.dispose?.();
  const sendFetch=window.fetch.bind(window), originalParse=JSON.parse;
  const feeds=previous?.feeds||new Map(), viewed=previous?.viewed||new Map(), sent=new Map(), timers=[];
  const downloadJobs=previous?.downloadJobs||new Map(), creating=new Set();
  let activeIds=new Set(), focusedId=null, shadow, button, quality, message, popover, host, busy=false, lastVideo='', reloading=false;
  let lastStatus='',diagnostics={},toastHost=null,toastTimer=null,pollingJobs=false,lastJobsFetch=0;
  let observer=null,updateScheduled=false,disposed=false;
  const originals={fetch:window.fetch,parse:JSON.parse,xhr:XMLHttpRequest.prototype.open};
  window.__LOCAL_CHANNELS_SAVER__={version:3,revision:config.revision,feeds,viewed,downloadJobs,dispose(){
    disposed=true;observer?.disconnect();
    for(const timer of timers)clearInterval(timer);
    clearTimeout(toastTimer);toastHost?.remove();
    window.fetch=originals.fetch;JSON.parse=originals.parse;XMLHttpRequest.prototype.open=originals.xhr;
    window.removeEventListener('message',onMessage);document.removeEventListener('DOMContentLoaded',tick);
    host?.remove();
  }};
  function scalar(value) {
    if(typeof value==='bigint') return String(value);
    if(value && typeof value==='object' && typeof value.toString==='function') return value.toString();
    return value;
  }
  function remember(feed) {
    try {
      const desc=feed?.objectDesc, media=desc?.media?.[0];
      if(!media || Number(desc.mediaType)!==4 || !media.url) return;
      const key=scalar(media.decodeKey??'');
      if(typeof key==='number' && !Number.isSafeInteger(key)) return;
      const item={id:String(scalar(feed.id)||media.url),title:desc.description||'视频号视频',author:feed.contact?.nickname||'',
        url:String(media.url)+String(media.urlToken||''),key:String(key),encLimit:131072,
        stats:{likes:scalar(feed.likeCount??feed.like_count??null),shares:scalar(feed.forwardCount??feed.shareCount??feed.forward_count??null),comments:scalar(feed.commentCount??feed.comment_count??null)},
        specs:(media.spec||[]).map(s=>({fileFormat:s.fileFormat,width:s.width,height:s.height,label:s.width&&s.height?`${s.width} × ${s.height}`:s.fileFormat}))};
      feeds.delete(item.id);feeds.set(item.id,item);
      if(feeds.size>100){const oldest=feeds.keys().next().value;feeds.delete(oldest);sent.delete(oldest);}
      return item;
    }catch{return;}
  }
  function inspect(root, budget=500, allowActive=false) {
    const seen=new WeakSet(), queue=[{value:root,depth:0,active:false}];
    while(queue.length && budget-->0) {
      const {value,depth,active}=queue.shift();
      if(!value || typeof value!=='object' || seen.has(value) || value instanceof Node || depth>7) continue;
      seen.add(value);
      const item=remember(value);
      if(item && active && allowActive) activeIds.add(item.id);
      try {
        if(allowActive && Array.isArray(value.feeds) && Number.isInteger(value.currentFeedIndex)) {
          const current=remember(value.feeds[value.currentFeedIndex]);
          if(current) activeIds.add(current.id);
        }
        for(const key of Object.keys(value).slice(0,90)) {
          if(['window','document','parent','appContext','ctx','provides','$parent','$root'].includes(key)) continue;
          let child;try{child=value[key];}catch{continue;}
          if(child && typeof child==='object') queue.push({value:child,depth:depth+1,
            active:allowActive && ((active && !Array.isArray(child) && !['feeds','feedList','list'].includes(key)) || /^(flowCurrentFeed|currentFeed|currentVideo|playingFeed)$/.test(key))});
        }
      }catch{}
    }
  }
  JSON.parse=function(text,reviver) {
    // Video IDs and decodeKey are uint64: preserve their digits on every visit.
    const relevant=typeof text==='string' && text.length<8*1024*1024 && /"(?:objectDesc|decodeKey)"/.test(text);
    const parsed=originalParse(relevant?text.replace(/("(?:decodeKey|id|objectId)"\s*:\s*)(\d{16,})(?=\s*[,}])/g,'$1"$2"'):text,reviver);
    if(relevant) {try{inspect(parsed);}catch{}}
    return parsed;
  };
  window.fetch=async function(...args) {
    const response=await sendFetch(...args);
    if(!String(response.url).includes(config.base) && /json/.test(response.headers.get('content-type')||'')) {
      const size=Number(response.headers.get('content-length')||0);
      if(size<8*1024*1024) response.clone().text().then(t=>{if(t.length<8*1024*1024)try{JSON.parse(t);}catch{}}).catch(()=>{});
    }
    return response;
  };
  const open=XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open=function(...args) {
    this.addEventListener('load',()=>{
      try {
        if(this.responseType==='json') inspect(this.response);
        else if((!this.responseType||this.responseType==='text') && this.responseText.length<8*1024*1024 && /"objectDesc"/.test(this.responseText)) JSON.parse(this.responseText);
      }catch{}
    },{once:true});
    return open.apply(this,args);
  };
  function onMessage(event){try{if(typeof event.data==='string' && event.data.length<2*1024*1024 && event.data.includes('objectDesc')) JSON.parse(event.data);else if(event.data && typeof event.data==='object')inspect(event.data,100);}catch{}}
  window.addEventListener('message',onMessage);
  function visible(element) {
    if(!element)return false;
    const r=element.getBoundingClientRect();
    return r.width>0&&r.height>0&&r.bottom>0&&r.top<innerHeight&&r.right>0&&r.left<innerWidth;
  }
  function videoElement() {
    const candidates=[...document.querySelectorAll('video')].filter(v=>{
      const r=v.getBoundingClientRect();return r.width>40 && r.height>40 && r.bottom>0 && r.top<innerHeight && r.right>0 && r.left<innerWidth;
    });
    const score=v=>{
      const r=v.getBoundingClientRect();
      const intersection=Math.max(0,Math.min(r.right,innerWidth)-Math.max(r.left,0))*Math.max(0,Math.min(r.bottom,innerHeight)-Math.max(r.top,0));
      const area=Math.max(1,r.width*r.height), visibleArea=Math.min(area,innerWidth*innerHeight);
      const ratio=intersection/visibleArea;
      const playing=!v.paused&&!v.ended&&v.readyState>=2;
      const time=Number(v.currentTime)>0.25?1:0;
      let z=0;try{z=Number.parseInt(getComputedStyle(v).zIndex,10)||0;}catch{}
      return Number(playing)*1000000+ratio*100000+time*10000+z*100+area;
    };
    return candidates.sort((a,b)=>score(b)-score(a))[0];
  }
  function matchURL(a,b) {
    try {
      const x=new URL(a), y=new URL(b);
      if(!/^https:/.test(x.protocol)) return false;
      const key=x.searchParams.get('encfilekey');
      return key?key===y.searchParams.get('encfilekey'):x.origin+x.pathname===y.origin+y.pathname && x.search===y.search;
    }catch{return false;}
  }
  function videoContext(video) {
    if(!video)return {roots:[],texts:[],attributes:[]};
    const roots=[],texts=[],attributes=[];
    let node=video;
    for(let depth=0;node&&depth<10;depth++,node=node.parentElement) {
      const cls=String(node.className||'');
      if(depth===0||/(^|[-_ ])(?:slides-item|swiper-slide|feed-item|feed-video)(?:[-_ ]|$)/i.test(cls)||node.dataset?.objectId||node.dataset?.feedId||node.dataset?.key) roots.push(node);
      try {
        const text=String(node.innerText||node.textContent||'').trim();
        if(text&&text.length<8000)texts.push(text);
        for(const attr of [...(node.attributes||[])])if(attr.value&&attr.value.length<400)attributes.push(attr.value);
      }catch{}
    }
    return {roots,texts,attributes};
  }
  function matchVideoContext(video) {
    const context=videoContext(video), normalized=s=>String(s||'').normalize('NFKC').replace(/\s+/g,'').toLowerCase();
    const text=normalized(context.texts.join('\n')), attrs=normalized(context.attributes.join('\n'));
    if(!text&&!attrs)return null;
    const scored=[];
    for(const feed of feeds.values()) {
      const title=normalized(feed.title), author=normalized(feed.author);
      if(!title)continue;
      let score=0;
      if(attrs.includes(normalized(feed.id)))score+=1000;
      if(text.includes(title))score+=900;
      for(const part of [title.slice(0,72),title.slice(0,36),title.slice(0,18)])if(part.length>=6&&text.includes(part))score=Math.max(score,700+part.length);
      const words=[...title.matchAll(/[a-z0-9]{3,}|[\u4e00-\u9fff]{2,}/gi)].map(x=>x[0]);
      const unique=[...new Set(words)].filter(x=>x.length>=2);
      let hits=0;for(const word of unique)if(text.includes(word))hits++;
      if(unique.length)score+=Math.min(260,Math.round(hits/unique.length*260));
      if(author&&text.includes(author))score+=40;
      if(score)scored.push({feed,score,hits,words:unique.length});
    }
    scored.sort((a,b)=>b.score-a.score);
    return scored.length&&(scored.length===1||scored[0].score>scored[1].score+25)?scored[0].feed:null;
  }
  function current() {
    const video=videoElement();
    if(!video) return null;
    const source=video.currentSrc||video.src;
    const matched=[...feeds.values()].filter(f=>matchURL(source,f.url));
    if(matched.length===1) return matched[0];
    const byContext=matchVideoContext(video);
    if(byContext)return byContext;
    const byText=matchVisibleDescription();
    if(byText)return byText;
    if(focusedId && feeds.has(focusedId))return feeds.get(focusedId);
    if(activeIds.size===1) return feeds.get([...activeIds][0])||null;
    const pageId=new URL(location.href).searchParams.get('objectId');
    if(pageId && feeds.has(pageId)) return feeds.get(pageId);
    // Never guess from the last preloaded clip: a lone item is the only fallback.
    if(feeds.size===1) return [...feeds.values()][0];
    return null;
  }
  function recordViewed(video,feed) {
    if(!video||!feed||document.visibilityState==='hidden'||video.paused||video.ended||
      !(video.currentTime>=0.25)||!(video.readyState>=2))return;
    const rect=video.getBoundingClientRect();
    const intersection=Math.max(0,Math.min(rect.right,innerWidth)-Math.max(rect.left,0))*
      Math.max(0,Math.min(rect.bottom,innerHeight)-Math.max(rect.top,0));
    const visibleArea=Math.min(rect.width*rect.height,innerWidth*innerHeight);
    if(!visibleArea||intersection/visibleArea<0.5)return;
    const style=getComputedStyle(video);
    if(style.display==='none'||style.visibility==='hidden'||Number(style.opacity)===0)return;
    viewed.set(feed.id,true);
    while(viewed.size>100)viewed.delete(viewed.keys().next().value);
  }
  function matchVisibleDescription() {
    const normalized=s=>String(s||'').normalize('NFKC').replace(/\s+/g,'');
    const texts=[];
    for(const element of document.querySelectorAll('.feed-desc, .feed-description, .description, .desc, [class*="feed-desc"], [class*="feedDesc"], [class*="desc-text"], [class*="nickname"], [class*="nick-name"]')) {
      if(!visible(element)||element.closest('#__local_channels_control'))continue;
      const text=normalized(element.innerText);if(text && text.length<3000)texts.push(text);
    }
    if(!texts.length){
      let count=0;
      for(const element of document.querySelectorAll('span,p,div')) {
        if(count++>5000)break;
        if(element.childElementCount||!visible(element)||element.closest('#__local_channels_control'))continue;
        const text=normalized(element.textContent);if(text.length>=6&&text.length<500)texts.push(text);
      }
    }
    const scored=[];
    for(const feed of feeds.values()) {
      const title=normalized(feed.title),author=normalized(feed.author);
      if(title.length<6)continue;
      const titleMatch=texts.some(text=>text.includes(title)||text.includes(title.slice(0,Math.min(title.length,36))));
      if(titleMatch)scored.push({feed,score:10+(author&&texts.some(text=>text.includes(author))?1:0)});
    }
    scored.sort((a,b)=>b.score-a.score);
    return scored.length && (scored.length===1||scored[0].score>scored[1].score)?scored[0].feed:null;
  }
  function scanVue() {
    activeIds=new Set();focusedId=null;
    const nodes=new Set([...document.querySelectorAll('#app, #app > *, video, .slides-item, .feed-interact')]);
    const video=videoElement();
    if(video){let parent=video;for(let i=0;parent && i<12;i++,parent=parent.parentElement){
      nodes.add(parent);
      if(!focusedId){
        let component=parent.__vueParentComponent;
        for(let j=0;component && j<4 && !focusedId;j++,component=component.parent){
          try {
            const ids=new Set();
            for(const key of ['feed','feedItem','item','video','data','object','feedInfo','profile']) {
              const value=component.props?.[key];
              const feed=remember(value)||remember(value?.value);
              if(feed)ids.add(feed.id);
            }
            if(ids.size===1)focusedId=[...ids][0];
          }catch{}
        }
      }
    }}
    for(const node of nodes) {
      let component=node.__vueParentComponent;
      for(let i=0;component && i<7;i++,component=component.parent) {
        inspect(component.setupState,180,true);inspect(component.data,100,true);inspect(component.props,100,true);
      }
      if(node.__vue__) {inspect(node.__vue__.$data,200,true);inspect(node.__vue__.$store?.state,300,true);}
      const app=node.__vue_app__;
      if(app) {
        inspect(app.config?.globalProperties?.$pinia?.state?.value,600,true);
        inspect(app._instance?.setupState,300,true);
      }
    }
  }
  async function request(route,data) {
    const response=await sendFetch(config.base+route,{method:'POST',credentials:'omit',cache:'no-store',
      headers:{'Content-Type':'application/json','X-Local-Token':config.token},body:JSON.stringify(data)});
    const result=await response.json();if(!response.ok)throw new Error(result.error||'本地服务连接失败');return result;
  }
  async function sync() {
    const changed=[];
    for(const item of feeds.values()) {
      const fingerprint=JSON.stringify(item);
      if(sent.get(item.id)!==fingerprint) changed.push(item);
    }
    if(changed.length) {
      const result=await request('capture',{feeds:changed,page:location.pathname});
      for(const item of changed) if(result.accepted?.includes(item.id)) sent.set(item.id,JSON.stringify(item));
    }
    const heartbeat=await request('heartbeat',{page:location.pathname,recognized:!!current(),count:feeds.size,diagnostics});
    if(heartbeat.revision && config.revision && heartbeat.revision!==config.revision && !reloading && !busy) {
      reloading=true;
      const script=document.createElement('script');script.src=config.base+'bridge.js?v='+heartbeat.revision;
      script.onload=()=>script.remove();script.onerror=()=>{reloading=false;script.remove();};document.head.append(script);
    }
  }
  function nativeBar() {
    const selectors=['.feed-interact','.feed-interact-wrapper','.interact-wrapper','.full-opr-wrp'];
    const slide=videoElement()?.closest('.slides-item, .swiper-slide, [class*="feed-item"]');
    for(const selector of selectors){
      const scoped=slide?[...slide.querySelectorAll(selector)].filter(visible):[];
      const groups=slide?scoped:[...document.querySelectorAll(selector)].filter(visible);
      for(const group of groups){
        const item=[...group.querySelectorAll('.op-item, .click-box, [class*="opr-item"]')].find(el=>el!==host&&!el.closest('#__local_channels_control')&&visible(el)&&el.querySelector('svg, img, [class*="icon"]'));
        if(item)return {group,item};
      }
    }
    const item=[...(slide||document).querySelectorAll('.op-item')].find(el=>visible(el)&&el!==host&&!el.closest('#__local_channels_control'));
    return item?{group:item.parentElement,item}:null;
  }
  function readVisibleStats(feed){
    if(!feed||!document.body)return;
    try{
      const group=nativeBar()?.group;if(!group)return;
      for(const item of group.querySelectorAll('.op-item, .click-box, [class*="opr-item"]')){
        if(item===host||item.closest?.('#__local_channels_control'))continue;
        const icon=item.querySelector('[aria-label]'),label=String(icon?.getAttribute?.('aria-label')||item.getAttribute?.('aria-label')||'');
        const field=/评论/.test(label)?'comments':/分享|转发/.test(label)?'shares':/点赞|喜欢|^赞$/.test(label)?'likes':null;
        const value=String(item.innerText||'').match(/\d[\d,]*(?:\.\d+)?(?:万|亿|千|[wWkK])?\+?/)?.[0];
        if(field&&value){feed.stats??={};feed.stats[field]=value;}
      }
    }catch{}
  }
  function status(text) {
    lastStatus=text;
    if(message&&message.textContent!==text)message.textContent=text;
    if(button&&button.title!==text)button.title=text;
  }
  function captionText(text){const caption=button?.querySelector('.caption');if(caption&&caption.textContent!==text)caption.textContent=text;}
  function toast(text) {
    if(!document.body)return;
    clearTimeout(toastTimer);
    if(!toastHost?.isConnected){
      toastHost=document.createElement('div');toastHost.id='__local_channels_toast';
      toastHost.style.cssText='position:fixed;left:50%;bottom:96px;transform:translateX(-50%);z-index:2147483647;pointer-events:none;max-width:calc(100vw - 48px);';
      const root=toastHost.attachShadow({mode:'open'});
      root.innerHTML='<style>:host{pointer-events:none}span{display:block;box-sizing:border-box;padding:10px 16px;border-radius:8px;background:rgba(38,38,38,.94);color:#fff;box-shadow:0 2px 12px #0002;font:13px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;text-align:center;white-space:normal;overflow-wrap:anywhere}</style><span role="status" aria-live="polite" aria-atomic="true"></span>';
      document.body.append(toastHost);
    }
    toastHost.shadowRoot.querySelector('span').textContent=text;
    toastTimer=setTimeout(()=>{toastHost?.remove();toastHost=null;toastTimer=null;},2000);
  }
  const jobKey=(feedId,chosen='')=>String(feedId)+'::'+chosen;
  function displayJob(feed) {
    const exact=downloadJobs.get(jobKey(feed.id,quality?.value||''));
    if(exact && (exact.status!=='done'||exact.exists!==false))return exact;
    const related=[...downloadJobs.values()].filter(job=>job.feedId===feed.id);
    return related.find(job=>['queued','downloading'].includes(job.status))||related.find(job=>job.status==='done'&&job.exists!==false)||null;
  }
  async function pollJobs() {
    if(pollingJobs)return;
    const pending=[...downloadJobs.values()].some(job=>['queued','downloading'].includes(job.status));
    if(!pending&&Date.now()-lastJobsFetch<5000)return;
    pollingJobs=true;
    try{
      const result=await request('jobs',{});
      for(const job of result.jobs||[])downloadJobs.set(jobKey(job.feedId,job.quality),job);
      lastJobsFetch=Date.now();refresh();
    }catch{}finally{pollingJobs=false;}
  }
  function showMenu() {
    if(!popover||!button)return;
    const rect=button.getBoundingClientRect();
    popover.style.top=Math.max(12,rect.top-180)+'px';
    popover.style.left=Math.max(12,Math.min(innerWidth-260,rect.right-248))+'px';
    if(popover.showPopover)popover.showPopover();else popover.hidden=false;
    status(lastStatus||current()?.title||'等待识别当前视频');quality.focus();
  }
  function hideMenu(){if(popover?.hidePopover){try{popover.hidePopover();}catch{}}else if(popover)popover.hidden=true;}
  function setIcon(done=false) {
    if(!button)return;
    const svg=button.querySelector('svg'),state=done?'done':'download';
    if(svg.getAttribute('data-state')===state)return;
    svg.setAttribute('data-state',state);
    svg.innerHTML=done?'<path d="m6 14 5 5L22 7"/>':'<path d="M14 3v14m-6-6 6 6 6-6M4 18v6h20v-6"/>';
  }
  async function download(event) {
    event?.preventDefault();event?.stopPropagation();
    if(event?.shiftKey){showMenu();return;}
    scanVue();const feed=current();
    if(!feed){status('尚未匹配当前视频，可在本地管理页选择已识别视频。');toast('还未识别当前视频，请稍后重试');return;}
    const chosen=quality.value;
    const key=jobKey(feed.id,chosen),existing=downloadJobs.get(key);
    if(creating.has(key)){toast('正在加入下载，请稍候');return;}
    if(existing&&['queued','downloading'].includes(existing.status)){hideMenu();toast('正在后台下载，可继续浏览');return;}
    hideMenu();creating.add(key);busy=true;refresh();
    try {
      await request('capture',{feeds:[feed],page:location.pathname});
      const job=await request('download',{id:feed.id,quality:chosen});
      downloadJobs.set(key,job);
      toast(job.status==='done'?'这个视频已下载，文件在保存文件夹中':'已开始下载，滑走也会继续');
      lastJobsFetch=0;pollJobs();
    }catch(e){status(e.message);toast('下载未能开始，请重试');}finally{creating.delete(key);busy=creating.size>0;refresh();}
  }
  function mount() {
    if(!document.body)return;
    const target=nativeBar();
    if(!target){if(host&&!host.isConnected){host=null;button=null;}return;}
    if(host?.isConnected){if(host.parentElement!==target.group)target.group.append(host);return;}
    document.getElementById('__local_channels_control')?.remove();
    host=document.createElement('span');host.id='__local_channels_control';
    host.className=target.item.className;
    for(const attribute of target.item.attributes)if(attribute.name.startsWith('data-v-'))host.setAttribute(attribute.name,attribute.value);
    const style=getComputedStyle(target.item), icon=target.item.querySelector('svg,img,[class*="icon"]');
    const rect=target.item.getBoundingClientRect(), iconRect=icon?.getBoundingClientRect();
    const color=style.color===getComputedStyle(target.group).color?'inherit':style.color;
    host.style.cssText=`display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;background:transparent;border:0;box-shadow:none;color:${color};width:${Math.max(40,rect.width)}px;min-height:${Math.max(40,rect.height)}px;`;
    const iconSize=Math.min(32,Math.max(20,iconRect?.width||24));
    const hasLabel=!!target.item.innerText?.trim();
    shadow=host.attachShadow({mode:'open'});
    shadow.innerHTML=`<style>
      :host{font-family:inherit;color:inherit;line-height:1}
      .download{appearance:none;background:transparent;border:0;padding:4px;margin:0;color:inherit;cursor:pointer;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;min-height:40px;min-width:40px;width:100%;font:inherit;box-shadow:none}
      .download{opacity:1}.download:disabled{color:inherit;opacity:1}.download:focus-visible{outline:2px solid currentColor;outline-offset:2px;border-radius:4px}
      svg{width:${iconSize}px;height:${iconSize}px;fill:none;stroke:currentColor;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round;pointer-events:none}
      .caption{font-family:inherit;font-size:12px;line-height:16px;${hasLabel?'':'display:none;'}}
      .menu{position:fixed;inset:auto;margin:0;width:248px;box-sizing:border-box;border:1px solid #ffffff1f;border-radius:8px;background:#282828;color:#eee;padding:12px;box-shadow:0 4px 20px #0004;font:13px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;z-index:2147483647}
      .menu:not(:popover-open){display:none}.menu[hidden]{display:none}.menu.fallback:not([hidden]){display:block}
      .menu p{margin:0 0 12px;overflow-wrap:anywhere;font-size:12px;color:#ccc}.menu label{display:block;margin-bottom:4px;font-size:12px;color:#bbb}
      select{width:100%;min-height:36px;background:#383838;color:#eee;border:0;border-radius:4px;padding:0 8px;font:inherit}.menu button{min-height:36px;padding:0 12px;border:0;border-radius:4px;background:#444;color:#fff;cursor:pointer;font:inherit}.menu button:hover{background:#555}
      .actions{display:flex;align-items:center;justify-content:space-between;margin-top:12px;gap:8px}.menu a{font-size:12px;color:#ccc;text-decoration:none}.menu a:hover{color:white}select:focus-visible,.menu button:focus-visible,a:focus-visible{outline:2px solid #aaa;outline-offset:2px}
    </style><button class="download" aria-label="下载当前视频" aria-disabled="true" title="正在识别当前视频；右键选择画质"><svg viewBox="0 0 28 28" data-state="download" aria-hidden="true"><path d="M14 3v14m-6-6 6 6 6-6M4 18v6h20v-6"/></svg><span class="caption">下载</span></button><div class="menu" popover="auto" role="dialog" aria-label="下载选项"><p role="status" aria-live="polite"></p><label for="quality">清晰度</label><select id="quality"><option value="">当前画质</option></select><div class="actions"><a href="${config.manager}" target="_blank" rel="noreferrer">本地下载列表 ↗</a><button class="start">下载</button></div></div>`;
    target.group.append(host);
    button=shadow.querySelector('.download');quality=shadow.querySelector('select');message=shadow.querySelector('[role=status]');popover=shadow.querySelector('.menu');
    lastVideo='';
    if(!popover.showPopover){popover.hidden=true;popover.classList.add('fallback');}
    button.addEventListener('click',download);
    quality.addEventListener('change',refresh);
    host.addEventListener('contextmenu',event=>{event.preventDefault();event.stopPropagation();showMenu();});
    shadow.querySelector('.start').addEventListener('click',download);
    shadow.addEventListener('keydown',event=>{if(event.key==='Escape'){hideMenu();button.focus();}});
    status(lastStatus);
  }
  function refresh() {
    mount();if(!button)return;
    const feed=current(),disabled=String(!feed),pending=!!feed&&creating.has(jobKey(feed.id,quality.value));
    if(button.getAttribute('aria-disabled')!==disabled)button.setAttribute('aria-disabled',disabled);
    if(button.getAttribute('aria-busy')!==String(pending))button.setAttribute('aria-busy',String(pending));
    if(!feed){setIcon();captionText('下载');status('尚未匹配当前视频。右键打开选项，或在本地下载列表中选择视频。');return;}
    const stamp=feed.id+JSON.stringify(feed.specs);
    if(stamp!==lastVideo){lastVideo=stamp;quality.replaceChildren();
      for(const [value,label] of [['','当前画质'],...feed.specs.map(s=>[s.fileFormat,s.label||s.fileFormat]),['original','平台原画（若提供）']]){
        const option=document.createElement('option');option.value=value;option.textContent=label;quality.append(option);
      }
    }
    const job=displayJob(feed);
    setIcon(job?.status==='done');
    if(job?.status==='done'){captionText('已下载');status(`已保存：${job.filename}`);}
    else if(job&&['queued','downloading'].includes(job.status)){
      const progress=job.total?`${Math.min(100,Math.round(job.bytes/job.total*100))}%`:'下载中';
      captionText(progress);status(`后台下载 ${progress}；可以继续浏览其他视频`);
    }else if(pending){captionText('加入中');status('正在加入下载…');}
    else {captionText('下载');status(job?.error||`下载：${feed.title}（右键选择画质）`);}
  }
  function tick(){try{
    scanVue();refresh();
    const video=videoElement(),feed=current(),parents=[];let parent=video;
    readVisibleStats(feed);
    recordViewed(video,feed);
    for(let i=0;parent&&i<8;i++,parent=parent.parentElement)parents.push(String(parent.className||parent.tagName).slice(0,180));
    const context=videoContext(video), contextText=String(context.texts?.join(' ')||'').replace(/\s+/g,' ').slice(0,500);
    diagnostics={controlMounted:!!host?.isConnected,videoCount:document.querySelectorAll('video').length,visibleVideo:!!video,
      sourceType:String(video?.currentSrc||video?.src||'').split(':')[0],focused:!!focusedId,activeCount:activeIds.size,currentId:feed?.id||null,viewedIds:[...viewed.keys()],
      currentTitle:feed?.title?.slice(0,180)||null,videoContext:contextText,
      videoParents:parents,opItemCount:document.querySelectorAll('.op-item').length,
      barClasses:[...document.querySelectorAll('[class*="interact"], [class*="opr"]')].filter(visible).slice(0,16).map(el=>String(el.className).slice(0,160)),
      control:host?.isConnected?{rect:host.getBoundingClientRect().toJSON(),color:getComputedStyle(host).color,display:getComputedStyle(host).display,opacity:getComputedStyle(host).opacity,
        nativeStyle:(()=>{const item=nativeBar()?.item,icon=item?.querySelector('svg,img,[class*="icon"]');if(!icon)return null;const style=getComputedStyle(icon);return {tag:icon.tagName,viewBox:icon.getAttribute('viewBox'),color:style.color,fill:style.fill,stroke:style.stroke,strokeWidth:style.strokeWidth,opacity:style.opacity,itemOpacity:getComputedStyle(item).opacity};})(),
        iconStyle:(()=>{const icon=button.querySelector('svg'),style=getComputedStyle(icon);return {viewBox:icon.getAttribute('viewBox'),color:style.color,strokeWidth:style.strokeWidth,opacity:style.opacity};})(),
        classes:host.className,buttonColor:getComputedStyle(button).color,siblings:[...host.parentElement.children].map(el=>({className:String(el.className).slice(0,100),x:Math.round(el.getBoundingClientRect().x),width:Math.round(el.getBoundingClientRect().width)}))}:null};
  }catch(error){diagnostics={error:String(error.message).slice(0,160)};}}
  timers.push(setInterval(tick,1500));
  timers.push(setInterval(pollJobs,1000));
  timers.push(setInterval(()=>sync().catch(()=>{if(message&&!busy)status('本地下载器未连接，请先启动下载器。');}),5000));
  // Native action rows are built while a slide loads. Attach in the same DOM
  // update, before paint, instead of waiting for the periodic recovery tick.
  if(typeof MutationObserver==='function'&&document.documentElement){
    observer=new MutationObserver(records=>{
      if(disposed||updateScheduled)return;
      const changed=records.some(record=>[...record.addedNodes,...record.removedNodes].some(node=>node.nodeType===1&&node.id!=='__local_channels_control'&&node.id!=='__local_channels_toast'&&
        (node.matches?.('.slides-item,.feed-interact,.op-item,.full-opr-wrp')||node.querySelector?.('.feed-interact,.op-item,.full-opr-wrp'))));
      if(!changed)return;updateScheduled=true;
      Promise.resolve().then(()=>{updateScheduled=false;if(!disposed)tick();});
    });
    observer.observe(document.documentElement,{childList:true,subtree:true});
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',tick,{once:true});else tick();
})();
