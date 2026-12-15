const ORIGIN='http://127.0.0.1:19865';
let checking=false;
async function checkLinks(){
  if(checking)return;checking=true;
  try{
    const {token}=await chrome.storage.local.get('token');if(!token)return;
    const {task}=await backend('link-next');if(!task)return;
    let tab;
    try{
      const u=new URL(task.url);
      if(u.origin!=='https://www.xiaohongshu.com'||!/^\/(?:explore|discovery\/item|red_video)\/[a-zA-Z0-9_-]{6,100}\/?$/.test(u.pathname))throw new Error('无效的视频网址');
      // A temporary tab uses the existing browser login; no cookies are read.
      tab=await chrome.tabs.create({url:'https://www.xiaohongshu.com/',active:false});
      await chrome.storage.session.set({['link:'+tab.id]:{id:task.id,noteId:task.noteId,createdAt:Date.now()}});
      await chrome.tabs.update(tab.id,{url:task.url});
    }catch{
      if(tab)await chrome.storage.session.remove('link:'+tab.id);
      await backend('link-result',{id:task.id,error:true});
    }
  }finally{checking=false;}
}
async function backend(route,payload={}){
  const {token}=await chrome.storage.local.get('token');
  const response=await fetch(`${ORIGIN}/extension/${route}`,{method:'POST',headers:{'Content-Type':'application/json','X-Extension-Id':chrome.runtime.id,...(token?{'X-Extension-Token':token}:{})},body:JSON.stringify(payload),signal:AbortSignal.timeout(10000)});
  const data=await response.json();if(!response.ok)throw new Error(data.error||'本地后台连接失败');return data;
}
chrome.runtime.onMessage.addListener((message,sender,reply)=>{
  if(sender.id!==chrome.runtime.id)return false;
  const ownPopup=!sender.tab&&sender.url?.startsWith(chrome.runtime.getURL(''));
  const senderUrl=sender.url||'',tabUrl=sender.tab?.url||'';
  const noteTab=!!sender.tab&&(senderUrl.startsWith('https://www.xiaohongshu.com/')||tabUrl.startsWith('https://www.xiaohongshu.com/'));
  const articlePage=/^https:\/\/mp\.weixin\.qq\.com\/(?:s(?:[\/?#]|$)|mp\/appmsg\/show(?:[\/?#]|$))/.test(senderUrl)
    ||/^https:\/\/mp\.weixin\.qq\.com\/(?:s(?:[\/?#]|$)|mp\/appmsg\/show(?:[\/?#]|$))/.test(tabUrl);
  const articlePlayer=/^https:\/\/mp\.weixin\.qq\.com\/mp\/readtemplate\/?(?:[?#]|$)/.test(senderUrl)
    ||/^https:\/\/mp\.weixin\.qq\.com\/mp\/readtemplate\/?(?:[?#]|$)/.test(tabUrl);
  const articleTab=!!sender.tab&&(articlePage||articlePlayer);
  const localTab=sender.tab&&/^http:\/\/(?:127\.0\.0\.1|localhost):19865\/dashboard\/?(?:[?#]|$)/.test(sender.url||'');
  if(!ownPopup&&!noteTab&&!articleTab&&!localTab)return false;
  (async()=>{
    if(message.type==='CHECK_LINKS'&&localTab){await checkLinks();return {ok:true};}
    if(message.type==='LINK_CONTEXT'&&noteTab){const key='link:'+sender.tab.id;return {requested:!!(await chrome.storage.session.get(key))[key]};}
    if((message.type==='PAIR'&&ownPopup)||(message.type==='PAIR_LOCAL'&&localTab)){const result=await backend('pair',{id:chrome.runtime.id,code:message.code});await chrome.storage.local.set({token:result.token});return {paired:true};}
    if(message.type==='STATUS'){
      const {token}=await chrome.storage.local.get('token');
      if(!token)return {paired:false};
      const state=await backend('state');await checkLinks();return {paired:true,...state};
    }
    if(message.type==='CAPTURE'&&noteTab){
      const result=await backend('capture',{feed:message.feed});
      const key='link:'+sender.tab.id,pending=(await chrome.storage.session.get(key))[key];
      if(pending&&String(message.feed?.id).replace(/^xhs:/,'')===pending.noteId){
        await backend('link-result',{id:pending.id,feed:message.feed});
        await chrome.storage.session.remove(key);
        await chrome.tabs.remove(sender.tab.id);
      }
      return result;
    }
    if(message.type==='DOWNLOAD'&&noteTab)return backend('download',{feed:message.feed,quality:message.quality||''});
    if(message.type==='ARTICLE_CAPTURE'&&articleTab)return backend('article-capture',{feed:message.feed});
    if(message.type==='ARTICLE_DOWNLOAD'&&articleTab)return backend('article-download',{feed:message.feed,quality:message.quality||''});
    throw new Error('不支持的操作');
  })().then(data=>reply({ok:true,data})).catch(error=>reply({ok:false,error:error.message==='Failed to fetch'?'请先启动视频下载助手本地后台':error.message}));
  return true;
});
