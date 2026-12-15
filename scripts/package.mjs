import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ROOT, XHS_ARCHIVE_NAME } from '../src/config.mjs';

// Explicit allowlist: never package .local, userData, captured URLs or keys.
export function buildPackages(){
  const dist=path.join(ROOT,'dist');fs.mkdirSync(dist,{recursive:true});
  const staging=fs.mkdtempSync(path.join(os.tmpdir(),'video-saver-package-'));
  try{
    const ext=path.join(staging,'ViMo视频下载助手');
    fs.cpSync(path.join(ROOT,'extension/xiaohongshu'),ext,{recursive:true});
    const next=path.join(staging,XHS_ARCHIVE_NAME);
    if(process.platform==='win32') {
      const script='$ErrorActionPreference="Stop"; Compress-Archive -LiteralPath '+"'"+ext.replaceAll("'","''")+"' -DestinationPath '"+next.replaceAll("'","''")+"'";
      execFileSync('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')]);
    } else {
      // Python's zipfile sets the UTF-8 filename flag, so the Chinese top-level
      // folder extracts with the same name in Finder, Explorer and 7-Zip.
      const script = `import os,sys,zipfile
root,out=sys.argv[1:3]
with zipfile.ZipFile(out,'w',zipfile.ZIP_DEFLATED) as z:
 for folder,dirs,files in os.walk(root):
  dirs.sort();files.sort()
  base=os.path.dirname(root)
  for name in files:
   full=os.path.join(folder,name);info=zipfile.ZipInfo(os.path.relpath(full,base).replace(os.sep,'/'),(2026,1,1,0,0,0));info.compress_type=zipfile.ZIP_DEFLATED;info.external_attr=0o100644<<16
   with open(full,'rb') as source:z.writestr(info,source.read(),compress_type=zipfile.ZIP_DEFLATED)`;
      execFileSync('python3',['-c',script,ext,next]);
    }
    const archive=path.join(dist,XHS_ARCHIVE_NAME);fs.copyFileSync(next,archive);
    return {extension:archive};
  }finally{fs.rmSync(staging,{recursive:true,force:true});}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))console.log(buildPackages());
