import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DATA, ROOT, LOCAL_ORIGIN } from '../src/config.mjs';

const pacURL = `${LOCAL_ORIGIN}/proxy.pac`;
function wininet(action, state) {
  // PowerShell cannot read Electron's virtual ASAR filesystem.
  const root=ROOT.replace(/app\.asar([\\/])$/,'app.asar.unpacked$1');
  const result = spawnSync('powershell.exe', ['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',path.join(root,'scripts/windows-network.ps1')], {
    input:JSON.stringify({action,state}), encoding:'utf8', windowsHide:true, timeout:20000,
  });
  if(result.error || result.status !== 0) throw new Error('Windows 代理设置失败：'+(result.error?.message || result.stderr.trim()));
  return JSON.parse(result.stdout.replace(/^\uFEFF/,''));
}
export function createWindowsNetworkManager({data=DATA, reader=()=>wininet('read'), writer=state=>wininet('write',state)}={}) {
  const backupPath=path.join(data,'windows-network-backup.json');
  const same=(a,b)=>['flags','server','bypass','pac'].every(key=>a[key]===b[key]);
  const isOurs=s=>!!(s.flags&4)&&s.pac===pacURL;
  function status() {
    try { const s=reader();return {service:'Windows 当前用户',enabled:isOurs(s),otherProxy:!!(s.flags&2)||!!(s.flags&4)&&s.pac!==pacURL}; }
    catch(e){return {enabled:false,error:e.message};}
  }
  function restore() {
    if(!fs.existsSync(backupPath))return false;
    const backup=JSON.parse(fs.readFileSync(backupPath,'utf8')), current=reader();
    if(same(current,backup.before)){fs.unlinkSync(backupPath);return true;}
    if(!same(current,backup.applied))throw new Error('代理已被其他程序修改，没有覆盖它。备份仍保留。');
    writer(backup.before);
    if(!same(reader(),backup.before))throw new Error('Windows 未确认代理恢复，备份已保留，请重试。');
    fs.unlinkSync(backupPath);return true;
  }
  function enable() {
    const before=reader();
    if(isOurs(before))return 'Windows 当前用户';
    if((before.flags&2)||((before.flags&4)&&before.pac!==pacURL))throw new Error('检测到 Clash/VPN 或其他代理，请先退出其系统代理模式。现有设置没有改动。');
    if(fs.existsSync(backupPath))throw new Error('存在尚未恢复的代理备份，请先点击「恢复网络设置」。');
    const applied={...before,flags:5,pac:pacURL};
    fs.mkdirSync(data,{recursive:true,mode:0o700});
    fs.writeFileSync(backupPath,JSON.stringify({before,applied},null,2),{mode:0o600});
    try {writer(applied);if(!same(reader(),applied))throw new Error('Windows 未确认代理启用。');}
    catch(e){try{restore();}catch{}throw e;}
    return 'Windows 当前用户';
  }
  return {status,restore,enable};
}
