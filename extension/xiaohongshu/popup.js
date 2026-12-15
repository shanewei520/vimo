const state=document.getElementById('state'),form=document.getElementById('pair');
document.getElementById('plugin-version').textContent=chrome.runtime.getManifest().version_name;
async function message(type,data={}){const result=await chrome.runtime.sendMessage({type,...data});if(!result?.ok)throw new Error(result?.error||'后台未连接');return result.data;}
async function refresh(){try{const data=await message('STATUS');form.hidden=!!data.paired;state.textContent=data.paired?'已连接本地后台。打开公众号文章视频或小红书视频，即可使用播放器里的下载图标。':'尚未连接这台电脑';document.getElementById('hint').textContent=data.paired?'下载在本地后台继续，关闭原页面也不影响任务。':'在后台「工具与连接」中生成连接码，粘贴到这里。';}catch(e){state.textContent=e.message;}}
form.addEventListener('submit',async event=>{event.preventDefault();const button=form.querySelector('button');button.disabled=true;try{await message('PAIR',{code:document.getElementById('code').value});await refresh();}catch(e){state.textContent=e.message;}finally{button.disabled=false;}});
refresh();
