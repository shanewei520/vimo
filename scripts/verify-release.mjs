import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import {listPackage,extractFile} from '@electron/asar';
import {ROOT,INSTALLERS,XHS_ARCHIVE_NAME,RELEASE_VERSION} from '../src/config.mjs';
const dist=path.join(ROOT,'dist'),output=path.join(dist,'installers');
const files=['desktop/main.cjs','desktop/icon.png','src/server.mjs','src/platform.mjs','src/certificates.mjs','src/config.mjs','src/proxy.mjs','src/download.mjs','src/media.mjs','src/network.mjs','src/wechat-article.mjs','scripts/windows-setup.mjs','scripts/mac-setup.mjs','public/index.html','public/app.js','public/downloads.js','public/download-device.js','public/style.css','public/dashboard.html','public/dashboard.js','public/dashboard.css','public/bridge.js','public/article-bridge.js','public/extension-autoconnect.js','extension/xiaohongshu/manifest.json','extension/xiaohongshu/background.js','extension/xiaohongshu/connector.js','extension/xiaohongshu/article-content.js','extension/xiaohongshu/article-parser.js','extension/xiaohongshu/安装说明.txt'];
for(const relative of ['mac-arm64/视频下载助手.app/Contents/Resources','mac/视频下载助手.app/Contents/Resources','mac-universal/视频下载助手.app/Contents/Resources','win-unpacked/resources']) {
 const resources=path.join(output,relative),archive=path.join(resources,'app.asar');
 const entries=listPackage(archive).map(name=>name.replaceAll('\\','/'));
 assert(!entries.some(name=>/(?:^|\/)\.local(?:\/|$)|root\.key|session-token|history\.json|library\.json|extensions\.json/.test(name)),relative+': private files');
 for(const file of files)assert.deepEqual(extractFile(archive,file),fs.readFileSync(path.join(ROOT,file)),relative+': stale '+file);
 assert.deepEqual(fs.readFileSync(path.join(resources,'app.asar.unpacked/scripts/windows-network.ps1')),fs.readFileSync(path.join(ROOT,'scripts/windows-network.ps1')));
 assert.deepEqual(fs.readFileSync(path.join(resources,'downloads',XHS_ARCHIVE_NAME)),fs.readFileSync(path.join(dist,XHS_ARCHIVE_NAME)));
 assert.equal(JSON.parse(extractFile(archive,'package.json')).version,RELEASE_VERSION);
 assert.equal(JSON.parse(extractFile(archive,'node_modules/node-forge/package.json')).version,'1.4.4');
 console.log('Package content verified: '+relative);
}
const manifests=[];
for(const name of [...Object.values(INSTALLERS),XHS_ARCHIVE_NAME]) {
 const file=path.join(name.endsWith('.zip')?dist:output,name),buffer=fs.readFileSync(file);
 if(name.endsWith('.exe'))assert.equal(buffer.subarray(0,2).toString(),'MZ');
 manifests.push({name,bytes:buffer.length,sha256:crypto.createHash('sha256').update(buffer).digest('hex')});
}
fs.writeFileSync(path.join(dist,'release-manifest.json'),JSON.stringify({version:RELEASE_VERSION,files:manifests},null,2)+'\n');
console.log('Installer sizes and SHA-256 recorded.');
