const $=s=>document.querySelector(s),token=$('meta[name="local-token"]').content;
const labels={wechat:'微信视频号',wechat_article:'公众号',xiaohongshu:'小红书'},bytes=n=>n>=1048576?`${(n/1048576).toFixed(1)} MB`:`${(n/1024).toFixed(0)} KB`;
let state,source='all',polling=false,videoStamp='',jobStamp='';
const extensionAutoConnect=window.createExtensionAutoConnect?.({available:()=>!!document.documentElement.dataset.shizhenExtension,connect:()=>$('#pair-plugin').click()})||{observe(){},stop(){}};
window.addEventListener('message',event=>{if(event.source===window&&event.origin===location.origin&&event.data?.channel==='shizhen:extension-ready'&&state)extensionAutoConnect.observe(!!state.extensions?.paired);});
let linkTaskId='',submittingLink=false,linkFeedbackError='',articleJobId='',articleFeedback='',articleFeedbackError='';
function renderLink(){
 $('#link-connection').textContent=state.extensions?.connected?'浏览器已连接':state.extensions?.paired?'浏览器已配对':'浏览器未连接';
 if(articleFeedbackError){$('#article-link-status').textContent=articleFeedbackError;$('#article-link-status').dataset.error='true';}
 else if(articleJobId){const job=state.jobs.find(item=>item.id===articleJobId);const progress=job?.total?` ${Math.min(99,Math.round(job.bytes/job.total*100))}%`:(job?.status==='downloading'?'中':'…');const text=job?.status==='done'?'视频已保存到公众号视频文件夹，可在下方下载任务中查看。':job?.status==='failed'?job.error||'下载未完成，请重试。':`正在保存到公众号视频文件夹${progress}`;$('#article-link-status').textContent=text;$('#article-link-status').dataset.error=String(job?.status==='failed');}
 else if(articleFeedback){$('#article-link-status').textContent=articleFeedback;$('#article-link-status').dataset.error='false';}
 $('#link-help').hidden=true;
 if(linkFeedbackError){$('#link-status').textContent=linkFeedbackError;$('#link-status').dataset.error='true';}
 else{
  const task=(state.linkTasks||[]).find(t=>t.id===linkTaskId)||(state.linkTasks||[]).find(t=>['resolving','waiting_browser','opening'].includes(t.status));if(!task)return;
  $('#xhs-link-submit').disabled=task.status==='resolving'||submittingLink;$('#xhs-link-submit .button-label').textContent=task.status==='resolving'?'正在读取…':'下载视频';
  $('#link-help').hidden=!!state.extensions?.connected||!['waiting_browser','opening'].includes(task.status);
  const job=state.jobs.find(j=>j.id===task.jobId);
  let text=task.status==='resolving'?'正在读取视频页面…':task.status==='waiting_browser'?(state.extensions?.paired?(document.documentElement.dataset.shizhenExtension?'正在交给浏览器插件，请保持本页打开…':'请在安装插件的 Chrome / Edge 中打开这个后台，继续读取视频。'):'这条视频需要小红书登录。请先连接浏览器插件，再继续下载。'):task.status==='opening'?'已在 Chrome 打开视频，正在识别。若需要登录，请在浏览器完成登录。':task.status==='failed'?task.error:job?.status==='done'?'视频已保存到小红书文件夹，可在下方下载任务中查看。':job?.status==='failed'?job.error:'已识别视频，正在后台下载。';
  $('#link-status').textContent=text;$('#link-status').dataset.error=String(task.status==='failed'||job?.status==='failed');
 }
}
const empty=$('#videos').firstElementChild.cloneNode(true);
function notice(text){$('#notice').hidden=!text;$('#notice').textContent=text;}
async function api(route,payload){const r=await fetch('/api/'+route,{method:payload===undefined?'GET':'POST',cache:'no-store',headers:{'X-Local-Token':token,...(payload===undefined?{}:{'Content-Type':'application/json'})},...(payload===undefined?{}:{body:JSON.stringify(payload)})});const data=await r.json();if(r.status===403){location.reload();throw new Error('会话已更新');}if(!r.ok)throw new Error(data.error||'操作失败');return data;}
function platform(item){return item.platform||'wechat';}
function metricText(value){if(value===null||value===undefined)return '未获取';if(typeof value==='string')return value;return value>=10000?`${(value/10000).toFixed(1).replace(/\.0$/,'')}万`:value.toLocaleString('zh-CN');}
function library(){const seen=new Map((state.library||[]).map(f=>[f.id,{...f,available:!!f.available}]));const ids=new Set(state.diagnostics?.viewedIds||[]);for(const feed of state.feeds||[])if(ids.has(feed.id)||['xiaohongshu','wechat_article'].includes(platform(feed)))seen.set(feed.id,{...feed,available:true});return [...seen.values()].filter(f=>source==='all'||platform(f)===source);}
function updateMetrics(card,stats){for(const field of card.querySelectorAll('[data-metric]')){const value=stats?.[field.dataset.metric],text=metricText(value);if(field.textContent!==text)field.textContent=text;field.classList.toggle('unavailable',value===null||value===undefined);}}
function renderVideos(feeds){const stamp=JSON.stringify([feeds.map(({stats,...feed})=>feed),state.jobs.map(j=>[j.feedId,j.status,j.exists])]);if(stamp===videoStamp){const byId=new Map(feeds.map(feed=>[feed.id,feed]));for(const card of document.querySelectorAll('.video-row'))updateMetrics(card,byId.get(card.dataset.feedId)?.stats);return;}videoStamp=stamp;$('#videos').replaceChildren();if(!feeds.length){$('#videos').append(empty.cloneNode(true));return;}
 feeds.forEach((feed,index)=>{const row=$('#video-template').content.cloneNode(true),p=platform(feed),done=state.jobs.find(j=>j.feedId===feed.id&&j.status==='done'&&j.exists);
 row.querySelector('.video-type').textContent=labels[p];row.querySelector('.video-type').classList.add(p);row.querySelector('.video-index').textContent=String(index+1).padStart(2,'0');row.querySelector('h3').textContent=feed.title;row.querySelector('h3').title=feed.title;row.querySelector('.author-name').textContent=feed.author||labels[p];
 for(const field of row.querySelectorAll('[data-metric]')){const value=feed.stats?.[field.dataset.metric];field.textContent=metricText(value);field.classList.toggle('unavailable',value===null||value===undefined);}
 const select=row.querySelector('select');for(const [value,label]of [['',['xiaohongshu','wechat_article'].includes(p)?'最佳可用画质':'当前画质'],...(feed.specs||[]).map(s=>[s.fileFormat,s.label]),...(p==='wechat'?[['original','平台原画（若提供）']]:[])]){const option=document.createElement('option');option.value=value;option.textContent=label;select.append(option);}
 row.querySelector('.video-row').dataset.feedId=feed.id;
 const button=row.querySelector('.download-button'),caption=button.querySelector('span');button.setAttribute('aria-label','下载视频：'+feed.title);if(!feed.available){select.disabled=true;if(done){caption.textContent='查看文件';button.querySelector('use').setAttribute('href','#ui-folder');}else{button.disabled=true;caption.textContent='重新播放';button.title='回到原平台重新播放后即可下载';}}
 button.addEventListener('click',async()=>{button.disabled=true;try{if(!feed.available&&done){await api('reveal',{id:done.id});return;}const job=await api('download',{id:feed.id,quality:select.value});notice(job.status==='done'?'这个视频已保存，可查看文件位置。':job.reused?'已保留原来的下载任务。':'已加入后台，页面关闭后仍会继续下载。');await poll();}catch(e){notice(e.message);}finally{button.disabled=false;}});$('#videos').append(row);});}
function renderJobs(jobs){const stamp=JSON.stringify(jobs);if(stamp===jobStamp)return;jobStamp=stamp;$('#jobs').replaceChildren();if(!jobs.length){const blank=empty.cloneNode(true);blank.querySelector('h3').textContent='还没有下载任务';blank.querySelector('p').textContent='在微信视频号、公众号文章或小红书页面点击下载，这里会显示进度。';$('#jobs').append(blank);return;}
 for(const job of jobs){const row=$('#job-template').content.cloneNode(true);row.querySelector('h3').textContent=job.title;row.querySelector('.video-info p').textContent=[labels[platform(job)],job.author,job.quality==='original'?'平台原画':job.quality||(platform(job)==='wechat_article'?'最佳画质':'默认画质')].filter(Boolean).join(' · ');const label=row.querySelector('.job-state');label.textContent=({queued:'排队中',downloading:'下载中',done:job.exists?'已保存':'文件已移动',failed:'未完成'})[job.status]||job.status;label.classList.add(job.status);const progress=row.querySelector('progress');if(job.status==='done')progress.value=100;else if(job.total)progress.value=Math.min(100,job.bytes/job.total*100);else if(job.status==='downloading')progress.removeAttribute('value');row.querySelector('.job-detail').textContent=job.error||job.filename||`${bytes(job.bytes)}${job.total?' / '+bytes(job.total):''}`;
  const folderButton=row.querySelector('.job-folder');
  const folderStatus=row.querySelector('.job-folder-status');
  folderButton.hidden=job.status!=='done'||!job.exists;
  folderButton.addEventListener('click',async()=>{
    folderButton.disabled=true;
    folderStatus.textContent='';
    try{
      await api('open-folder',{platform:platform(job)});
    }catch(error){
      folderStatus.textContent='无法打开文件夹。'+error.message;
    }finally{
      folderButton.disabled=false;
    }
  });
  $('#jobs').append(row);
 }
}
function render(next){state=next;const all=state.library||[];const done=state.jobs.filter(j=>j.status==='done'&&j.exists);for(const [p,prefix]of [['wechat','wx'],['wechat_article','article'],['xiaohongshu','xhs']]){$('#'+prefix+'-saved').textContent=done.filter(j=>platform(j)===p).length;$('#'+prefix+'-viewed').textContent=all.filter(f=>platform(f)===p).length+' 条浏览记录';$('#'+prefix+'-directory').textContent=(state.downloadDirectories?.[p]||state.downloads).replace(/^\/Users\/[^/]+/,'~');}
 const articleMode=/article/i.test(state.diagnostics?.mode||''),articlePage=state.pageConnected&&articleMode,channelsPage=state.pageConnected&&!articleMode,pluginConnected=!!state.extensions?.connected;
 $('#all-saved').textContent=done.length+' 条已完成';$('#active-count').textContent=state.jobs.filter(j=>['queued','downloading'].includes(j.status)).length;$('#wx-status').textContent=channelsPage?'页面已连接':state.proxy.enabled?'等待视频页面':'分流未启用';$('#article-status').textContent=articlePage?'微信已连接':pluginConnected?'插件已连接':state.extensions?.paired?'已配对':state.proxy.enabled?'等待文章页面':'尚未连接';$('#xhs-status').textContent=pluginConnected?'插件已连接':state.extensions?.paired?'已配对':'尚未配对';document.body.dataset.connected='true';$('#session-label').textContent='本地服务运行中';$('#wechat-detail').textContent=channelsPage?'微信视频号页面已连接。在原生操作栏点击下载，任务交给这里继续。':articlePage?'公众号文章播放器已连接。点击播放器控制栏里的「下载」，视频会保存到公众号视频文件夹。':state.proxy.enabled?'微信接入已启用。打开视频号或公众号文章，播放器里会出现下载入口。':'首次点击「启用微信接入」，按系统提示完成设置。之后在微信原来的页面下载即可。';$('#extension-detail').textContent=state.extensions?.paired?'已记住这台电脑的插件配对。打开小红书视频或在 Chrome / Edge 打开公众号文章，播放器旁会出现下载入口。':'在 Chrome / Edge 安装插件后，打开本页会自动连接；同一插件也支持小红书与公众号文章视频。';$('#revoke-plugin').hidden=!state.extensions?.paired;
 const feeds=library(),jobs=state.jobs.filter(j=>source==='all'||platform(j)===source);$('#video-count').textContent=feeds.length;$('#job-count').textContent=jobs.length;$('#library-description').textContent=source==='all'?'三个来源的数据，仅存在这台电脑':labels[source]+' · 本机记录';const positions=['#videos','#jobs'].map(selector=>[$(selector),$(selector).scrollTop]);renderVideos(feeds);renderJobs(jobs);for(const [list,top]of positions)list.scrollTop=top;renderLink();}
async function poll(){if(polling)return;polling=true;try{render(await api('state'));extensionAutoConnect.observe(!!state.extensions?.paired);}catch(e){$('#session-label').textContent='服务未连接';document.body.dataset.connected='false';}finally{polling=false;}}

for(const button of document.querySelectorAll('[data-source]'))button.addEventListener('click',()=>{source=button.dataset.source;for(const b of document.querySelectorAll('[data-source]')){b.classList.toggle('selected',b===button);b.setAttribute('aria-pressed',String(b===button));}if(state)render(state);});
for(const button of document.querySelectorAll('[data-folder]'))button.addEventListener('click',()=>api('open-folder',{platform:button.dataset.folder}).catch(e=>notice(e.message)));
$('#pair-plugin').textContent='连接浏览器插件';
$('#pair-plugin').addEventListener('click',async()=>{
 if(document.documentElement.dataset.shizhenExtension){
   const button=$('#pair-plugin');button.disabled=true;
   try{const {code}=await api('extensions/code',{});await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{window.removeEventListener('message',receive);reject(new Error('插件未响应，请刷新后台重试'));},8000);function receive(event){if(event.source!==window||event.origin!==location.origin||event.data?.channel!=='shizhen:pair-result')return;clearTimeout(timer);window.removeEventListener('message',receive);if(event.data.ok)resolve();else reject(new Error(event.data.error||'连接失败'));}window.addEventListener('message',receive);window.postMessage({channel:'shizhen:pair-local',code},location.origin);});notice('浏览器插件已连接，现在可以下载小红书视频和 Chrome / Edge 中的公众号文章视频。');await poll();}
   catch(e){notice(e.message);}finally{button.disabled=false;}return;
 }
 const dialog=$('#pair-dialog');$('#pair-code').textContent='正在生成…';$('#pair-hint').textContent='连接码五分钟内有效，仅使用一次。';dialog.showModal();try{const result=await api('extensions/code',{});$('#pair-code').textContent=result.code;$('#copy-code').disabled=false;}catch(e){$('#pair-hint').textContent=e.message;$('#copy-code').disabled=true;}
});
$('#copy-code').addEventListener('click',async()=>{try{await navigator.clipboard.writeText($('#pair-code').textContent);$('#pair-hint').textContent='已复制。打开浏览器工具栏里的 ViMo 视频下载助手图标，粘贴并连接。';}catch{$('#pair-hint').textContent='请手动选中上方连接码并复制。';}});
$('#revoke-plugin').addEventListener('click',async()=>{extensionAutoConnect.stop();await api('extensions/revoke',{});notice('插件配对已断开，已下载文件会保留。');await poll();});
$('#shutdown').addEventListener('click',async()=>{if(state?.active&&!confirm('还有下载任务正在执行，仍要停止本地服务吗？'))return;try{await api('shutdown',{});notice('正在恢复网络并停止服务；如需授权，请完成系统提示。');}catch(e){notice(e.message);}});
$('#xhs-link-form').addEventListener('submit',async event=>{
 event.preventDefault();if(submittingLink)return;submittingLink=true;linkFeedbackError='';$('#xhs-link-submit').disabled=true;$('#link-status').textContent='正在提交视频网址…';$('#link-status').dataset.error='false';
 try{const task=await api('xiaohongshu/link',{url:$('#xhs-link').value.trim()});linkTaskId=task.id;source='all';for(const b of document.querySelectorAll('[data-source]')){b.classList.toggle('selected',b.dataset.source==='all');b.setAttribute('aria-pressed',String(b.dataset.source==='all'));}await poll();}
 catch(e){linkFeedbackError=e.message;$('#link-status').textContent=e.message;$('#link-status').dataset.error='true';}
 finally{submittingLink=false;$('#xhs-link-submit').disabled=false;}
});
$('#article-link-form').addEventListener('submit',async event=>{
 event.preventDefault();if(submittingLink)return;submittingLink=true;articleFeedbackError='';articleFeedback='';articleJobId='';$('#article-link-submit').disabled=true;$('#article-link-status').textContent='正在读取文章中的视频…';$('#article-link-status').dataset.error='false';
 try{const result=await api('wechat-article/link',{url:$('#article-link').value.trim()});articleJobId=result.job?.id||'';articleFeedback=result.videoCount>1?`文章里共有 ${result.videoCount} 条视频，已加入第一条到下载队列。`:'已识别视频，正在保存到公众号视频文件夹。';$('#article-link-status').textContent=articleFeedback;source='all';for(const b of document.querySelectorAll('[data-source]')){b.classList.toggle('selected',b.dataset.source==='all');b.setAttribute('aria-pressed',String(b.dataset.source==='all'));}await poll();}
 catch(e){articleFeedbackError=e.message;$('#article-link-status').textContent=e.message;$('#article-link-status').dataset.error='true';}
 finally{submittingLink=false;$('#article-link-submit').disabled=false;}
});
for(const button of document.querySelectorAll('[data-link-source]'))button.addEventListener('click',()=>{
 const selected=button.dataset.linkSource;
 for(const tab of document.querySelectorAll('[data-link-source]'))tab.setAttribute('aria-pressed',String(tab===button));
 for(const panel of document.querySelectorAll('[data-link-panel]'))panel.hidden=panel.dataset.linkPanel!==selected;
 $('#link-platform-dot').className='platform-dot '+(selected==='xiaohongshu'?'xiaohongshu':'article');
});
poll();setInterval(poll,2000);

for(const id of ['setup-wechat','restore-network','remove-certificate']) {
 const button=document.getElementById(id);
 button.addEventListener('click',async()=>{
  if(id==='setup-wechat'&&!confirm('将安装仅限视频号、公众号等四个微信域名的本机证书，并备份、启用系统自动代理。小红书下载无需这项设置。继续？'))return;
  if(id==='remove-certificate'&&!confirm('恢复微信代理并移除本工具的本机证书？小红书可继续使用。'))return;
  button.disabled=true;notice('正在处理，请完成可能出现的系统权限提示…');
  try{await api(id,{});notice(id==='setup-wechat'?'微信接入已设置，请完全退出并重开微信，再打开视频号或公众号文章播放。':id==='restore-network'?'原有网络设置已恢复。':'本机证书已移除。');await poll();}catch(e){notice(e.message);}finally{button.disabled=false;}
 });
}
