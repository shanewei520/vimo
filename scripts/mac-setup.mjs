import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { DATA, APP_PORT, LOCAL_ORIGIN } from '../src/config.mjs';
import { prepareCertificates } from '../src/certificates.mjs';

const pacURL=`${LOCAL_ORIGIN}/proxy.pac`;
const read=(...args)=>execFileSync('/usr/sbin/networksetup',args,{encoding:'utf8',env:{...process.env,LC_ALL:'C'}}).trim();
function fields(text) { return Object.fromEntries(text.split('\n').map(l=>{const at=l.indexOf(':');return [l.slice(0,at).trim(),l.slice(at+1).trim()];})); }
function activeService() {
  const route=execFileSync('/sbin/route',['-n','get','default'],{encoding:'utf8'});
  const device=route.match(/interface:\s*(\S+)/)?.[1];
  const lines=read('-listnetworkserviceorder').split('\n');
  for(let i=0;i<lines.length-1;i++) if(lines[i+1].includes(`Device: ${device})`)) return lines[i].replace(/^\(\d+\)\s*/,'').trim();
  throw new Error('未识别当前网络服务，请先连接 Wi-Fi。');
}
function change(args, interactive=false) {
  const r=spawnSync('/usr/sbin/networksetup',args,{encoding:'utf8'});
  if(r.status===0 && !/error|authorization denied/i.test(r.stdout||'')) return;
  if(/parameters were not valid|invalid parameter/i.test((r.stdout||'')+(r.stderr||'')))throw new Error('系统拒绝了网络设置参数；没有继续请求管理员权限。');
  if(!interactive) throw new Error('恢复网络设置需要管理员权限，请双击“停止并恢复.command”。');
  if(process.env.VIDEO_SAVER_DESKTOP==='1') {
    const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
    const command=['/usr/sbin/networksetup',...args].map(quote).join(' ');
    const result=spawnSync('/usr/bin/osascript',['-e',`do shell script ${JSON.stringify(command)} with administrator privileges`],{encoding:'utf8',timeout:120000});
    if(result.status!==0)throw new Error('网络设置未完成，请在系统权限窗口确认后重试。');
    return;
  }
  const elevated=spawnSync('/usr/bin/sudo',['/usr/sbin/networksetup',...args],{stdio:'inherit'});
  if(elevated.status!==0) throw new Error('网络设置未完成。');
}
export function createNetworkManager({data=DATA,reader=read,writer=change,service=activeService}={}) {
 const backupPath=path.join(data,'network-backup.json');
 function status() {
  try {
    const name=service(), pac=fields(reader('-getautoproxyurl',name));
    return {service:name,enabled:pac.Enabled==='Yes' && pac.URL===pacURL,otherProxy:['-getwebproxy','-getsecurewebproxy','-getsocksfirewallproxy'].some(cmd=>fields(reader(cmd,name)).Enabled==='Yes') || (pac.Enabled==='Yes' && pac.URL!==pacURL)};
  } catch(e) {return {enabled:false,error:e.message};}
 }
 function restore(interactive=false) {
  if(!fs.existsSync(backupPath)) return false;
  const prior=JSON.parse(fs.readFileSync(backupPath,'utf8'));
  const now=fields(reader('-getautoproxyurl',prior.service));
  const sameURL=(a,b)=>(!a||a==='(null)'?'':a)===(!b||b==='(null)'?'':b);
  if(now.URL!==pacURL) {
    if(sameURL(now.URL,prior.pac.URL)&&now.Enabled===prior.pac.Enabled){fs.unlinkSync(backupPath);return true;}
    throw new Error('代理已被其他程序修改，本工具没有覆盖它。备份仍保留。');
  }
  writer(['-setautoproxystate',prior.service,'off'],interactive);
  if(prior.pac.URL && prior.pac.URL!=='(null)') writer(['-setautoproxyurl',prior.service,prior.pac.URL],interactive);
  // networksetup rejects an empty URL. With no original URL, restore the
  // original OFF state and leave the tool's URL as an inactive field.
  writer(['-setautoproxystate',prior.service,prior.pac.Enabled==='Yes'?'on':'off'],interactive);
  const restored=fields(reader('-getautoproxyurl',prior.service));
  const priorWasEmpty=!prior.pac.URL||prior.pac.URL==='(null)';
  if((!priorWasEmpty&&!sameURL(restored.URL,prior.pac.URL))||restored.Enabled!==prior.pac.Enabled)throw new Error('系统没有确认代理恢复完成，备份已保留，请重试停止并恢复。');
  fs.unlinkSync(backupPath);
  return true;
 }
 function enable() {
   const current=status();
   if(current.error)throw new Error(current.error);
   if(current.enabled)return current.service;
   if(current.otherProxy)throw new Error('检测到 Clash/VPN 或其他代理。为避免覆盖，请先退出其系统代理模式，再重试。现有设置没有被改动。');
   if(fs.existsSync(backupPath))throw new Error('存在尚未恢复的备份，请先双击“停止并恢复.command”。');
   const prior={service:current.service,pac:fields(reader('-getautoproxyurl',current.service)),savedAt:new Date().toISOString()};
   fs.mkdirSync(data,{recursive:true,mode:0o700});
   fs.writeFileSync(backupPath,JSON.stringify(prior,null,2),{mode:0o600});
   try{writer(['-setautoproxyurl',current.service,pacURL],true);writer(['-setautoproxystate',current.service,'on'],true);if(!status().enabled)throw new Error('系统没有确认代理启用成功');}
   catch(e){try{restore(true);}catch{}throw e;}
   return current.service;
 }
 return {status,restore,enable};
}
const manager=createNetworkManager();
export const networkStatus=()=>manager.status();
export const restoreNetwork=(interactive=false)=>manager.restore(interactive);
export const enableNetwork=()=>manager.enable();
async function main() {
  if(process.platform!=='darwin') throw new Error('此设置脚本仅用于 macOS。');
  const action=process.argv[2];
  fs.mkdirSync(DATA,{recursive:true,mode:0o700});
  async function preflight() {
    const health=await fetch(`${LOCAL_ORIGIN}/health`,{signal:AbortSignal.timeout(2000)}).then(r=>r.json());
    if(health.app!=='local-channels-saver')throw new Error('请先双击“启动下载器.command”。');
    const current=manager.status();
    if(current.error)throw new Error(current.error);
    if(current.otherProxy)throw new Error('检测到其他系统代理，请先退出 Clash / VPN 的系统代理模式。此次没有改动证书或网络设置。');
  }
  if(action==='preflight'){await preflight();console.log('可以进行首次设置。');return;}
  if(action==='prepare') {const {rootCert}=prepareCertificates();console.log(`已生成本机专属证书，尚未安装：${rootCert}`);return;}
  if(action==='trust') {
    const {rootCert}=prepareCertificates();
    const keychain=path.join(os.homedir(),'Library/Keychains/login.keychain-db');
    console.log('将向当前用户的登录钥匙串加入本机生成的证书。仅允许视频号与公众号相关的四个微信域名。');
    const result=spawnSync('/usr/bin/security',['add-trusted-cert','-r','trustRoot','-k',keychain,rootCert],{stdio:'inherit'});
    if(result.status!==0) throw new Error('证书未安装；网络设置尚未修改。');
    for(const host of ['channels.weixin.qq.com','mp.weixin.qq.com']) {
      const verify=spawnSync('/usr/bin/security',['verify-cert','-c',path.join(DATA,'certs',host+'.crt'),'-c',rootCert,'-p','ssl','-s',host],{stdio:'inherit'});
      if(verify.status!==0)throw new Error('证书已加入钥匙串，但系统信任验证未通过；网络设置尚未修改。请在钥匙串中查看 Local Channels Saver 证书。');
    }
    console.log('证书安装完成。');return;
  }
  if(action==='enable') {
    await preflight();
    const service=manager.enable();
    console.log(`已启用 ${service} 的微信接入分流。其他域名保持直连。请完全退出微信，再重新打开。`);return;
  }
  if(action==='restore') {console.log(restoreNetwork(true)?'原有自动代理设置已恢复。':'没有待恢复的网络设置。');return;}
  if(action==='untrust') {
    const rootCert=path.join(DATA,'certs/root.crt');
    if(!fs.existsSync(rootCert)) return;
    const cert=new (await import('node:crypto')).X509Certificate(fs.readFileSync(rootCert));
    const remove=spawnSync('/usr/bin/security',['remove-trusted-cert',rootCert],{stdio:'inherit'});
    if(remove.status!==0) throw new Error('移除证书信任失败。');
    const del=spawnSync('/usr/bin/security',['delete-certificate','-Z',cert.fingerprint.replaceAll(':',''),path.join(os.homedir(),'Library/Keychains/login.keychain-db')],{stdio:'inherit'});
    if(del.status!==0) throw new Error('信任已移除，但证书条目未删除，可在钥匙串中按 Local Channels Saver 查找。');
    console.log('本工具证书已移除。');return;
  }
  console.log('用法：node scripts/mac-setup.mjs prepare|preflight|trust|enable|restore|untrust');
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) main().catch(e=>{console.error(`\n${e.message}`);process.exitCode=1;});
