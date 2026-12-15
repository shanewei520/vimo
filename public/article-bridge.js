/* Injected only into mp.weixin.qq.com pages by the local ViMo installer proxy. */
(() => {
  'use strict';
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (location.hostname.toLowerCase() !== 'mp.weixin.qq.com') return;
  const parser = window.VimoWechatArticleParser;
  if (!parser) return;
  const config = __LOCAL_ARTICLE_CONFIG__;
  const previous = window.__VIMO_ARTICLE_BRIDGE__;
  if (previous?.revision === config.revision) return;
  previous?.dispose?.();

  const isPlayer = /^\/mp\/readtemplate\/?$/.test(location.pathname) &&
    (new URLSearchParams(location.search).get('t') === 'pages/video_player_tmpl' ||
      new URLSearchParams(location.search).get('action') === 'mpvideo' || Boolean(window.cgiData?.vid));
  const isArticlePage = /^\/(?:s(?:\/|$)|mp\/appmsg\/show\/?$)/.test(location.pathname);
  if (!isPlayer && !isArticlePage) return;
  const timers = [], jobs = new Map(), captured = new Map(), feedsByVideoId = new Map();
  const creating = new Set(), completionWatch = new Set();
  const controls = new Map();
  let disposed = false, updateScheduled = false, observer = null;
  let toastHost = null, toastTimer = null;
  let metadataCache = null, metadataStamp = '', metadataAt = 0;
  let fullscreenStyle = null, fullscreenPatch = null, managedFullscreen = null, fullscreenError = '';

  function clean(value) { return String(value || '').replace(/\s+/g, ' ').trim(); }
  function topWindow() { try { return window.parent && window.parent !== window ? window.parent : window; } catch { return window; } }
  function validVideoId(value) {
    const id = String(value || '');
    return /^wxv_[A-Za-z0-9_-]{6,90}$/.test(id) ? id : '';
  }
  function videoIdFromURL(value) {
    try {
      const url = new URL(value, location.href);
      return validVideoId(url.searchParams.get('vid') || url.searchParams.get('videoId'));
    } catch { return ''; }
  }
  function videoIdFromNode(node) {
    if (!node?.getAttribute) return '';
    for (const name of ['data-key', 'data-mpvid', 'data-vid', 'data-video-id', 'vid']) {
      const id = validVideoId(node.getAttribute(name));
      if (id) return id;
    }
    return '';
  }
  function articleMeta() {
    const top = topWindow(), scope = top.document;
    const title = clean(top.msg_title) || clean(scope?.querySelector('#activity-name')?.textContent) ||
      clean(scope?.querySelector('meta[property="og:title"]')?.content) || clean(scope?.title) || '公众号视频';
    const author = clean(top.nickname) || clean(scope?.querySelector('#js_name')?.textContent) ||
      clean(scope?.querySelector('meta[property="og:article:author"]')?.content) || '';
    return { title: title.slice(0, 300), author: author.slice(0, 100) };
  }
  function sortSpecs(specs) {
    const preference = ['10002', '10102', '10004', '10104'];
    return specs.sort((a, b) => {
      const ai = preference.indexOf(a.fileFormat), bi = preference.indexOf(b.fileFormat);
      return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi) || b.width * b.height - a.width * a.height;
    });
  }
  function videoInfoLists() {
    const top = topWindow(), lists = [];
    for (const scope of [top, window]) {
      for (const name of ['__videoPageInfos', 'videoPageInfos', 'video_page_infos']) {
        try { if (Array.isArray(scope[name])) lists.push(scope[name]); } catch {}
      }
    }
    return lists;
  }
  function structuredVideo(videoId) {
    const info = videoInfoLists().flat().find(item => String(item?.video_id || '') === videoId);
    if (!info) return null;
    const variants = {}, specs = [], seen = new Set();
    for (const item of (Array.isArray(info.mp_video_trans_info) ? info.mp_video_trans_info : []).slice(0, 16)) {
      const url = parser.safeMediaURL(item?.url);
      if (!url) continue;
      const format = String(item.format_id || /\.f(\d{5,8})\.mp4$/i.exec(new URL(url).pathname)?.[1] || '');
      if (!/^\d{5,8}$/.test(format) || seen.has(format)) continue;
      seen.add(format); variants[format] = url;
      const width = Math.max(0, Number(item.width) || 0), height = Math.max(0, Number(item.height) || 0);
      const quality = clean(item.video_quality_wording || item.quality_wording).slice(0, 24);
      specs.push({ fileFormat: format, width, height, label: [quality, width && height ? `${width} × ${height}` : ''].filter(Boolean).join(' · ') || '平台画质' });
    }
    if (!specs.length) return null;
    return { videoId, caption: clean(info.content_noencode || info.content).slice(0, 300), variants, specs: sortSpecs(specs) };
  }
  function parsedVideo(videoId) {
    const top = topWindow(), scripts = [...(top.document?.scripts || [])];
    const stamp = scripts.length + ':' + scripts.reduce((sum, item) => sum + (item.textContent?.length || 0), 0);
    if (!metadataCache || metadataStamp !== stamp || Date.now() - metadataAt > 12000) {
      metadataStamp = stamp; metadataAt = Date.now();
      metadataCache = new Map();
      for (const item of parser.extract(scripts.map(script => script.textContent || '').join('\n/*vimo-article*/\n'))) metadataCache.set(item.videoId, item);
    }
    return metadataCache.get(videoId) || null;
  }
  function fallbackVideo(videoId, element) {
    const target = element || visibleVideo();
    const source = target?.currentSrc || target?.src || '';
    try {
      const url = new URL(source, location.href);
      if (url.hostname.toLowerCase() !== 'mpvideo.qpic.cn' || !/\.mp4$/i.test(url.pathname)) return null;
      url.protocol = 'https:';
      const format = /\.f(\d{5,8})\.mp4$/i.exec(url.pathname)?.[1];
      if (!format) return null;
      return { videoId, caption: '', variants: { [format]: url.href }, specs: [{ fileFormat: format, width: 0, height: 0, label: '当前画质' }] };
    } catch { return null; }
  }
  function buildFeed(videoId, element) {
    if (!videoId) return null;
    const videoInfo = structuredVideo(videoId) || parsedVideo(videoId) || fallbackVideo(videoId, element);
    if (!videoInfo?.specs?.length || !videoInfo.variants || !Object.keys(videoInfo.variants).length) return null;
    const first = videoInfo.specs[0].fileFormat, meta = articleMeta();
    let articleUrl = '';
    try { articleUrl = topWindow().location.href; } catch { articleUrl = document.referrer; }
    return {
      platform: 'wechat_article', articleUrl, videoId,
      title: meta.title, author: meta.author, caption: videoInfo.caption || '',
      url: videoInfo.variants[first], variants: { ...videoInfo.variants },
      specs: videoInfo.specs.map(item => ({ ...item })), key: '', encLimit: 0,
    };
  }
  function knownVideoIds() {
    const ids = new Set(feedsByVideoId.keys());
    for (const list of videoInfoLists()) {
      for (const item of list) {
        const id = validVideoId(item?.video_id);
        if (id) ids.add(id);
      }
    }
    try {
      for (const node of document.querySelectorAll('[data-key],[data-mpvid],[vid]')) {
        const id = videoIdFromNode(node);
        if (id) ids.add(id);
      }
    } catch {}
    return [...ids];
  }
  function allFeeds() {
    const feeds = new Map();
    for (const id of knownVideoIds()) {
      const feed = feedsByVideoId.get(id) || buildFeed(id);
      if (feed) { feeds.set(id, feed); feedsByVideoId.set(id, feed); }
    }
    if (!feeds.size) {
      try {
        for (const root of document.querySelectorAll('.video_iframe[data-mpvid], [data-mpvid].video_iframe')) {
          const videoId = parser.videoIdFromPlayer(root), feed = buildFeed(videoId, root.querySelector?.('video'));
          if (feed) { feeds.set(videoId, feed); feedsByVideoId.set(videoId, feed); }
        }
      } catch {}
    }
    return [...feeds.values()];
  }
  async function request(route, data = {}) {
    const response = await fetch(config.base + route, {
      method: 'POST', credentials: 'omit', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'X-Local-Token': config.token },
      body: JSON.stringify(data),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || '本地下载器未连接，请先启动 ViMo。');
    return result;
  }
  async function capture(feed) {
    const cached = captured.get(feed.videoId);
    if (cached && Date.now() - cached.at < 12000) { feed.id = cached.id; return cached.id; }
    const result = await request('capture', { feeds: [feed], page: location.href });
    const id = result.accepted?.[0];
    if (!id) throw new Error(result.rejected?.[0] || '视频信息尚未识别，请稍后重试');
    feed.id = id; captured.set(feed.videoId, { id, at: Date.now() }); return id;
  }
  function heartbeat(recognized, diagnostics = {}) {
    return request('heartbeat', { page: location.href, recognized, count: captured.size, diagnostics });
  }
  function toastLayer() {
    return document.fullscreenElement || document.webkitFullscreenElement || document.body;
  }
  function relocateToast() {
    if (!toastHost) return;
    const layer = toastLayer();
    if (layer && toastHost.parentElement !== layer) layer.append(toastHost);
  }
  function toast(text) {
    if (!document.body) return;
    clearTimeout(toastTimer);
    const layer = toastLayer();
    if (!toastHost?.isConnected) {
      toastHost = document.createElement('div'); toastHost.id = '__vimo_article_toast';
      toastHost.style.cssText = 'position:fixed;left:50%;bottom:72px;transform:translateX(-50%);z-index:2147483647;pointer-events:none;max-width:calc(100vw - 36px);';
      const shadow = toastHost.attachShadow({ mode: 'open' });
      shadow.innerHTML = '<style>:host{pointer-events:none}span{display:block;box-sizing:border-box;padding:8px 14px;border-radius:8px;background:rgba(32,34,38,.94);color:#fff;box-shadow:0 3px 14px #0003;font:13px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;text-align:center;white-space:normal;overflow-wrap:anywhere}</style><span role="status" aria-live="polite" aria-atomic="true"></span>';
      layer.append(toastHost);
    } else relocateToast();
    toastHost.shadowRoot.querySelector('span').textContent = text;
    toastTimer = setTimeout(() => { toastHost?.remove(); toastHost = null; toastTimer = null; }, 2000);
  }
  function rectScore(element) {
    if (!element?.getBoundingClientRect) return null;
    const rect = element.getBoundingClientRect();
    const width = Math.max(0, Number(rect.width) || 0), height = Math.max(0, Number(rect.height) || 0);
    if (width < 40 || height < 40) return null;
    const vw = Number(innerWidth) || 1000, vh = Number(innerHeight) || 700;
    const left = Math.max(0, Number(rect.left) || 0), top = Math.max(0, Number(rect.top) || 0);
    const right = Math.min(vw, Number(rect.right) || left + width), bottom = Math.min(vh, Number(rect.bottom) || top + height);
    const overlap = Math.max(0, right - left) * Math.max(0, bottom - top);
    return { rect, width, height, overlap, ratio: overlap / Math.max(1, width * height) };
  }
  function visibleVideo() {
    const fullscreen = document.fullscreenElement || document.webkitFullscreenElement;
    if (fullscreen && String(fullscreen.tagName).toLowerCase() === 'video') return fullscreen;
    const videos = [...document.querySelectorAll('video')];
    const scored = videos.map(element => ({ element, score: rectScore(element) })).filter(item => item.score);
    scored.sort((a, b) => Number(!b.element.paused) - Number(!a.element.paused) || b.score.overlap - a.score.overlap || b.score.ratio - a.score.ratio);
    return scored[0]?.element || document.querySelector('video');
  }
  function playerScope(frame) {
    let node = frame?.parentElement || null;
    for (let depth = 0; node && depth < 12; depth++, node = node.parentElement) {
      const tag = String(node.tagName || '').toLowerCase(), className = String(node.className || '');
      if (tag === 'mp-video-player' || /(?:^|\s)(?:mp-video-player|video_iframe|infinity-list__page|page_video_wrapper)(?:\s|$)/.test(className) || videoIdFromNode(node)) return node;
    }
    return null;
  }
  function sourceKey(value) {
    try {
      const url = new URL(value, location.href);
      if (url.hostname.toLowerCase() !== 'mpvideo.qpic.cn') return '';
      return url.pathname.replace(/\.f\d{5,8}\.mp4$/i, '');
    } catch { return ''; }
  }
  function matchFeedBySource(element) {
    const key = sourceKey(element?.currentSrc || element?.src || '');
    if (!key) return '';
    const ids = knownVideoIds();
    const matches = ids.filter(id => {
      const feed = feedsByVideoId.get(id) || buildFeed(id, element);
      if (feed) feedsByVideoId.set(id, feed);
      return Object.values(feed?.variants || {}).some(url => sourceKey(url) === key);
    });
    return matches.length === 1 ? matches[0] : '';
  }
  function frameVideoId(frame, element) {
    const scope = playerScope(frame);
    let node = frame?.parentElement || null;
    for (let depth = 0; node && depth < 12; depth++, node = node.parentElement) {
      const id = videoIdFromNode(node);
      if (id) return id;
    }
    let videoElement = element;
    if (!videoElement && scope?.querySelector) {
      const nested = [...scope.querySelectorAll('video')];
      videoElement = nested.find(item => rectScore(item)) || nested[0] || null;
    }
    const fromVideo = videoIdFromURL(videoElement?.currentSrc || videoElement?.src || '') || videoIdFromNode(videoElement);
    if (fromVideo) return fromVideo;
    const bySource = matchFeedBySource(videoElement) || matchFeedBySource(visibleVideo());
    if (bySource) return bySource;
    if (isPlayer) {
      const params = new URLSearchParams(location.search);
      return validVideoId(window.cgiData?.vid || params.get('vid'));
    }
    const known = knownVideoIds();
    return known.length === 1 ? known[0] : '';
  }
  function allFrames() {
    const frames = new Set();
    try {
      for (const frame of document.querySelectorAll('.video_opr_sns .opr_inner_fr, .video_opr .opr_inner_fr, .opr_inner_fr')) {
        if (!frame || frame.closest?.('#__vimo_article_control')) continue;
        if (!isPlayer && !playerScope(frame)) continue;
        frames.add(frame);
      }
    } catch {}
    return [...frames];
  }
  function nativeRate(frame) {
    try { return frame.querySelector?.('.play_setting_mode') || null; } catch { return null; }
  }
  function ensureControl(frame, videoId, element) {
    let control = controls.get(frame);
    if (control && control.host.isConnected && control.host.parentElement === frame) {
      if (videoId && control.videoId !== videoId) control.videoId = videoId;
      return control;
    }
    control?.host?.remove();
    const knownHosts = new Set([...controls.values()].map(item => item.host));
    for (const stale of document.querySelectorAll('.vimo-article-download')) if (!knownHosts.has(stale)) stale.remove();
    const host = document.createElement('div'); host.id = controls.size ? '__vimo_article_control_' + controls.size : '__vimo_article_control';
    host.className = 'play_setting_mode play_setting_mode__rate vimo-article-download';
    host.setAttribute('role', 'button'); host.setAttribute('tabindex', '0');
    host.setAttribute('aria-label', '下载当前公众号视频');
    host.style.cssText = 'display:inline-block;line-height:24px;white-space:nowrap;text-align:center;flex-shrink:0;cursor:pointer;-webkit-tap-highlight-color:transparent;';
    const rate = nativeRate(frame);
    if (rate?.attributes && typeof rate.attributes[Symbol.iterator] === 'function') {
      for (const attribute of [...rate.attributes]) if (attribute.name.startsWith('data-v-')) host.setAttribute(attribute.name, attribute.value);
    }
    const style = document.createElement('style');
    style.textContent = '.vimo-article-download{font-variant-numeric:tabular-nums}.vimo-article-download .play_setting{display:inline-block;color:inherit!important;font:inherit!important;line-height:inherit!important;text-decoration:none;cursor:pointer;user-select:none;-webkit-user-select:none}.vimo-article-download:active{opacity:.5}.vimo-article-download:focus-visible{outline:2px solid rgba(255,255,255,.9);outline-offset:2px;border-radius:3px}';
    const label = document.createElement('span'); label.className = 'play_setting'; label.textContent = '下载';
    host.append(style, label);
    const fullscreen = frame.querySelector('.screenSize_control,.js_full_screen_control');
    if (fullscreen?.parentElement === frame) frame.insertBefore(host, fullscreen); else frame.append(host);
    control = { frame, host, label, videoId: videoId || frameVideoId(frame, element), element: element || null };
    controls.set(frame, control);
    host.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); startDownload(control); });
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'touchstart']) host.addEventListener(type, event => event.stopPropagation());
    host.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); startDownload(control); }
    });
    renderControl(control, element);
    return control;
  }
  function mount() {
    if (!document.body) return;
    const frames = allFrames(), active = new Set(frames), visible = visibleVideo();
    for (const frame of [...controls.keys()]) {
      if (!active.has(frame) || !controls.get(frame)?.host?.isConnected) {
        controls.get(frame)?.host?.remove(); controls.delete(frame);
      }
    }
    for (const frame of frames) {
      const scope = playerScope(frame);
      let element = null;
      if (visible && scope?.contains?.(visible)) element = visible;
      else if (scope?.querySelector) element = [...scope.querySelectorAll('video')].find(item => rectScore(item)) || scope.querySelector('video');
      if (!element && isPlayer) element = visible;
      const videoId = frameVideoId(frame, element);
      ensureControl(frame, videoId, element);
    }
  }
  function feedFor(control) {
    if (control.videoId) {
      const existing = feedsByVideoId.get(control.videoId) || buildFeed(control.videoId, control.element);
      if (existing) feedsByVideoId.set(control.videoId, existing);
      return existing || null;
    }
    const id = frameVideoId(control.frame, control.element);
    if (!id) return null;
    control.videoId = id;
    return feedFor(control);
  }
  function videoFullscreenContainer(video) {
    let node = video?.parentElement || null, fallback = null;
    for (let depth = 0; node && depth < 12; depth++, node = node.parentElement) {
      const className = String(node.className || '');
      if (/(?:^|\s)(?:js_mpvedio|page_video_wrapper)(?:\s|$)/.test(className)) return node;
      if (!fallback && /(?:^|\s)mp-video-player(?:\s|$)/.test(className)) fallback = node;
    }
    return fallback;
  }
  function ensureFullscreenStyle() {
    if (fullscreenStyle?.isConnected) return;
    fullscreenStyle = document.createElement('style');
    fullscreenStyle.id = '__vimo_article_fullscreen_style';
    fullscreenStyle.textContent = [
      '.vimo-article-fullscreen:fullscreen{position:relative!important;width:100vw!important;height:100vh!important;max-width:none!important;margin:0!important;border-radius:0!important;overflow:hidden!important;background:#000!important}',
      '.vimo-article-fullscreen:fullscreen .js_page_video{position:relative!important;width:100%!important;height:100%!important;max-width:none!important;margin:0!important;transform:none!important;overflow:hidden!important}',
      '.vimo-article-fullscreen:fullscreen .js_inner,.vimo-article-fullscreen:fullscreen .inner,.vimo-article-fullscreen:fullscreen .js_video_poster,.vimo-article-fullscreen:fullscreen .video_poster{width:100%!important;height:100%!important}',
      '.vimo-article-fullscreen:fullscreen video{width:100%!important;height:100%!important;max-width:none!important;object-fit:contain!important;background:#000!important}',
      '.vimo-article-fullscreen:fullscreen .poster_cover{background-size:contain!important}',
      '.vimo-article-fullscreen:fullscreen .video_opr_sns{z-index:40!important}',
      '.vimo-article-fullscreen:fullscreen .video_opr_sns .opr_inner_fr{display:flex!important;align-items:center!important}'
    ].join('\n');
    (document.head || document.documentElement || document.body)?.append(fullscreenStyle);
  }
  function dispatchFullscreenState(video, entering) {
    try {
      video?.dispatchEvent?.(new Event(entering ? 'webkitbeginfullscreen' : 'webkitendfullscreen', { bubbles: true }));
    } catch {}
  }
  function activateManagedFullscreen(wrap, video) {
    ensureFullscreenStyle();
    if (managedFullscreen?.wrap === wrap) {
      managedFullscreen.video = video || managedFullscreen.video;
      return;
    }
    deactivateManagedFullscreen(false);
    try { wrap?.classList?.add?.('vimo-article-fullscreen'); } catch {}
    managedFullscreen = { wrap, video, entered: false, mode: 'container' };
    fullscreenError = '';
  }
  function confirmManagedFullscreen(wrap, video) {
    if (!managedFullscreen || managedFullscreen.wrap !== wrap) activateManagedFullscreen(wrap, video);
    const active = document.fullscreenElement || document.webkitFullscreenElement || null;
    if (active && active !== wrap) return;
    if (!managedFullscreen.entered) {
      managedFullscreen.entered = true;
      dispatchFullscreenState(video || managedFullscreen.video, true);
    }
    relocateToast();
    scheduleTick();
  }
  function deactivateManagedFullscreen(notify) {
    const current = managedFullscreen;
    if (!current) return;
    managedFullscreen = null;
    try { current.wrap?.classList?.remove?.('vimo-article-fullscreen'); } catch {}
    if (notify && current.entered) dispatchFullscreenState(current.video, false);
    scheduleTick();
  }
  function syncManagedFullscreen() {
    const active = document.fullscreenElement || document.webkitFullscreenElement || null;
    if (managedFullscreen) {
      if (active !== managedFullscreen.wrap) deactivateManagedFullscreen(managedFullscreen.entered);
      else confirmManagedFullscreen(managedFullscreen.wrap, managedFullscreen.video);
      relocateToast();
      return;
    }
    if (active && /(?:^|\s)(?:js_mpvedio|page_video_wrapper)(?:\s|$)/.test(String(active.className || ''))) {
      const video = active.querySelector?.('video') || null;
      activateManagedFullscreen(active, video);
      confirmManagedFullscreen(active, video);
    }
    relocateToast();
  }
  function exitManagedFullscreen() {
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    try {
      const result = exit?.call(document);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {}
  }
  function onManagedFullscreenClick(event) {
    if (!managedFullscreen) return;
    const target = event.target;
    if (!target?.closest?.('.js_full_screen_control,.screenSize_control') || target.closest?.('.vimo-article-download')) return;
    event.preventDefault?.(); event.stopPropagation?.(); event.stopImmediatePropagation?.();
    exitManagedFullscreen();
  }
  function installFullscreenBridge() {
    if (isPlayer || typeof window.HTMLVideoElement === 'undefined') return;
    const proto = window.HTMLVideoElement.prototype;
    const original = proto?.requestFullscreen || window.Element?.prototype?.requestFullscreen;
    if (!proto || typeof original !== 'function') return;
    const previous = Object.getOwnPropertyDescriptor(proto, 'requestFullscreen');
    const wrapped = function (...args) {
      const video = this;
      const container = String(video?.tagName || '').toLowerCase() === 'video' ? videoFullscreenContainer(video) : null;
      if (!container || container === video) return original.apply(this, args);
      activateManagedFullscreen(container, video);
      let result;
      try { result = original.call(container, ...args); }
      catch (error) {
        deactivateManagedFullscreen(false); fullscreenError = String(error?.message || error).slice(0, 180);
        return original.apply(video, args);
      }
      if (result && typeof result.then === 'function') {
        return result.then(() => {
          confirmManagedFullscreen(container, video);
        }, error => {
          deactivateManagedFullscreen(false); fullscreenError = String(error?.message || error).slice(0, 180);
          try { return original.apply(video, args); } catch { throw error; }
        });
      }
      confirmManagedFullscreen(container, video);
      return result;
    };
    try {
      Object.defineProperty(proto, 'requestFullscreen', { configurable: true, writable: true, value: wrapped });
      fullscreenPatch = { proto, previous };
    } catch (error) { fullscreenError = String(error?.message || error).slice(0, 180); }
  }
  function jobFor(control, feed) {
    if (feed?.id && jobs.has(feed.id)) return jobs.get(feed.id);
    return [...jobs.values()].find(job => job.platform === 'wechat_article' && job.videoId && job.videoId === control.videoId) || null;
  }
  function setCaption(control, text, title) {
    if (control.label.textContent !== text) control.label.textContent = text;
    if (title && control.host.title !== title) control.host.title = title;
  }
  function renderControl(control, element) {
    if (element) control.element = element;
    if (!control.host?.isConnected) return;
    const feed = feedFor(control), pending = Boolean(control.videoId && creating.has(control.videoId)), job = jobFor(control, feed);
    if (pending) { setCaption(control, '等待', '正在加入下载…'); control.host.setAttribute('aria-busy', 'true'); return; }
    if (job?.status === 'done' && job.exists !== false) { setCaption(control, '完成', `已保存：${job.filename || '公众号视频'}`); control.host.setAttribute('aria-label', '这个公众号视频已下载'); control.host.setAttribute('aria-busy', 'false'); return; }
    if (job && ['queued', 'downloading'].includes(job.status)) {
      const progress = job.total ? `${Math.min(99, Math.round(job.bytes / job.total * 100))}%` : job.status === 'queued' ? '等待' : '准备';
      setCaption(control, progress, `后台下载 ${progress}，可以继续浏览文章`); control.host.setAttribute('aria-label', `公众号视频下载进度 ${progress}`); control.host.setAttribute('aria-busy', 'true'); return;
    }
    if (job?.status === 'failed') { setCaption(control, '重试', job.error || '下载未完成，点击重试'); control.host.setAttribute('aria-label', '重新下载当前公众号视频'); control.host.setAttribute('aria-busy', 'false'); return; }
    setCaption(control, '下载', feed ? `下载：${feed.title}（${feed.specs?.[0]?.label || '最佳画质'}）` : '正在识别公众号视频…');
    control.host.setAttribute('aria-label', feed ? '下载当前公众号视频' : '正在识别当前公众号视频'); control.host.setAttribute('aria-busy', 'false');
  }
  function renderControls() {
    for (const control of controls.values()) renderControl(control);
  }
  async function startDownload(control) {
    const feed = feedFor(control);
    if (!feed) { toast('还没有识别到视频地址，请稍后重试'); return; }
    if (creating.has(feed.videoId)) { toast('正在加入下载，请稍候'); return; }
    const existing = jobFor(control, feed);
    if (existing && ['queued', 'downloading'].includes(existing.status)) { toast('正在后台下载，可继续浏览文章'); return; }
    if (existing?.status === 'done' && existing.exists !== false) { toast('这个视频已经下载过，可在后台查看'); return; }
    creating.add(feed.videoId); renderControls();
    try {
      const id = await capture(feed);
      const job = await request('download', { id, quality: '' });
      jobs.set(id, job);
      if (job.status !== 'done') completionWatch.add(id);
      toast(job.status === 'done' ? '这个视频已经下载过，可在后台查看' : '已开始下载，可以继续浏览文章');
      await pollJobs(true);
    } catch (error) { toast(error.message || '下载未能开始，请重试'); }
    finally { creating.delete(feed.videoId); renderControls(); }
  }
  let polling = false, lastPoll = 0;
  async function pollJobs(force = false) {
    if (polling || (!force && Date.now() - lastPoll < 1000)) return;
    polling = true;
    try {
      const result = await request('jobs', {});
      for (const job of result.jobs || []) {
        if (job.platform !== 'wechat_article') continue;
        jobs.set(job.feedId, job);
        if (completionWatch.has(job.feedId)) {
          completionWatch.delete(job.feedId);
          if (job.status === 'done') toast('视频已保存到公众号视频文件夹');
        }
      }
      lastPoll = Date.now(); renderControls();
    } catch { lastPoll = Date.now(); }
    finally { polling = false; }
  }
  function bustFrames() {
    if (isPlayer) return;
    for (const frame of document.querySelectorAll('iframe[data-mpvid], iframe.video_iframe')) {
      const source = frame.getAttribute('data-src') || frame.getAttribute('src') || '';
      if (!/\/mp\/readtemplate\?/.test(source) || frame.dataset.vimoFresh === '1') continue;
      try {
        const url = new URL(source, location.href);
        if (!url.searchParams.has('_vimo')) url.searchParams.set('_vimo', '1');
        frame.setAttribute('data-src', url.href);
        if (frame.getAttribute('src')) frame.setAttribute('src', url.href);
        frame.dataset.vimoFresh = '1';
      } catch {}
    }
  }
  async function sync() {
    if (!isPlayer) bustFrames();
    const feeds = allFeeds();
    for (const feed of feeds) { try { await capture(feed); } catch {} }
    const element = visibleVideo(), activeVideoId = frameVideoId(null, element) || feeds[0]?.videoId || '';
    const activeFeed = feedsByVideoId.get(activeVideoId) || feeds.find(feed => feed.videoId === activeVideoId) || null;
    if (activeFeed && !activeFeed.id) { try { await capture(activeFeed); } catch {} }
    const playing = Boolean(element && !element.paused && !element.ended && element.currentTime >= .25 && document.visibilityState !== 'hidden');
    const mounted = [...controls.values()].filter(control => control.host?.isConnected);
    const diagnostics = {
      mode: isPlayer ? 'article-player' : 'article-inline',
      controlMounted: mounted.length > 0,
      mountedCount: mounted.length,
      frameCount: allFrames().length,
      videoCount: document.querySelectorAll('video').length,
      videoId: activeVideoId,
      recognized: Boolean(activeFeed || feeds.length),
      viewedIds: playing && activeFeed?.id ? [activeFeed.id] : [],
      fullscreen: { managed: Boolean(managedFullscreen), native: Boolean(document.fullscreenElement || document.webkitFullscreenElement), error: fullscreenError },
      buttons: mounted.slice(0, 12).map(control => ({ videoId: control.videoId, text: control.label.textContent, rect: control.host.getBoundingClientRect?.().toJSON?.() || null })),
    };
    try { const status = await heartbeat(Boolean(feeds.length), diagnostics); if (status.revision && config.revision && status.revision !== config.revision && isPlayer) location.reload(); } catch {}
  }
  function tick() {
    if (disposed || document.readyState === 'loading') return;
    mount(); renderControls();
  }
  function scheduleTick() {
    if (disposed || updateScheduled) return;
    updateScheduled = true;
    Promise.resolve().then(() => { updateScheduled = false; if (!disposed) tick(); });
  }
  timers.push(setInterval(tick, 1000));
  timers.push(setInterval(() => pollJobs().catch(() => {}), 1000));
  timers.push(setInterval(() => sync().catch(() => {}), 5000));
  window.addEventListener('resize', scheduleTick);
  window.addEventListener('scroll', scheduleTick, { passive: true });
  document.addEventListener('fullscreenchange', syncManagedFullscreen);
  document.addEventListener('webkitfullscreenchange', syncManagedFullscreen);
  document.addEventListener('click', onManagedFullscreenClick, true);
  if (typeof MutationObserver === 'function' && document.documentElement) {
    observer = new MutationObserver(records => {
      if (disposed) return;
      const changed = records.some(record => [...record.addedNodes].some(node => node.nodeType === 1 &&
        (node.matches?.('.opr_inner_fr,.mp-video-player,.video_iframe,[data-mpvid],[data-key],video') || node.querySelector?.('.opr_inner_fr,.mp-video-player,.video_iframe,[data-mpvid],[data-key],video'))));
      if (changed) scheduleTick();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }
  window.__VIMO_ARTICLE_BRIDGE__ = {
    revision: config.revision,
    dispose() {
      disposed = true; observer?.disconnect(); for (const timer of timers) clearInterval(timer);
      clearTimeout(toastTimer); toastHost?.remove();
      for (const control of controls.values()) control.host?.remove(); controls.clear();
      deactivateManagedFullscreen(false);
      if (fullscreenPatch) {
        try {
          if (fullscreenPatch.previous) Object.defineProperty(fullscreenPatch.proto, 'requestFullscreen', fullscreenPatch.previous);
          else delete fullscreenPatch.proto.requestFullscreen;
        } catch {}
        fullscreenPatch = null;
      }
      fullscreenStyle?.remove?.(); fullscreenStyle = null;
      window.removeEventListener('resize', scheduleTick); window.removeEventListener('scroll', scheduleTick);
      document.removeEventListener('fullscreenchange', syncManagedFullscreen); document.removeEventListener('webkitfullscreenchange', syncManagedFullscreen);
      document.removeEventListener('click', onManagedFullscreenClick, true);
    },
    tick, pollJobs, sync,
  };
  installFullscreenBridge();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', tick, { once: true }); else tick();
  sync().catch(() => {});
  pollJobs(true).catch(() => {});
})();
