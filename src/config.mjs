import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const RELEASE_VERSION = '1.2.1';
export const RELEASE_LABEL = 'v1.2.1';
export const XHS_ARCHIVE_NAME = `xiaohongshu-extension-${RELEASE_VERSION}.zip`;
export const WECHAT_ARCHIVE_NAME = `微信视频号下载工具-Mac-${RELEASE_LABEL}.zip`;
export const INSTALLERS = Object.freeze({
  'mac-arm64': `video-saver-${RELEASE_VERSION}-mac-arm64.dmg`,
  'mac-universal': `video-saver-${RELEASE_VERSION}-mac-universal.dmg`,
  'mac-x64': `video-saver-${RELEASE_VERSION}-mac-x64.dmg`,
  'windows-x64': `video-saver-${RELEASE_VERSION}-windows-x64.exe`,
});
export const DATA = process.env.VIDEO_SAVER_DATA || path.join(ROOT, '.local');
export const APP_PORT = 19865;
export const PROXY_PORT = 19866;
export const HOSTS = Object.freeze(['channels.weixin.qq.com', 'liteapp.weixin.qq.com', 'res.wx.qq.com', 'mp.weixin.qq.com']);
export const ORIGINS = HOSTS.map(h => `https://${h}`);
export const BRIDGE_BASE = '/__local_channels_saver/';
export const isTarget = host => HOSTS.includes(String(host).toLowerCase());
export const LOCAL_ORIGIN = `http://127.0.0.1:${APP_PORT}`;
export const CA_NAME = 'Local Channels Saver';
export const CERT_HOSTS_VERSION = 2;
