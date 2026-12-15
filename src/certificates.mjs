import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import forge from 'node-forge';
import { DATA, HOSTS, CA_NAME, CERT_HOSTS_VERSION } from './config.mjs';

// Local X.509 generation without a system OpenSSL dependency.
function keypair() {
  const pair=crypto.generateKeyPairSync('rsa',{modulusLength:2048,publicKeyEncoding:{type:'pkcs1',format:'pem'},privateKeyEncoding:{type:'pkcs1',format:'pem'}});
  return {privateKey:forge.pki.privateKeyFromPem(pair.privateKey),publicKey:forge.pki.publicKeyFromPem(pair.publicKey),pem:pair.privateKey};
}
function certificate(keys,days) {
  const cert=forge.pki.createCertificate();cert.publicKey=keys.publicKey;
  cert.serialNumber='01'+crypto.randomBytes(16).toString('hex');
  cert.validity.notBefore=new Date(Date.now()-300000);cert.validity.notAfter=new Date(Date.now()+days*86400000);
  return cert;
}
function constraints() {
  const a=forge.asn1, seq=children=>a.create(a.Class.UNIVERSAL,a.Type.SEQUENCE,true,children);
  return a.toDer(seq([a.create(a.Class.CONTEXT_SPECIFIC,0,true,HOSTS.map(host=>seq([a.create(a.Class.CONTEXT_SPECIFIC,2,false,host)])))])).getBytes();
}
export function prepareCertificates(directory=DATA) {
  const dir=path.join(directory,'certs');fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const rootKey=path.join(dir,'root.key'),rootCert=path.join(dir,'root.crt'),hostsFile=path.join(dir,'hosts.json');
  let savedHosts=null;
  try{savedHosts=JSON.parse(fs.readFileSync(hostsFile,'utf8'));}catch{}
  const sameHosts=JSON.stringify(savedHosts?.hosts)===JSON.stringify(HOSTS)&&savedHosts?.version===CERT_HOSTS_VERSION;
  if(fs.existsSync(rootCert)&&fs.existsSync(rootKey)&&!sameHosts) {
    // The root certificate's name constraints include every intercepted host.
    // Keep a copy of an older root so it can be removed from trust on uninstall.
    const old=new crypto.X509Certificate(fs.readFileSync(rootCert));
    const retired=path.join(dir,`retired-root-${old.fingerprint.replaceAll(':','')}.crt`);
    if(!fs.existsSync(retired))fs.copyFileSync(rootCert,retired);
    fs.rmSync(rootCert,{force:true});fs.rmSync(rootKey,{force:true});
    for(const host of new Set([...(savedHosts?.hosts||[]),...HOSTS]))for(const ext of ['crt','key'])fs.rmSync(path.join(dir,host+'.'+ext),{force:true});
  }
  if(!fs.existsSync(rootCert)||!fs.existsSync(rootKey)) {
    const keys=keypair(),cert=certificate(keys,365);
    cert.setSubject([{name:'commonName',value:`${CA_NAME} ${crypto.randomBytes(4).toString('hex')}`},{name:'organizationName',value:'Personal local utility'}]);
    cert.setIssuer(cert.subject.attributes);
    cert.setExtensions([{name:'basicConstraints',critical:true,cA:true,pathLenConstraint:0},{name:'keyUsage',critical:true,keyCertSign:true,cRLSign:true},{name:'subjectKeyIdentifier'},{id:'2.5.29.30',critical:true,value:constraints()}]);
    cert.sign(keys.privateKey,forge.md.sha256.create());
    fs.writeFileSync(rootKey,keys.pem,{mode:0o600});fs.writeFileSync(rootCert,forge.pki.certificateToPem(cert),{mode:0o600});
  }
  fs.writeFileSync(hostsFile,JSON.stringify({version:CERT_HOSTS_VERSION,hosts:HOSTS},null,2),{mode:0o600});
  const root=new crypto.X509Certificate(fs.readFileSync(rootCert));
  if(Date.parse(root.validTo)<=Date.now()+86400000)throw new Error('本机证书已到期或即将到期，请移除证书后重新完成首次设置。');
  const ca=forge.pki.certificateFromPem(fs.readFileSync(rootCert,'utf8'));
  const caKey=forge.pki.privateKeyFromPem(fs.readFileSync(rootKey,'utf8'));
  const contexts=new Map();
  for(const host of HOSTS) {
    const key=path.join(dir,host+'.key'),file=path.join(dir,host+'.crt');
    let renew=!fs.existsSync(file)||!fs.existsSync(key);
    if(!renew){try{const leaf=new crypto.X509Certificate(fs.readFileSync(file));renew=Date.parse(leaf.validTo)<=Date.now()+86400000||!leaf.verify(root.publicKey);}catch{renew=true;}}
    if(renew) {
      const keys=keypair(),cert=certificate(keys,30);
      cert.setSubject([{name:'commonName',value:host}]);cert.setIssuer(ca.subject.attributes);
      cert.setExtensions([{name:'basicConstraints',critical:true,cA:false},{name:'keyUsage',critical:true,digitalSignature:true,keyEncipherment:true},{name:'extKeyUsage',serverAuth:true},{name:'subjectAltName',altNames:[{type:2,value:host}]}]);
      cert.sign(caKey,forge.md.sha256.create());
      fs.writeFileSync(key,keys.pem,{mode:0o600});fs.writeFileSync(file,forge.pki.certificateToPem(cert),{mode:0o600});
    }
    contexts.set(host,{key:fs.readFileSync(key),cert:fs.readFileSync(file)});
  }
  return {contexts,rootCert};
}
