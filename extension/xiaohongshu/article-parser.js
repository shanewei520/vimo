/* Parse only the current article's embedded, already-public video metadata. */
(() => {
  if (globalThis.VimoWechatArticleParser) return;
  const ARTICLE_HOST = 'mp.weixin.qq.com';
  const VIDEO_ID = /^wxv_[A-Za-z0-9_-]{6,90}$/;
  const FORMAT_ID = /^\d{5,8}$/;

  function decodeText(value) {
    return String(value || '')
      .replace(/\\x([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
      .replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
      .replace(/\\\//g, '/')
      .replace(/\\'/g, "'")
      .replace(/\\"/g, '"')
      .replace(/&amp;/gi, '&')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
      .replace(/&#(\d+);/g, (_, digits) => String.fromCodePoint(Number(digits)));
  }

  function safeMediaURL(raw) {
    try {
      let value = decodeText(raw).trim();
      if (value.startsWith('//')) value = 'https:' + value;
      const url = new URL(value);
      if (url.protocol === 'http:') url.protocol = 'https:';
      if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'mpvideo.qpic.cn' ||
          url.username || url.password || (url.port && url.port !== '443') ||
          !/\.mp4$/i.test(url.pathname) || /\.m3u8(?:\?|$)/i.test(url.href)) return null;
      return url.href;
    } catch { return null; }
  }

  function field(block, names) {
    for (const name of names) {
      const match = new RegExp(`(?:^|[,{\\s])${name}\\s*:\\s*(['"])([\\s\\S]*?)\\1`).exec(block);
      if (match) return decodeText(match[2]);
    }
    return '';
  }

  function bracketArray(text, start) {
    const open = text.indexOf('[', start);
    if (open < 0) return null;
    let depth = 0, quote = '', escaped = false;
    for (let index = open; index < text.length; index++) {
      const char = text[index];
      if (quote) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === quote) quote = '';
        continue;
      }
      if (char === "'" || char === '"' || char === '`') { quote = char; continue; }
      if (char === '[') depth++;
      else if (char === ']' && --depth === 0) return text.slice(open, index + 1);
    }
    return null;
  }

  function parseVariants(info) {
    const variants = {}, specs = [], seen = new Set();
    const starts = [...info.matchAll(/format_id\s*:\s*['"]?(\d{5,8})['"]?/g)];
    for (let index = 0; index < starts.length; index++) {
      const format = starts[index][1];
      const end = starts[index + 1]?.index ?? info.length;
      const block = info.slice(starts[index].index, end);
      if (seen.has(format) || !FORMAT_ID.test(format)) continue;
      const rawURL = /\burl\s*:\s*\(?\s*(['"])([\s\S]*?)\1/.exec(block)?.[2];
      const url = safeMediaURL(rawURL);
      if (!url) continue;
      seen.add(format); variants[format] = url;
      const width = Math.max(0, Number(field(block, ['width'])) || 0);
      const height = Math.max(0, Number(field(block, ['height'])) || 0);
      const quality = field(block, ['video_quality_wording', 'quality_wording']).slice(0, 24);
      const dimensions = width && height ? `${width} × ${height}` : '';
      specs.push({ fileFormat: format, width, height, label: [quality, dimensions].filter(Boolean).join(' · ') || '平台画质' });
    }
    const preference = ['10002', '10102', '10004', '10104'];
    specs.sort((a, b) => {
      const ai = preference.indexOf(a.fileFormat), bi = preference.indexOf(b.fileFormat);
      return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi) || b.width * b.height - a.width * a.height;
    });
    return { variants, specs };
  }

  function extract(text) {
    const source = String(text || '');
    const occurrences = [...source.matchAll(/\bvideo_id\s*:\s*['"](wxv_[A-Za-z0-9_-]{6,90})['"]/g)];
    const videos = [], seen = new Set();
    for (let index = 0; index < occurrences.length; index++) {
      const videoId = occurrences[index][1];
      if (!VIDEO_ID.test(videoId) || seen.has(videoId)) continue;
      const start = occurrences[index].index;
      const end = occurrences[index + 1]?.index ?? source.length;
      const block = source.slice(start, Math.min(end, start + 50000));
      const infoAt = block.search(/mp_video_trans_info\s*:/);
      if (infoAt < 0) continue;
      const array = bracketArray(block, infoAt);
      if (!array) continue;
      const parsed = parseVariants(array);
      if (!parsed.specs.length) continue;
      const caption = (field(block, ['content_noencode', 'content']) || field(block.slice(infoAt + array.length), ['content_noencode', 'content'])).replace(/\s+/g, ' ').trim().slice(0, 300);
      seen.add(videoId);
      videos.push({ videoId, caption, variants: parsed.variants, specs: parsed.specs });
    }
    return videos;
  }

  function videoIdFromPlayer(root) {
    const value = root?.dataset?.mpvid || root?.getAttribute?.('data-mpvid') || root?.getAttribute?.('vid') || '';
    if (VIDEO_ID.test(value)) return value;
    const id = String(root?.id || '');
    const match = /wxv_[A-Za-z0-9_-]{6,90}/.exec(id);
    return match?.[0] || '';
  }

  function fallbackFeed(root, video) {
    const source = video?.currentSrc || video?.src || video?.querySelector?.('source')?.src || '';
    try {
      const url = new URL(source, location.href);
      if (url.hostname.toLowerCase() !== 'mpvideo.qpic.cn' || !/\.mp4$/i.test(url.pathname)) return null;
      url.protocol = 'https:';
      const format = /\.f(\d{5,8})\.mp4$/i.exec(url.pathname)?.[1];
      if (!format) return null;
      return { variants: { [format]: url.href }, specs: [{ fileFormat: format, width: 0, height: 0, label: '当前画质' }] };
    } catch { return null; }
  }

  globalThis.VimoWechatArticleParser = { ARTICLE_HOST, VIDEO_ID, decodeText, safeMediaURL, extract, videoIdFromPlayer, fallbackFeed };
})();
