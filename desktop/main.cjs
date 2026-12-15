const {app,Menu,Tray,nativeImage,shell,dialog}=require('electron');
const path=require('node:path');
const fs=require('node:fs');
let application,tray,quitting=false;
const origin='http://127.0.0.1:19865';
app.setName('视频下载助手');
const userData=path.join(app.getPath('appData'),'VideoSaver');
fs.mkdirSync(userData,{recursive:true,mode:0o700});
app.setPath('userData',userData);
if(process.argv.includes('--uninstall-cleanup')) {
  app.whenReady().then(async()=>{
    process.env.VIDEO_SAVER_DATA=app.getPath('userData');
    process.env.VIDEO_SAVER_DESKTOP='1';
    const {untrustCertificate}=await import('../src/platform.mjs');
    untrustCertificate();app.exit(0);
  }).catch(e=>{dialog.showErrorBox('请先恢复网络后再卸载',e.message);app.exit(1);});
}
else if(!app.requestSingleInstanceLock())app.quit();
else {
  app.on('second-instance',()=>shell.openExternal(origin+'/'));
  app.on('window-all-closed',()=>{});
  app.on('before-quit',event=>{
    if(quitting)return;
    event.preventDefault();
    stop().catch(e=>dialog.showErrorBox('退出未完成',e.message));
  });
  app.whenReady().then(start).catch(e=>{dialog.showErrorBox('无法启动视频下载助手',e.message);quitting=true;app.quit();});
}
async function stop() {
  const {restoreNetwork}=await import('../src/platform.mjs');
  restoreNetwork(true);
  await application?.close();quitting=true;app.quit();
}
async function start() {
  process.env.VIDEO_SAVER_DATA=app.getPath('userData');
  process.env.VIDEO_SAVER_DESKTOP='1';
  if(app.isPackaged)process.env.VIDEO_SAVER_DOWNLOADS=path.join(process.resourcesPath,'downloads');
  const {createApplication}=await import('../src/server.mjs');
  const {certificateTrusted,enableNetwork,networkStatus,restoreNetwork}=await import('../src/platform.mjs');
  try {application=await createApplication({onShutdown:()=>stop().catch(e=>dialog.showErrorBox('退出未完成',e.message)),openPath:async(file,reveal)=>{
    if(reveal){shell.showItemInFolder(file);return;}
    const error=await shell.openPath(file);if(error)throw new Error(error);
  }});}catch(e){
    if(e.code==='EADDRINUSE'){
      let health;try{health=await fetch(origin+'/health').then(r=>r.json());}catch{}
      if(health?.app==='local-channels-saver'){
        if(health.version!==app.getVersion())dialog.showErrorBox('请先退出旧版下载助手',`当前运行版本为 ${health.version}。请先在旧版后台停止服务，再打开 ${app.getVersion()}。`);
        await shell.openExternal(origin+'/');quitting=true;app.quit();return;
      }
    }
    throw e;
  }
  const icon=nativeImage.createFromPath(path.join(__dirname,'tray.png')).resize({width:20,height:20});
  if(process.platform==='darwin')icon.setTemplateImage(true);
  tray=new Tray(icon);tray.setToolTip('视频下载助手 · 本地服务运行中');
  tray.setContextMenu(Menu.buildFromTemplate([
    {label:'打开下载后台',click:()=>shell.openExternal(origin+'/dashboard')},
    {label:'浏览器插件安装教程',click:()=>shell.openExternal(origin+'/#install-xiaohongshu')},
    {label:'打开运行数据',click:()=>shell.openPath(app.getPath('userData'))},
    {type:'separator'},
    {label:'恢复视频号分流',click:()=>{try{restoreNetwork(true);dialog.showMessageBox({message:'视频号分流已恢复。小红书下载可继续使用。'});}catch(e){dialog.showErrorBox('恢复未完成',e.message);}}},
    {label:'退出并恢复网络',click:()=>stop().catch(e=>dialog.showErrorBox('退出未完成',e.message))},
  ]));
  tray.on('double-click',()=>shell.openExternal(origin+'/dashboard'));
  app.on('activate',()=>shell.openExternal(origin+'/'));
  const state=networkStatus();
  if(certificateTrusted()&&!state.otherProxy){try{enableNetwork();}catch(e){console.error(e.message);}}
  await shell.openExternal(origin+'/');
  fs.writeFileSync(path.join(app.getPath('userData'),'release.txt'),app.getVersion()+'\n'+process.platform+' '+process.arch+'\n');
}
