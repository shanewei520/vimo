import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DATA } from './config.mjs';
import { createNetworkManager } from '../scripts/mac-setup.mjs';
import { createWindowsNetworkManager } from '../scripts/windows-setup.mjs';
import { prepareCertificates } from './certificates.mjs';

const unsupported=()=>{throw new Error('视频号系统接入目前支持 macOS 与 Windows。');};
const manager=process.platform==='win32'?createWindowsNetworkManager():process.platform==='darwin'?createNetworkManager():{status:()=>({enabled:false,error:'不支持此操作系统'}),restore:()=>false,enable:unsupported};
let cachedNetwork,cachedAt=0;
export const networkStatus=()=>{
  if(!cachedNetwork||Date.now()-cachedAt>5000){cachedNetwork=manager.status();cachedAt=Date.now();}
  return cachedNetwork;
};
export const restoreNetwork=interactive=>{try{return manager.restore(interactive);}finally{cachedAt=0;}};
export const enableNetwork=()=>{try{return manager.enable();}finally{cachedAt=0;}};
const run=(file,args)=>execFileSync(file,args,{encoding:'utf8',windowsHide:true,timeout:120000});
export function certificateTrusted(data=DATA) {
  const root=path.join(data,'certs/root.crt');
  if(!fs.existsSync(root))return false;
  try {
    if(process.platform==='darwin')for(const host of ['channels.weixin.qq.com','mp.weixin.qq.com'])run('/usr/bin/security',['verify-cert','-c',path.join(data,'certs',host+'.crt'),'-c',root,'-p','ssl','-s',host]);
    else if(process.platform==='win32') {
      const thumbprint=new crypto.X509Certificate(fs.readFileSync(root)).fingerprint.replaceAll(':','');
      run('certutil.exe',['-user','-store','Root',thumbprint]);
    } else return false;
    return true;
  }catch{return false;}
}
export function trustCertificate(data=DATA) {
  const root=path.join(data,'certs/root.crt');
  if(process.platform==='win32')run('certutil.exe',['-user','-addstore','Root',root]);
  else if(process.platform==='darwin')run('/usr/bin/security',['add-trusted-cert','-r','trustRoot','-k',path.join(os.homedir(),'Library/Keychains/login.keychain-db'),root]);
  else unsupported();
  if(!certificateTrusted(data))throw new Error('证书信任尚未确认，未启用分流。请重试首次设置。');
}
export function untrustCertificate(data=DATA) {
  restoreNetwork(true);
  const directory=path.join(data,'certs'),root=path.join(directory,'root.crt');
  const roots=[root,...(fs.existsSync(directory)?fs.readdirSync(directory).filter(name=>/^retired-root-[a-fA-F0-9]+\.crt$/i.test(name)).map(name=>path.join(directory,name)):[])].filter(file=>fs.existsSync(file));
  if(!roots.length)return;
  const remove=(file,args)=>{try{run(file,args);}catch(error){
    const missing=process.platform==='darwin'?error.status===44:/0x80092004/i.test(String(error.stdout)+String(error.stderr));
    if(!missing)throw error;
  }};
  for(const cert of roots){
    const hash=new crypto.X509Certificate(fs.readFileSync(cert)).fingerprint.replaceAll(':','');
    if(process.platform==='win32')remove('certutil.exe',['-user','-delstore','Root',hash]);
    else if(process.platform==='darwin') {
      remove('/usr/bin/security',['remove-trusted-cert',cert]);
      remove('/usr/bin/security',['delete-certificate','-Z',hash,path.join(os.homedir(),'Library/Keychains/login.keychain-db')]);
    }else unsupported();
  }
  fs.rmSync(path.join(data,'certs'),{recursive:true,force:true});
}
export function setupWechat(data=DATA) {
  const current=networkStatus();
  if(current.error)throw new Error(current.error);
  if(current.otherProxy)throw new Error('请先退出 Clash / VPN 的系统代理模式，然后重试。');
  const certificates=prepareCertificates(data);
  trustCertificate(data);
  return {ok:true,service:enableNetwork(),contexts:certificates.contexts};
}
