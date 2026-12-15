/* Native-looking download control for Official Account videos opened in Chrome / Edge. */
(() => {
  const parser = globalThis.VimoWechatArticleParser;
  if (!parser || !/^\/mp\/readtemplate\/?$/.test(location.pathname)) return;
  const params = new URLSearchParams(location.search);
  if (params.get('t') !== 'pages/video_player_tmpl' && params.get('action') !== 'mpvideo') return;
  const videoId = String(params.get('vid') || '');
  if (!/^wxv_[A-Za-z0-9_-]{6,90}$/.test(videoId)) return;

  let feed = null, host = null, caption = null, feedId = '', creating = false;
  let jobs = new Map(), toastHost = null, toastTimer = null, metadataCache = null, metadataStamp = '';
  async function send(type, data = {}) {
    const response = await chrome.runtime.sendMessage({ type, ...data });
    if (!response?.ok) throw new Error(response?.error || 'ViMo 尚未连接，请刷新后台后重试');
    return response.data;
  }
  function clean(value) { return String(value || '').replace(/\s+/g, ' ').trim(); }
  function parentDocument() { try { return window.parent !== window ? window.parent.document : null; } catch { return null; } }
  function articleUrl() {
    let value='';
    try { value=window.parent.location.href; } catch { value=document.referrer; }
    try {
      const url=new URL(value);
      if(url.protocol==='https:'&&url.hostname.toLowerCase()==='mp.weixin.qq.com'&&
        (/^\/s(?:\/|$)/.test(url.pathname)||/^\/mp\/appmsg\/show\/?$/.test(url.pathname)))return url.href;
    } catch {}
    return '';
  }
  function pageMeta() {
    const scope = parentDocument() || document;
    return {
      title: (clean(scope.querySelector('#activity-name')?.textContent) || clean(scope.querySelector('meta[property="og:title"]')?.content) || '公众号视频').slice(0, 300),
      author: (clean(scope.querySelector('#js_name')?.textContent) || clean(scope.querySelector('meta[property="og:article:author"]')?.content) || '').slice(0, 100),
    };
  }
  function parsedMetadata() {
    const scope = parentDocument(); if (!scope) return null;
    const scripts = [...scope.scripts];
    const stamp = scripts.length + ':' + scripts.reduce((sum, item) => sum + (item.textContent?.length || 0), 0);
    if (!metadataCache || metadataStamp !== stamp) {
      metadataStamp = stamp; metadataCache = new Map();
      for (const item of parser.extract(scripts.map(script => script.textContent || '').join('\n/*vimo-article*/\n'))) metadataCache.set(item.videoId, item);
    }
    return metadataCache.get(videoId) || null;
  }
  function fallbackMetadata() {
    const video = document.querySelector('video'), source = video?.currentSrc || video?.src || '';
    try {
      const url = new URL(source, location.href); if (url.hostname.toLowerCase() !== 'mpvideo.qpic.cn' || !/\.mp4$/i.test(url.pathname)) return null;
      url.protocol = 'https:';
      const format = /\.f(\d{5,8})\.mp4$/i.exec(url.pathname)?.[1]; if (!format) return null;
      return { videoId, caption: '', variants: { [format]: url.href }, specs: [{ fileFormat: format, width: 0, height: 0, label: '当前画质' }] };
    } catch { return null; }
  }
  function buildFeed() {
    const data = parsedMetadata() || fallbackMetadata(); if (!data?.specs?.length) return null;
    const parentArticle=articleUrl(), meta = pageMeta(), first = data.specs[0].fileFormat, url = data.variants?.[first]; if (!url || !parentArticle) return null;
    return { platform: 'wechat_article', articleUrl: parentArticle, videoId, title: meta.title, author: meta.author, caption: data.caption || '', url,
      variants: { ...data.variants }, specs: data.specs.map(item => ({ ...item })), key: '', encLimit: 0 };
  }
  function toast(text) {
    if (!document.body) return; clearTimeout(toastTimer);
    if (!toastHost?.isConnected) {
      toastHost = document.createElement('div'); toastHost.id = 'vimo-article-toast';
      toastHost.style.cssText = 'position:fixed;left:50%;bottom:72px;transform:translateX(-50%);z-index:2147483647;pointer-events:none;max-width:calc(100vw - 36px);';
      const shadow = toastHost.attachShadow({ mode: 'open' });
      shadow.innerHTML = '<style>:host{pointer-events:none}span{display:block;box-sizing:border-box;padding:8px 14px;border-radius:8px;background:rgba(32,34,38,.94);color:#fff;box-shadow:0 3px 14px #0003;font:13px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;text-align:center;white-space:normal;overflow-wrap:anywhere}</style><span role="status" aria-live="polite" aria-atomic="true"></span>';
      document.body.append(toastHost);
    }
    toastHost.shadowRoot.querySelector('span').textContent = text;
    toastTimer = setTimeout(() => { toastHost?.remove(); toastHost = null; toastTimer = null; }, 2000);
  }
  function currentJob() { return feedId ? jobs.get(feedId) || [...jobs.values()].find(job => job.videoId === videoId) || null : [...jobs.values()].find(job => job.videoId === videoId) || null; }
  function setCaption(text, title) { if (caption && caption.textContent !== text) caption.textContent = text; if (host && title) host.title = title; }
  function render() {
    if (!host?.isConnected) return;
    const job = currentJob();
    if (creating) { setCaption('等待', '正在加入下载…'); host.setAttribute('aria-busy', 'true'); return; }
    if (job?.status === 'done' && job.exists !== false) { setCaption('完成', `已保存：${job.filename || '公众号视频'}`); host.setAttribute('aria-label', '这个公众号视频已下载'); return; }
    if (job && ['queued', 'downloading'].includes(job.status)) {
      const progress = job.total ? `${Math.min(99, Math.round(job.bytes / job.total * 100))}%` : job.status === 'queued' ? '等待' : '准备';
      setCaption(progress, `后台下载 ${progress}`); host.setAttribute('aria-label', `公众号视频下载进度 ${progress}`); return;
    }
    if (job?.status === 'failed') { setCaption('重试', job.error || '下载未完成，点击重试'); return; }
    setCaption('下载', feed ? `下载：${feed.title}（${feed.specs?.[0]?.label || '最佳画质'}）` : '正在识别公众号视频…');
  }
  function mount() {
    const frame = document.querySelector('.video_opr .opr_inner_fr') || document.querySelector('.opr_inner_fr'); if (!frame) return;
    if (host?.isConnected && host.parentElement === frame) return;
    host?.remove(); document.getElementById('vimo-article-control')?.remove();
    host = document.createElement('div'); host.id = 'vimo-article-control'; host.className = 'play_setting_mode play_setting_mode__rate vimo-article-download';
    host.setAttribute('role', 'button'); host.setAttribute('tabindex', '0'); host.style.cssText = 'display:inline-block;line-height:24px;white-space:nowrap;text-align:center;flex-shrink:0;cursor:pointer;-webkit-tap-highlight-color:transparent;font-variant-numeric:tabular-nums;';
    const style = document.createElement('style'); style.textContent = `.vimo-article-download .play_setting{display:block;color:inherit!important;text-decoration:none;cursor:pointer;user-select:none}.vimo-article-download:active{opacity:.5}.vimo-article-download:focus-visible{outline:2px solid rgba(255,255,255,.9);outline-offset:2px;border-radius:3px}`;
    caption = document.createElement('span'); caption.className = 'play_setting'; caption.textContent = '下载'; host.append(style, caption);
    const fullscreen = frame.querySelector('.screenSize_control,.js_full_screen_control');
    if (fullscreen?.parentElement === frame) frame.insertBefore(host, fullscreen); else frame.append(host);
    host.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); startDownload(); });
    host.addEventListener('pointerdown', event => event.stopPropagation());
    host.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); startDownload(); } });
    render();
  }
  async function capture() {
    feed = buildFeed(); if (!feed) return '';
    if (feedId) return feedId;
    const result = await send('ARTICLE_CAPTURE', { feed });
    feedId = result.id; return feedId;
  }
  async function startDownload() {
    if (creating) return;
    const existing = currentJob();
    if (existing && ['queued', 'downloading'].includes(existing.status)) { toast('正在后台下载，可继续浏览文章'); return; }
    if (existing?.status === 'done' && existing.exists !== false) { toast('这个视频已经下载过，可在后台查看'); return; }
    creating = true; render();
    try {
      const id = await capture(); if (!id) throw new Error('尚未取得视频地址，请稍后重试');
      const job = await send('ARTICLE_DOWNLOAD', { feed: { ...feed, id }, quality: '' });
      jobs.set(job.feedId, job); toast(job.status === 'done' ? '这个视频已经下载过，可在后台查看' : '已开始下载，可以继续浏览文章'); await poll();
    } catch (error) { toast(error.message || '下载未能开始，请重试'); }
    finally { creating = false; render(); }
  }
  let polling = false;
  async function poll() {
    if (polling) return; polling = true;
    try {
      const state = await send('STATUS'); const old = currentJob();
      for (const job of state?.jobs || []) if (job.platform === 'wechat_article') jobs.set(job.feedId, job);
      const next = currentJob(); if (next?.status === 'done' && old?.status !== 'done') toast('视频已保存到公众号视频文件夹');
      render();
    } catch {} finally { polling = false; }
  }
  function tick() { mount(); if (!feed) feed = buildFeed(); render(); }
  const timer = setInterval(tick, 1000), pollTimer = setInterval(poll, 2000);
  window.addEventListener('resize', tick); document.addEventListener('fullscreenchange', tick);
  if (typeof MutationObserver === 'function' && document.documentElement) {
    let scheduled = false; const observer = new MutationObserver(records => {
      if (scheduled) return; const changed = records.some(record => [...record.addedNodes].some(node => node.nodeType === 1 && (node.matches?.('.opr_inner_fr,video') || node.querySelector?.('.opr_inner_fr,video'))));
      if (!changed) return; scheduled = true; Promise.resolve().then(() => { scheduled = false; tick(); });
    }); observer.observe(document.documentElement, { childList: true, subtree: true });
  }
  window.VimoWechatArticle = { tick, poll, get feed() { return feed; }, get host() { return host; }, dispose() { clearInterval(timer); clearInterval(pollTimer); clearTimeout(toastTimer); toastHost?.remove(); host?.remove(); } };
  tick(); capture().then(id => { if (id) feedId = id; }).catch(() => {}); poll();
})();
