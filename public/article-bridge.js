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
  const timers = [], jobs = new Map(), captured = new Map();
  let disposed = false, updateScheduled = false, observer = null;
  let host = null, button = null, caption = null, toastHost = null, toastTimer = null;
  let currentFeed = null, activeVideoId = '', currentServerId = '', creating = false;
  let lastJobState = '', completionNotice = false, metadataCache = null, metadataStamp = '', metadataAt = 0;
  let video = null, lastDraw = 0;

  function clean(value) { return String(value || '').replace(/\s+/g, ' ').trim(); }
  function topWindow() { try { return window.parent && window.parent !== window ? window.parent : window; } catch { return window; } }
  function currentVideoId() {
    if (!isPlayer) return '';
    const params = new URLSearchParams(location.search);
    return String(window.cgiData?.vid || params.get('vid') || '');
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
  function structuredVideo(videoId) {
    const top = topWindow();
    const lists = [];
    for (const scope of [top, window]) {
      for (const name of ['__videoPageInfos', 'videoPageInfos', 'video_page_infos']) {
        try { if (Array.isArray(scope[name])) lists.push(scope[name]); } catch {}
      }
    }
    const info = lists.flat().find(item => String(item?.video_id || '') === videoId);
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
  function fallbackVideo(videoId) {
    const element = visibleVideo();
    const source = element?.currentSrc || element?.src || '';
    try {
      const url = new URL(source, location.href);
      if (url.hostname.toLowerCase() !== 'mpvideo.qpic.cn' || !/\.mp4$/i.test(url.pathname)) return null;
      url.protocol = 'https:';
      const format = /\.f(\d{5,8})\.mp4$/i.exec(url.pathname)?.[1];
      if (!format) return null;
      return { videoId, caption: '', variants: { [format]: url.href }, specs: [{ fileFormat: format, width: 0, height: 0, label: '当前画质' }] };
    } catch { return null; }
  }
  function buildFeed(videoId) {
    if (!videoId) return null;
    const videoInfo = structuredVideo(videoId) || parsedVideo(videoId) || fallbackVideo(videoId);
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
  function allFeeds() {
    const top = topWindow(), feeds = new Map();
    for (const scope of [top, window]) {
      for (const name of ['__videoPageInfos', 'videoPageInfos', 'video_page_infos']) {
        try {
          for (const item of (Array.isArray(scope[name]) ? scope[name] : [])) {
            const videoId = String(item?.video_id || '');
            if (/^wxv_[A-Za-z0-9_-]{6,90}$/.test(videoId)) {
              const feed = buildFeed(videoId);
              if (feed) feeds.set(videoId, feed);
            }
          }
        } catch {}
      }
    }
    if (!feeds.size) {
      try {
        for (const root of document.querySelectorAll('.video_iframe[data-mpvid], [data-mpvid].video_iframe')) {
          const videoId = parser.videoIdFromPlayer(root), feed = buildFeed(videoId);
          if (feed) feeds.set(videoId, feed);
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
  function toast(text) {
    if (!document.body) return;
    clearTimeout(toastTimer);
    if (!toastHost?.isConnected) {
      toastHost = document.createElement('div'); toastHost.id = '__vimo_article_toast';
      toastHost.style.cssText = 'position:fixed;left:50%;bottom:72px;transform:translateX(-50%);z-index:2147483647;pointer-events:none;max-width:calc(100vw - 36px);';
      const shadow = toastHost.attachShadow({ mode: 'open' });
      shadow.innerHTML = '<style>:host{pointer-events:none}span{display:block;box-sizing:border-box;padding:8px 14px;border-radius:8px;background:rgba(32,34,38,.94);color:#fff;box-shadow:0 3px 14px #0003;font:13px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;text-align:center;white-space:normal;overflow-wrap:anywhere}</style><span role="status" aria-live="polite" aria-atomic="true"></span>';
      document.body.append(toastHost);
    }
    toastHost.shadowRoot.querySelector('span').textContent = text;
    toastTimer = setTimeout(() => { toastHost?.remove(); toastHost = null; toastTimer = null; }, 2000);
  }
  function visibleVideo() {
    return [...document.querySelectorAll('video')].find(element => {
      const rect = element.getBoundingClientRect();
      return rect.width > 40 && rect.height > 40;
    }) || document.querySelector('video');
  }
  function mount() {
    if (!isPlayer || !document.body) return;
    const frame = document.querySelector('.video_opr .opr_inner_fr') || document.querySelector('.opr_inner_fr');
    if (!frame) return;
    if (host?.isConnected && host.parentElement === frame) return;
    host?.remove();
    document.getElementById('__vimo_article_control')?.remove();
    host = document.createElement('div'); host.id = '__vimo_article_control';
    host.className = 'play_setting_mode play_setting_mode__rate vimo-article-download';
    host.setAttribute('role', 'button'); host.setAttribute('tabindex', '0');
    host.setAttribute('aria-label', '下载当前公众号视频');
    host.style.cssText = 'display:inline-block;line-height:24px;white-space:nowrap;text-align:center;flex-shrink:0;cursor:pointer;-webkit-tap-highlight-color:transparent;';
    const style = document.createElement('style');
    style.textContent = `.vimo-article-download{font-variant-numeric:tabular-nums}.vimo-article-download .play_setting{display:block;color:inherit!important;text-decoration:none;cursor:pointer;user-select:none;-webkit-user-select:none}.vimo-article-download:active{opacity:.5}.vimo-article-download:focus-visible{outline:2px solid rgba(255,255,255,.9);outline-offset:2px;border-radius:3px}`;
    const label = document.createElement('span'); label.className = 'play_setting'; label.textContent = '下载';
    host.append(style, label);
    const fullscreen = frame.querySelector('.screenSize_control,.js_full_screen_control');
    if (fullscreen?.parentElement === frame) frame.insertBefore(host, fullscreen); else frame.append(host);
    button = host; caption = label;
    host.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); startDownload(); });
    host.addEventListener('pointerdown', event => event.stopPropagation());
    host.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); startDownload(); }
    });
    renderButton();
  }
  function currentJob() {
    if (currentFeed?.id) {
      const byFeed = jobs.get(currentFeed.id); if (byFeed) return byFeed;
    }
    return [...jobs.values()].find(job => job.videoId && job.videoId === activeVideoId) || null;
  }
  function setCaption(text, title) {
    if (!caption) return;
    if (caption.textContent !== text) caption.textContent = text;
    if (host && title && host.title !== title) host.title = title;
  }
  function renderButton() {
    if (!host?.isConnected) return;
    const job = currentJob();
    if (creating) { setCaption('等待', '正在加入下载…'); host.setAttribute('aria-busy', 'true'); return; }
    if (job?.status === 'done' && job.exists !== false) { setCaption('完成', `已保存：${job.filename || '公众号视频'}`); host.setAttribute('aria-label', '这个公众号视频已下载'); host.setAttribute('aria-busy', 'false'); return; }
    if (job && ['queued', 'downloading'].includes(job.status)) {
      const progress = job.total ? `${Math.min(99, Math.round(job.bytes / job.total * 100))}%` : job.status === 'queued' ? '等待' : '准备';
      setCaption(progress, `后台下载 ${progress}，可以继续浏览文章`); host.setAttribute('aria-label', `公众号视频下载进度 ${progress}`); host.setAttribute('aria-busy', 'true'); return;
    }
    if (job?.status === 'failed') { setCaption('重试', job.error || '下载未完成，点击重试'); host.setAttribute('aria-label', '重新下载当前公众号视频'); host.setAttribute('aria-busy', 'false'); return; }
    setCaption('下载', currentFeed ? `下载：${currentFeed.title}（${currentFeed.specs?.[0]?.label || '最佳画质'}）` : '正在识别公众号视频…');
    host.setAttribute('aria-label', currentFeed ? '下载当前公众号视频' : '正在识别当前公众号视频'); host.setAttribute('aria-busy', 'false');
  }
  async function startDownload() {
    if (creating || !isPlayer) return;
    const videoId = currentVideoId(), feed = currentFeed || buildFeed(videoId);
    if (!feed) { toast('还没有识别到视频地址，请稍后重试'); return; }
    const existing = currentJob();
    if (existing && ['queued', 'downloading'].includes(existing.status)) { toast('正在后台下载，可继续浏览文章'); return; }
    if (existing?.status === 'done' && existing.exists !== false) { toast('这个视频已经下载过，可在后台查看'); return; }
    creating = true; renderButton();
    try {
      const id = await capture(feed); currentFeed = feed; currentServerId = id;
      const job = await request('download', { id, quality: '' });
      jobs.set(id, job); lastJobState = job.status;
      completionNotice = job.status !== 'done';
      toast(job.status === 'done' ? '这个视频已经下载过，可在后台查看' : '已开始下载，可以继续浏览文章');
      await pollJobs();
    } catch (error) { toast(error.message || '下载未能开始，请重试'); }
    finally { creating = false; renderButton(); }
  }
  let polling = false, lastPoll = 0;
  async function pollJobs(force = false) {
    if (polling || (!force && Date.now() - lastPoll < 1000)) return;
    polling = true;
    try {
      const result = await request('jobs', {});
      const oldState = lastJobState;
      for (const job of result.jobs || []) if (job.platform === 'wechat_article') jobs.set(job.feedId, job);
      const job = currentJob();
      if (job && job.status === 'done' && oldState !== 'done' && completionNotice) { completionNotice = false; toast('视频已保存到公众号视频文件夹'); }
      if (job) lastJobState = job.status;
      lastPoll = Date.now(); renderButton();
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
    if (isPlayer) {
      activeVideoId = currentVideoId();
      currentFeed = buildFeed(activeVideoId) || currentFeed;
      if (currentFeed) {
        try { currentServerId = await capture(currentFeed); } catch {}
      }
      const element = visibleVideo();
      const playing = Boolean(element && !element.paused && !element.ended && element.currentTime >= .25 && document.visibilityState !== 'hidden');
      const diagnostics = { mode: 'article-player', videoId: activeVideoId, mounted: Boolean(host?.isConnected), recognized: Boolean(currentFeed), viewedIds: playing && currentServerId ? [currentServerId] : [] };
      try { const status = await heartbeat(Boolean(currentFeed), diagnostics); if (status.revision && config.revision && status.revision !== config.revision) location.reload(); } catch {}
    } else {
      bustFrames();
      const feeds = allFeeds();
      for (const feed of feeds) { try { await capture(feed); } catch {} }
      const diagnostics = { mode: 'article', feeds: feeds.length, playerFrames: document.querySelectorAll('iframe[data-mpvid]').length };
      try { await heartbeat(Boolean(feeds.length), diagnostics); } catch {}
    }
  }
  function tick() {
    if (disposed) return;
    if (isPlayer) { mount(); renderButton(); }
    else if (document.readyState !== 'loading') bustFrames();
  }
  timers.push(setInterval(tick, 1000));
  timers.push(setInterval(() => pollJobs().catch(() => {}), 1000));
  timers.push(setInterval(() => sync().catch(() => {}), 5000));
  window.addEventListener('resize', tick);
  document.addEventListener('fullscreenchange', tick);
  if (typeof MutationObserver === 'function' && document.documentElement) {
    observer = new MutationObserver(records => {
      if (disposed || updateScheduled) return;
      const changed = records.some(record => [...record.addedNodes].some(node => node.nodeType === 1 &&
        (node.matches?.('.opr_inner_fr,.video_iframe,[data-mpvid],video') || node.querySelector?.('.opr_inner_fr,.video_iframe,[data-mpvid],video'))));
      if (!changed) return;
      updateScheduled = true;
      Promise.resolve().then(() => { updateScheduled = false; if (!disposed) tick(); });
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }
  window.__VIMO_ARTICLE_BRIDGE__ = {
    revision: config.revision,
    dispose() {
      disposed = true; observer?.disconnect(); for (const timer of timers) clearInterval(timer);
      clearTimeout(toastTimer); toastHost?.remove(); host?.remove();
      window.removeEventListener('resize', tick); document.removeEventListener('fullscreenchange', tick);
    },
    tick, pollJobs, sync,
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', tick, { once: true }); else tick();
  sync().catch(() => {});
  pollJobs(true).catch(() => {});
})();
