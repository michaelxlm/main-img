/* ==========================================================================
   gallery.js · 小满美图 图片画廊交互核心
   功能：瀑布流加载、灯箱预览、搜索、排序、分类筛选、收藏、加载更多
   API：/api/v1/front/antucao/image/sample | rank | search | detail | operation | error
   ========================================================================== */

(function (global) {
  'use strict';

  var API_BASE = 'https://api.xuyiheng.com/api/v1/front/antucao/image';
  var MAIN_URL = 'img.fangkelianmeng.com'; // sourceGuard 放行凭证，须与 projects.url 一致
  var HIS_KEY = 'gm_search_history';
  var PAGE_SIZE = 30;
  var FAV_EMPTY_MSG = '还没有收藏，去首页或热门排行挑选喜欢的壁纸吧';
  // 画质/体积档（size 字段为字节数）：前端只传档位，档位→min/max 在此映射为后端 rank 的
  // minSize/maxSize（走 (status,size) 索引）；min=1 天然排除 size=0 的未落库项。
  // WO-187 设备尺寸预设：沿用同一个 size 维度（?size=phone|desktop|2k|4k），按图片真实
  // width/height 做客户端「至少达到该分辨率」过滤；后端仍只带 minSize=1（沿用既有映射
  // 链路排除未落库项），不用文件体积去臆测像素分辨率。与 uhd/hd/sd 共用 state.size，
  // 故同一时刻只激活一档，URL 参数语义不变。
  var SIZE_BUCKETS = {
    uhd: { label: '超清', min: 1048576, max: 0 },        // ≥1MB
    hd: { label: '高清', min: 307200, max: 1048576 },     // 300KB–1MB
    sd: { label: '精选', min: 1, max: 307200 },           // <300KB
    phone:   { label: '手机 1080×1920',  min: 1, max: 0, res: { w: 1080, h: 1920 } },
    desktop: { label: '桌面 1920×1080', min: 1, max: 0, res: { w: 1920, h: 1080 } },
    '2k':    { label: '2K 2560×1440',   min: 1, max: 0, res: { w: 2560, h: 1440 } },
    '4k':    { label: '4K 3840×2160',   min: 1, max: 0, res: { w: 3840, h: 2160 } },
  };

  var doc = global.document;
  function $(sel, root) { return (root || doc).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || doc).querySelectorAll(sel)); }
  function toast(msg) { if (global.__toast) global.__toast(msg); }

  /* ------------------------------ 存储工具 ------------------------------ */
  function readStore(key) {
    try { return global.localStorage.getItem(key); } catch (e) { return null; }
  }
  function writeStore(key, val) {
    try { global.localStorage.setItem(key, val); } catch (e) {}
  }

  function getFavorites() {
    return global.GMFavorites ? global.GMFavorites.favorites() : [];
  }
  function saveFavorites(arr) {
    return global.GMFavorites ? global.GMFavorites.saveFavorites(arr) : { ok: false, msg: '收藏组件未加载' };
  }
  function isFavorited(id) {
    return getFavorites().some(function (f) { return f._id === id; });
  }
  function toggleFavorite(item) {
    if (!global.GMFavorites) { toast('收藏组件未加载'); return false; }
    var result = global.GMFavorites.toggleFavorite(item);
    toast(result.ok ? (result.added ? '已收藏' : '已取消收藏') : result.msg);
    return !!result.added;
  }

  function getSearchHistory() {
    try { return JSON.parse(readStore(HIS_KEY)) || []; } catch (e) { return []; }
  }
  function addSearchHistory(kw) {
    if (!kw) return;
    var list = getSearchHistory().filter(function (w) { return w !== kw; });
    list.unshift(kw);
    writeStore(HIS_KEY, JSON.stringify(list.slice(0, 10)));
  }

  /* ------------------------------ 图片 URL 处理 ------------------------------ */
  // 统一升级为 https：ali_url 存量数据多为 http://，在 https 页面下会触发 Mixed Content
  // 被浏览器拦截（大图/下载失效）；OSS 同时支持 https，直接改写协议最稳妥。
  function toHttps(u) {
    return u && u.indexOf('http://') === 0 ? 'https://' + u.slice(7) : u;
  }
  // 用 URL 对象解析，保留 #fragment（原字符串拼参数会把 ?x-oss-process 挤进 fragment）
  function parseImgUrl(raw) {
    if (!raw) return null;
    var s = String(raw);
    if (!/^https?:\/\//i.test(s)) {
      s = 'https://antucao.oss-cn-beijing.aliyuncs.com/' + s;
    }
    try {
      var parsed = new global.URL(s);
      if (parsed.protocol === 'http:') parsed.protocol = 'https:';
      return parsed;
    } catch (e) { return null; }
  }
  function imgUrl(item) {
    if (!item) return '';
    // 优先使用 ali_url，其次 url，直接使用原始 OSS URL（img.fangkelianmeng.com 未配 CDN 回源）
    var raw = item.ali_url || item.url || '';
    if (!raw) return '';
    var parsed = parseImgUrl(raw);
    return parsed ? parsed.href : toHttps(raw);
  }

  // OSS 图片处理（x-oss-process）：缩略图/大图展示统一走 OSS 原图裁剪，
  // 避免直接拉几 MB 的原图；gif 不转格式（会丢动画）。实测生产 OSS 支持 resize/webp/quality/avif。
  function isOssUrl(u) { return !!u && u.indexOf('aliyuncs.com') >= 0; }
  function withOssProcess(u, w, format) {
    if (!u) return u;
    try {
      var parsed = new global.URL(u);
      if (parsed.searchParams.has('x-oss-process')) return u;
      var gif = /\.gif$/i.test(parsed.pathname);
      if (gif && format === 'avif') return u; // gif 不支持 AVIF 转码
      var proc = format === 'avif'
        ? 'image/resize,w_' + w + '/format,avif/quality,q_80'
        : (gif ? 'image/resize,w_' + w : 'image/resize,w_' + w + '/format,webp/quality,q_80');
      parsed.searchParams.set('x-oss-process', proc);
      return parsed.href;
    } catch (e) {
      // 非标准 URL：沿用既有字符串拼接兜底
      if (u.indexOf('x-oss-process') >= 0) return u;
      var sep = u.indexOf('?') >= 0 ? '&' : '?';
      var isGif = /\.gif([?#]|$)/i.test(u);
      if (isGif && format === 'avif') return u;
      var fallback = format === 'avif' ? 'image/resize,w_' + w + '/format,avif/quality,q_80'
        : (isGif ? 'image/resize,w_' + w : 'image/resize,w_' + w + '/format,webp/quality,q_80');
      return u + sep + 'x-oss-process=' + encodeURIComponent(fallback);
    }
  }
  function ossResize(u, w) { return withOssProcess(u, w, 'webp'); }
  // AVIF 变体：比 WebP 压缩率更高，现代浏览器优先使用；gif 不转格式
  function ossAvif(u, w) { return withOssProcess(u, w, 'avif'); }

  function otherThumb(item) {
    // otherUrls 元素可能是对象 {url, height, width} 或字符串（多为第三方外链）
    if (!item.otherUrls || !item.otherUrls.length) return '';
    var other = item.otherUrls[0];
    var otherUrl = (typeof other === 'string') ? other : (other && other.url || '');
    if (!otherUrl) return '';
    if (otherUrl.indexOf('http') !== 0) {
      otherUrl = 'https://antucao.oss-cn-beijing.aliyuncs.com/' + otherUrl;
    }
    return toHttps(otherUrl);
  }

  function thumbUrl(item) {
    if (!item) return '';
    var raw = imgUrl(item);
    if (isOssUrl(raw)) return ossResize(raw, 400);
    return otherThumb(item) || raw;
  }
  function thumbUrlAvif(item) {
    if (!item) return '';
    var raw = imgUrl(item);
    if (isOssUrl(raw) && !/\.gif([?#]|$)/i.test(raw)) return ossAvif(raw, 400);
    return '';
  }

  function lightboxImgUrl(item) {
    var raw = imgUrl(item);
    return isOssUrl(raw) ? ossResize(raw, 1920) : raw;
  }
  function lightboxImgUrlAvif(item) {
    var raw = imgUrl(item);
    if (isOssUrl(raw) && !/\.gif([?#]|$)/i.test(raw)) return ossAvif(raw, 1920);
    return '';
  }

  /* ------------------------------ API 请求 ------------------------------ */
  function apiGet(path, params) {
    var url = API_BASE + '/' + path;
    var qs = [];
    // 所有请求携带 mainUrl，经后端 sourceGuard 放行（本站域须已登记）
    qs.push('mainUrl=' + encodeURIComponent(MAIN_URL));
    if (params) {
      for (var k in params) {
        if (params[k] !== undefined && params[k] !== null && params[k] !== '') {
          qs.push(encodeURIComponent(k) + '=' + encodeURIComponent(params[k]));
        }
      }
    }
    if (qs.length) url += '?' + qs.join('&');
    return global.fetch(url, { mode: 'cors' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (j) { return j.data || j; });
  }

  function apiPost(path, body) {
    // 跨域写接口必须用 cors：no-cors 下浏览器会把 Content-Type 降级为 text/plain，
    // Egg bodyParser 不解析该类型 → 请求虽回 200 但 body 为空、计数不落库
    // （实测同一 img_id 连续上报，no-cors 那次 view 不增长、cors 那次正常 +1）。
    // keepalive：点下载链接会触发跳转，保证离页时埋点请求仍能完成。
    return global.fetch(API_BASE + '/' + path + '?mainUrl=' + encodeURIComponent(MAIN_URL), {
      method: 'POST', mode: 'cors', keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(function () {}); // 埋点失败静默，不阻断浏览/下载
  }

  /* ------------------------------ 状态管理 ------------------------------ */
  var state = {
    mode: 'home',       // home | browse | rank | category | search | favorites
    page: 1,
    sort: '',
    type: '',
    size: '',
    aspect: '',        // 宽高比客户端过滤：'' | landscape | portrait | square（后端无 ratio 参数，前端按已加载 width/height 过滤）
    color: '',         // 主色调：数据门控，仅当图源确有可用主色调字段时启用（见 COLOR_FIELD_CANDIDATES）
    keyword: '',
    loading: false,
    hasMore: true,
    items: [],
    controller: null,
    favoriteCollection: '', // 收藏页命名合集筛选；与 API 列表模式正交
  };
  // 宽高比档（基于 item.width / item.height 本地判定；后端 rank/search 无 ratio 参数，
  // 故作为「已加载批次内」的客户端过滤层，不重新请求 API，属渐进增强）。
  var ASPECT_BUCKETS = {
    landscape: function (it) { var w = +it.width || 0, h = +it.height || 0; return w && h && (w / h) > 1.1; },
    portrait: function (it) { var w = +it.width || 0, h = +it.height || 0; return w && h && (w / h) < 0.9; },
    square: function (it) { var w = +it.width || 0, h = +it.height || 0; return w && h && (w / h) >= 0.9 && (w / h) <= 1.1; },
  };
  function applyAspectFilter(list) {
    if (!state.aspect || !ASPECT_BUCKETS[state.aspect]) return list;
    return list.filter(function (it) { return ASPECT_BUCKETS[state.aspect](it); });
  }

  /* 设备尺寸预设（WO-187）：SIZE_BUCKETS 中带 res 的档位，按图片真实 width/height 判定
     「至少达到」目标设备分辨率。后端无像素尺寸参数，与 aspect 同属已加载批次内的客户端
     过滤层；档位的 min:1 仍走既有 minSize 映射（只排除 size=0 未落库项）。 */
  function applyResolutionFilter(list) {
    var sb = SIZE_BUCKETS[state.size];
    var res = sb && sb.res;
    if (!res) return list;
    return list.filter(function (it) {
      var w = +it.width || 0, h = +it.height || 0;
      return w && h && w >= res.w && h >= res.h;
    });
  }

  /* 主色调（WO-187，数据门控）：只消费图源明确提供的主色调字段，绝不从 title/tag/URL/
     文件名臆测颜色。图源无字段时 colorDataAvailable() 为假 → 不过滤、不写 URL、控件禁用，
     面板显式说明「图源暂无主色调数据」，避免伪造颜色与 URL 死参数。 */
  var COLOR_FIELD_CANDIDATES = [
    'dominantColor', 'dominant_color', 'mainColor', 'main_color',
    'colorHex', 'color_hex', 'dominant', 'palette'
  ];
  var COLOR_BUCKETS = {
    red: '红', orange: '橙', yellow: '黄', green: '绿',
    blue: '蓝', purple: '紫', mono: '黑白'
  };
  function itemColorRaw(it) {
    if (!it) return '';
    for (var i = 0; i < COLOR_FIELD_CANDIDATES.length; i++) {
      var v = it[COLOR_FIELD_CANDIDATES[i]];
      if (Array.isArray(v)) v = v[0];          // palette 可能是数组，取主色
      if (v == null) continue;
      if (typeof v === 'string' && v.trim()) return v.trim();
      if (typeof v === 'object') {
        var s = String(v.hex || v.name || v.color || '').trim();
        if (s) return s;
      }
    }
    return '';
  }
  function normalizeColorBucket(raw) {
    if (!raw) return '';
    var s = String(raw).toLowerCase().trim();
    var named = {
      red: 'red', '红': 'red', orange: 'orange', '橙': 'orange', yellow: 'yellow', '黄': 'yellow',
      green: 'green', '绿': 'green', blue: 'blue', '蓝': 'blue', purple: 'purple', violet: 'purple', '紫': 'purple',
      mono: 'mono', black: 'mono', white: 'mono', gray: 'mono', grey: 'mono',
      '黑白': 'mono', '黑': 'mono', '白': 'mono', '灰': 'mono'
    };
    if (named[s]) return named[s];
    var m = s.match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/);
    if (!m) return '';
    var hex = m[1].length === 3 ? m[1].split('').map(function (c) { return c + c; }).join('') : m[1];
    var r = parseInt(hex.slice(0, 2), 16), g = parseInt(hex.slice(2, 4), 16), b = parseInt(hex.slice(4, 6), 16);
    var max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    if (max < 40 || d < 25) return 'mono';                  // 近黑 / 低饱和 → 黑白
    var hue;
    if (max === r) hue = ((g - b) / d) % 6;
    else if (max === g) hue = (b - r) / d + 2;
    else hue = (r - g) / d + 4;
    hue = (hue * 60 + 360) % 360;
    if (hue < 15 || hue >= 345) return 'red';
    if (hue < 45) return 'orange';
    if (hue < 70) return 'yellow';
    if (hue < 165) return 'green';
    if (hue < 255) return 'blue';
    return 'purple';
  }
  // 最近一批已加载数据是否带可用主色调字段（持久标志）：避免 loadImages 重置 state.items
  // 的瞬间 syncBrowseUrl 误判为「无数据」而漏写 color 参数。
  var colorEnabled = false;
  function colorDataAvailable() {
    return state.items.some(function (it) { return !!normalizeColorBucket(itemColorRaw(it)); });
  }
  function applyColorFilter(list) {
    if (!state.color || !COLOR_BUCKETS[state.color] || !colorEnabled) return list;
    return list.filter(function (it) { return normalizeColorBucket(itemColorRaw(it)) === state.color; });
  }
  function applyClientFilters(list) {
    return applyColorFilter(applyResolutionFilter(applyAspectFilter(list)));
  }

  /* 计数展示工具：大数缩写入局（1.2万） */
  function fmtCount(n) {
    n = parseInt(n, 10) || 0;
    if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + '万';
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    return String(n);
  }
  function fmtTotal(n) {
    return String(parseInt(n, 10) || 0).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }
  function updateCount(msg) {
    var el = $('#gmCount');
    if (el) el.textContent = msg || '';
  }

  /* ------------------------------ DOM 渲染 ------------------------------ */
  // WO-394：alt 兜底链——后端生成 alt → title → 首标签 → 原图文件名，保证 30/30 非空且互异。
  function cardAlt(item) {
    if (item.alt && String(item.alt).trim()) return String(item.alt).trim();
    if (item.title && String(item.title).trim()) return String(item.title).trim();
    var tags = item.tag || item.tags;
    if (Array.isArray(tags) && tags.length && String(tags[0]).trim()) return String(tags[0]).trim();
    var url = imgUrl(item) || '';
    var file = String(url).split(/[?#]/)[0].split('/').pop() || '';
    return file || '壁纸图片';
  }

  // WO-400：标题优先取接口 title；缺失时用首标签、原图文件名兜底，不得统一输出占位标题。
  function cardTitle(item) {
    if (item.title && String(item.title).trim()) return String(item.title).trim();
    var tags = item.tag || item.tags;
    if (Array.isArray(tags)) {
      for (var i = 0; i < tags.length; i++) {
        if (tags[i] && String(tags[i]).trim()) return String(tags[i]).trim();
      }
    }
    var url = imgUrl(item) || '';
    var file = String(url).split(/[?#]/)[0].split('/').pop() || '';
    return file;
  }

  function createCard(item, index) {
    // WO-394：外层 wrapper 包住可聚焦的 <a class=gm-card>（图片+信息，语义链接），
    // 操作按钮（收藏 <button> / 下载 <a>）作为兄弟节点放在 wrapper 内，避免 a 套 a/button 的嵌套交互违规。
    var wrap = doc.createElement('div');
    wrap.className = 'gm-card-wrap';
    wrap.setAttribute('data-id', item._id);
    var card = doc.createElement('a');
    card.className = 'gm-card';
    card.href = '/p/' + encodeURIComponent(item._id) + '.html';
    card.setAttribute('data-id', item._id);
    card.setAttribute('data-index', index);
    var altText = cardAlt(item);

    var src = thumbUrl(item);
    var avifSrc = thumbUrlAvif(item);
    var webpSrc = '';
    var rawUrl = imgUrl(item);
    if (isOssUrl(rawUrl) && !/\.gif([?#]|$)/i.test(rawUrl)) {
      webpSrc = ossResize(rawUrl, 400) + ' 400w, ' + ossResize(rawUrl, 800) + ' 800w';
    } else {
      webpSrc = (otherThumb(item) || rawUrl) + ' 1x, ' + rawUrl + ' 2x';
    }
    var w = parseInt(item.width, 10) || 400;
    var h = parseInt(item.height, 10) || 300;
    // 计算 aspect-ratio，限制在合理范围防止极端比例导致拉伸
    var ratio = w / h;
    if (ratio < 0.3) ratio = 0.3; // 最高约 3:1 竖图
    if (ratio > 4) ratio = 4;     // 最宽约 4:1 横图
    var aspectRatio = ratio.toFixed(4);

    var favOn = isFavorited(item._id) ? ' is-on' : '';
    var tags = (item.tag || []).slice(0, 3);
    var tagsHtml = tags.length
      ? '<div class="gm-tags">' + tags.map(function (t) { return '<span class="gm-tag">' + escHtml(t) + '</span>'; }).join('') + '</div>'
      : '';

    // 热度角标：接口附带 counts 时展示浏览/点赞/下载（全部为 0 则不占位）
    var pops = [];
    if (item.counts) {
      if (item.counts.view) pops.push('<span title="浏览">👁 ' + fmtCount(item.counts.view) + '</span>');
      if (item.counts.like) pops.push('<span title="点赞">♥ ' + fmtCount(item.counts.like) + '</span>');
      if (item.counts.download) pops.push('<span title="下载">⤓ ' + fmtCount(item.counts.download) + '</span>');
    }
    var popHtml = pops.length ? '<div class="gm-pops">' + pops.join('') + '</div>' : '';

    // 排行榜位序号：前 3 名金银铜特殊配色
    var rankHtml = '';
    if (state.mode === 'rank' && index >= 0 && index < 100) {
      var topCls = index < 3 ? ' is-top' + (index + 1) : '';
      rankHtml = '<span class="gm-rank-badge' + topCls + '">' + (index + 1) + '</span>';
    }
    // 首页筛选收起后前两行就在视口内，前 6 张立即加载，避免首屏只有骨架/空白。
    var loadingAttr = 'loading="' + (index < 6 ? 'eager' : 'lazy') + '"'
      + (index < 6 ? ' fetchpriority="high"' : '');

    // WO-394：操作按钮作为 <a> 的兄弟节点挂载，避免 a 内嵌 button/a 的嵌套交互违规。
    var actionsHtml =
      '<div class="gm-actions">' +
        '<button type="button" class="gm-action-btn gm-fav' + favOn + '" data-fav="1" aria-label="收藏" title="收藏">♥</button>' +
        '<a class="gm-action-btn" href="' + escAttr(imgUrl(item)) + '" target="_blank" rel="noopener" aria-label="查看原图" title="查看原图" download>⤓</a>' +
      '</div>';
    card.innerHTML =
      rankHtml +
      // WO-219 消费腿（卡片与灯箱同口径）：alt 优先用后端生成的 altText（接口附 { alt, altSource }），
      //   title 只作兜底（生成腿现网 5/338,305，只认 alt 会把几乎全部图卡渲染成空 alt）；
      //   去掉通用的 '壁纸' 占位词：每张都同一个词对图搜与读屏都是噪声，两者都缺才留空。
      (avifSrc
        ? '<picture><source srcset="' + escAttr(avifSrc) + '" type="image/avif">'
          + '<source srcset="' + escAttr(webpSrc) + '" type="image/webp">'
          + '<img src="' + escAttr(src) + '" srcset="' + escAttr(webpSrc) + '" sizes="(max-width: 640px) 50vw, (max-width: 1100px) 33vw, 320px" alt="' + escAttr(altText) + '" width="' + w + '" height="' + h + '" ' + loadingAttr + ' decoding="async" data-loaded="0" referrerpolicy="no-referrer" style="aspect-ratio:' + aspectRatio + '"></picture>'
        : '<img src="' + escAttr(src) + '" srcset="' + escAttr(webpSrc) + '" sizes="(max-width: 640px) 50vw, (max-width: 1100px) 33vw, 320px" alt="' + escAttr(altText) + '" width="' + w + '" height="' + h + '" ' + loadingAttr + ' decoding="async" data-loaded="0" referrerpolicy="no-referrer" style="aspect-ratio:' + aspectRatio + '">') +
      '<div class="gm-overlay">' +
        '<div class="gm-overlay-title">' + escHtml(cardTitle(item)) + '</div>' +
        '<div class="gm-overlay-meta">' +
          (item.width && item.height ? '<span>' + escHtml(item.width) + '×' + escHtml(item.height) + '</span>' : '') +
          (item.format ? '<span>' + escHtml(item.format) + '</span>' : '') +
          (item.size ? '<span>' + formatSize(item.size) + '</span>' : '') +
        '</div>' +
        popHtml +
        tagsHtml +
      '</div>';
    wrap.appendChild(card);
    // WO-394：按钮与链接移到 <a> 之外，作为 wrapper 的兄弟节点，消除嵌套可交互元素。
    wrap.insertAdjacentHTML('beforeend', actionsHtml);

    // 入场渐入：首屏内逐张错开，追加批次不重复动画（重渲染时观感更柔和）
    if (index >= 0 && index < 15) card.style.animationDelay = (index % 15) * 40 + 'ms';
    else card.classList.add('gm-noanim');

    // 图片加载完成显示
    var img = $('img', card);
    if (img) {
      img.addEventListener('load', function () {
        // 内联 aspect-ratio 只是加载前占位（防 CLS）；DB 元数据比例可能与真实图不符
        // 或极端比例被钳制，加载后必须清掉回落自然比例，否则 object-fit:fill 会拉伸变形
        img.style.aspectRatio = '';
        img.setAttribute('data-loaded', '1');
      });
      // 缓存命中时 load 可能已错过：已在文档中且解码完成的图立即回落
      if (img.complete && img.naturalWidth) {
        img.style.aspectRatio = '';
        img.setAttribute('data-loaded', '1');
      }
      img.addEventListener('error', function () {
        // 回退链：OSS 裁剪图 → OSS 原图 → otherUrls[0] 外链 → 仍失败则标记 + 上报失效
        var raw = imgUrl(item);
        var other = otherThumb(item);
        var cur = img.getAttribute('src');
        if (raw && cur !== raw) { img.setAttribute('src', raw); return; }
        if (other && cur !== other) { img.setAttribute('src', other); return; }
        img.style.aspectRatio = '';
        img.setAttribute('data-loaded', '1');
        img.style.opacity = '0.3';
        apiPost('error', { img_id: item._id });
      });
    }

    // WO-394：卡片改为 <a href="/p/{id}.html">，天然可 Tab 聚焦、Enter 激活；
    // 普通点击/Enter 仍开灯箱（沿用既有交互），Ctrl/Cmd/Shift/中键点击保留原生新页打开详情。
    card.addEventListener('click', function (e) {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button === 1) return;
      if (e.cancelable) e.preventDefault();
      openLightboxById(item._id);
    });
    // Space 激活（<a> 原生只响应 Enter）：与 div+role=link 方案键盘口径一致。
    card.addEventListener('keydown', function (e) {
      if (e.key !== ' ' && e.key !== 'Spacebar') return;
      if (e.target !== card) return;
      if (e.cancelable) e.preventDefault();
      openLightboxById(item._id);
    });

    // 收藏按钮（操作区在 wrapper 内、与 <a> 兄弟，故从 wrap 查）
    var favBtn = $('.gm-fav', wrap);
    if (favBtn) {
      favBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        var added = toggleFavorite(item);
        favBtn.classList.toggle('is-on', added);
        if (global.Tracker) global.Tracker.track('favorite', { action: added ? 'add' : 'remove', id: item._id });
        // 收藏页内取消收藏：即时移除该卡，保持列表与存储一致
        if (state.mode === 'favorites' && !added) {
          if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
          state.items = state.items.filter(function (it) { return it._id !== item._id; });
          updateCount(state.items.length ? '共 ' + state.items.length + ' 张收藏' : '');
          if (!state.items.length) showState($('#gmState'), FAV_EMPTY_MSG);
          closeLightbox();
        }
      });
    }

    // 卡片上直接下载/查看原图时补报一次下载计数（no-cors 火忘，不阻塞跳转）
    var dlLink = $('.gm-actions a', wrap);
    if (dlLink) {
      dlLink.addEventListener('click', function () {
        apiPost('operation', { img_id: item._id, type: 'download', inc: 1 });
      });
    }

    // 收藏页卡片可加入命名合集；成员关系与收藏本身分开保存。
    if (state.mode === 'favorites' && global.GMFavorites) {
      var actions = $('.gm-actions', wrap);
      var collections = global.GMFavorites.collections();
      if (actions && collections.length) {
        var picker = doc.createElement('select');
        picker.className = 'gm-collection-pick';
        picker.setAttribute('aria-label', '将图片加入命名合集');
        var placeholder = doc.createElement('option');
        placeholder.value = '';
        placeholder.textContent = '加入合集';
        picker.appendChild(placeholder);
        collections.forEach(function (row) {
          var option = doc.createElement('option');
          option.value = row.id;
          option.textContent = row.name;
          picker.appendChild(option);
        });
        picker.addEventListener('click', function (e) { e.stopPropagation(); });
        picker.addEventListener('change', function (e) {
          e.stopPropagation();
          var result = global.GMFavorites.setMember(picker.value, item._id, true);
          toast(result.ok ? '已加入合集' : result.msg);
          picker.value = '';
        });
        actions.appendChild(picker);
      }
    }

    return wrap;
  }

  function createSkeleton() {
    var el = doc.createElement('div');
    el.className = 'gm-skeleton';
    // CLS：随机高度骨架会让多列瀑布流在骨架→真卡两次重排；固定为 SSG 首屏卡的 4:3 高度。
    el.innerHTML = '<div class="gm-sk-img" style="height:300px"></div><div class="gm-sk-line"></div><div class="gm-sk-line is-short"></div>';
    return el;
  }

  function renderSkeletons(grid, count) {
    grid.innerHTML = '';
    for (var i = 0; i < count; i++) grid.appendChild(createSkeleton());
  }

  function renderItems(grid, items, append) {
    if (!append) grid.innerHTML = '';
    items.forEach(function (item, i) {
      grid.appendChild(createCard(item, append ? grid.children.length + i : i));
    });
  }

  function showState(el, msg, kind) {
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    el.classList.add('ui-state');
    el.dataset.state = kind || 'empty';
  }
  function hideState(el) {
    if (!el) return;
    el.hidden = true;
    el.textContent = '';
  }

  /* ------------------------------ 灯箱 ------------------------------ */
  var lightboxEl = null;
  var lightboxIdx = -1;
  var viewReported = {}; // 本次会话内同一张图只报一次浏览

  function ensureLightbox() {
    if (lightboxEl) return;
    lightboxEl = doc.createElement('div');
    lightboxEl.className = 'gm-lightbox';
    // WO-394：关闭态灯箱仅靠 opacity/pointer-events 隐藏，仍会被 axe 判为「内容不在地标内」
    // （cat.keyboard 的 region 规则）。补齐 dialog 语义并在关闭时 aria-hidden，避免误报与读屏穿透。
    lightboxEl.setAttribute('role', 'dialog');
    lightboxEl.setAttribute('aria-modal', 'true');
    lightboxEl.setAttribute('aria-label', '图片预览');
    lightboxEl.setAttribute('aria-hidden', 'true');
    lightboxEl.innerHTML =
      '<div class="gm-lightbox-inner">' +
        '<button class="gm-lightbox-close" aria-label="关闭">✕</button>' +
        '<button class="gm-lightbox-nav gm-lightbox-prev" aria-label="上一张">‹</button>' +
        '<picture class="gm-lightbox-picture"><source class="gm-lightbox-avif" type="image/avif"><img class="gm-lightbox-img" src="" alt=""></picture>' +
        '<div class="gm-lightbox-info"><div class="gm-lightbox-top"><span class="gm-lightbox-counter"></span><button class="gm-lightbox-fav" type="button" aria-label="收藏">♥</button></div><h3></h3><p></p></div>' +
        '<div class="gm-lightbox-actions">' +
        '<a class="gm-lightbox-dl" href="" target="_blank" rel="noopener" download>⤓ 下载原图</a>' +
        '<a class="gm-lightbox-detail" href="" hidden>查看详情 →</a>' +
        '<a class="gm-lightbox-palette" href="" target="_blank" rel="noopener" hidden>到 cs调色盘 取主色 →</a>' +
        '</div>' +
        '<button class="gm-lightbox-nav gm-lightbox-next" aria-label="下一张">›</button>' +
      '</div>';
    doc.body.appendChild(lightboxEl);

    $('.gm-lightbox-close', lightboxEl).addEventListener('click', closeLightbox);
    $('.gm-lightbox-prev', lightboxEl).addEventListener('click', function () { navLightbox(-1); });
    $('.gm-lightbox-next', lightboxEl).addEventListener('click', function () { navLightbox(1); });
    lightboxEl.addEventListener('click', function (e) {
      if (e.target === lightboxEl) closeLightbox();
    });
    // 收藏：与网格卡片对应按钮双向同步
    $('.gm-lightbox-fav', lightboxEl).addEventListener('click', function (e) {
      e.stopPropagation();
      var item = state.items[lightboxIdx];
      if (!item) return;
      var added = toggleFavorite(item);
      this.classList.toggle('is-on', added);
      var gridBtn = $('.gm-card-wrap[data-id="' + item._id + '"] .gm-fav');
      if (gridBtn) gridBtn.classList.toggle('is-on', added);
      if (global.Tracker) global.Tracker.track('favorite', { action: added ? 'add' : 'remove', id: item._id });
    });
    // 下载原图补报计数
    $('.gm-lightbox-dl', lightboxEl).addEventListener('click', function () {
      var item = state.items[lightboxIdx];
      if (item) apiPost('operation', { img_id: item._id, type: 'download', inc: 1 });
    });
    // 跨站接力只记本站侧的点击，图片由用户浏览器直连图源，不经本站中转
    $('.gm-lightbox-palette', lightboxEl).addEventListener('click', function () {
      var item = state.items[lightboxIdx];
      if (item && global.Tracker) global.Tracker.track('relay_palette', { id: item._id });
    });
    doc.addEventListener('keydown', function (e) {
      if (!lightboxEl.classList.contains('is-open')) return;
      if (e.key === 'Escape') closeLightbox();
      if (e.key === 'ArrowLeft') navLightbox(-1);
      if (e.key === 'ArrowRight') navLightbox(1);
    });
    // 触屏左右滑动切换
    var touchX = 0, touchY = 0;
    lightboxEl.addEventListener('touchstart', function (e) {
      var t = e.changedTouches && e.changedTouches[0];
      if (t) { touchX = t.clientX; touchY = t.clientY; }
    }, { passive: true });
    lightboxEl.addEventListener('touchend', function (e) {
      var t = e.changedTouches && e.changedTouches[0];
      if (!t) return;
      var dx = t.clientX - touchX, dy = t.clientY - touchY;
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) navLightbox(dx < 0 ? 1 : -1);
    }, { passive: true });
  }

  function openLightboxById(id) {
    if (!id) return;
    var idx = state.items.findIndex(function (it) { return it._id === id; });
    if (idx < 0) return;
    openLightbox(idx);
  }

  function openLightbox(index) {
    ensureLightbox();
    lightboxIdx = index;
    updateLightbox();
    lightboxEl.classList.add('is-open');
    lightboxEl.removeAttribute('aria-hidden');
    doc.body.style.overflow = 'hidden';
    var item = state.items[index];
    if (global.Tracker) global.Tracker.track('lightbox_open', { id: item && item._id });
    // 首次打开某图时上报一次浏览，供热度排序积累真实数据
    if (item && item._id && !viewReported[item._id]) {
      viewReported[item._id] = 1;
      apiPost('operation', { img_id: item._id, type: 'view', inc: 1 });
    }
  }

  function closeLightbox() {
    if (!lightboxEl) return;
    lightboxEl.classList.remove('is-open');
    lightboxEl.setAttribute('aria-hidden', 'true');
    doc.body.style.overflow = '';
    lightboxIdx = -1;
  }

  function navLightbox(dir) {
    var next = lightboxIdx + dir;
    if (next < 0 || next >= state.items.length) return;
    lightboxIdx = next;
    updateLightbox();
  }

  function updateLightbox() {
    var item = state.items[lightboxIdx];
    if (!item) return;
    var img = $('.gm-lightbox-img', lightboxEl);
    var avifSource = $('.gm-lightbox-avif', lightboxEl);
    var title = $('.gm-lightbox-info h3', lightboxEl);
    var meta = $('.gm-lightbox-info p', lightboxEl);
    var dl = $('.gm-lightbox-dl', lightboxEl);
    var detailLink = $('.gm-lightbox-detail', lightboxEl);
    var paletteLink = $('.gm-lightbox-palette', lightboxEl);
    var counter = $('.gm-lightbox-counter', lightboxEl);
    var favBtn = $('.gm-lightbox-fav', lightboxEl);
    var avifUrl = lightboxImgUrlAvif(item);
    img.src = lightboxImgUrl(item);
    if (avifSource && avifUrl) avifSource.srcset = avifUrl;
    img.alt = cardAlt(item);
    title.textContent = cardTitle(item);
    var parts = [];
    if (item.width && item.height) parts.push(item.width + '×' + item.height);
    if (item.format) parts.push(item.format);
    if (item.size) parts.push(formatSize(item.size));
    if (item.counts) {
      if (item.counts.view) parts.push('浏览 ' + fmtCount(item.counts.view));
      if (item.counts.like) parts.push('点赞 ' + fmtCount(item.counts.like));
      if (item.counts.download) parts.push('下载 ' + fmtCount(item.counts.download));
    }
    if (item.copyright) parts.push('© ' + item.copyright);
    meta.textContent = parts.join(' · ');
    dl.href = imgUrl(item);
    // 预渲染详情页精选集（build.js 产出的 detail-set.js）：命中则展示「查看详情」入口
    var hasDetail = !!(global.GM_DETAIL_IDS && global.GM_DETAIL_IDS[item._id]);
    detailLink.hidden = !hasDetail;
    if (hasDetail) detailLink.href = '/p/' + item._id + '.html';
    // 跨站接力：只有实测带 ACAO 的图源直链才给入口（规则单点见 relay.js），
    // 不给一个点了只能报 canvas SecurityError 的按钮。
    var relayHref = global.GmRelay ? global.GmRelay.paletteLink(imgUrl(item)) : '';
    paletteLink.hidden = !relayHref;
    if (relayHref) paletteLink.href = relayHref;
    counter.textContent = (lightboxIdx + 1) + ' / ' + state.items.length;
    favBtn.classList.toggle('is-on', isFavorited(item._id));
    // 禁用前后按钮
    var _lp = $('.gm-lightbox-prev', lightboxEl), _ln = $('.gm-lightbox-next', lightboxEl);
    if (_lp) { _lp.classList.add('ui-btn'); _lp.disabled = lightboxIdx <= 0; }
    if (_ln) { _ln.classList.add('ui-btn'); _ln.disabled = lightboxIdx >= state.items.length - 1; }
    // 预加载相邻大图，左右切换不再白屏等待
    [-1, 1].forEach(function (d) {
      var near = state.items[lightboxIdx + d];
      if (near) { var im = new global.Image(); im.src = lightboxImgUrl(near); }
    });
  }

  /* ------------------------------ 数据加载 ------------------------------ */
  function loadImages(grid, stateEl, moreBtn, append) {
    if (state.loading) return;
    state.loading = true;
    hideState(stateEl);
    if (moreBtn) moreBtn.hidden = true;

    if (!append) {
      // CLS：首屏已有 SSG 静态卡（带 width/height/aspect-ratio）时不要再清空换成骨架，
      // 否则「12 张 4:3 卡 → 15 张骨架 → 真卡」两次重排直接把本页 CLS 顶到 0.79。
      // 保留静态卡直到真实数据到位，由 renderItems 一次性替换；仅在网格本就为空时才显示骨架。
      if (!grid.querySelector('.gm-card')) renderSkeletons(grid, 12);
      state.items = [];
      state.page = 1;
      state.hasMore = true;
    } else {
      // 追加时在底部显示加载提示
      showState(stateEl, '加载中…', 'loading');
    }

    // 取消上一次请求
    if (state.controller) state.controller.abort();
    state.controller = new AbortController();

    var params = { pageSize: PAGE_SIZE };
    var path = 'rank';

    if (state.mode === 'search') {
      path = 'search';
      params.keyword = state.keyword;
      params.page = state.page;
      if (state.type) params.type = state.type;
      // 画质/体积 facet 与关键词/分类叠加：换算档位为 minSize/maxSize 传后端 search（现已支持）
      var sbs = SIZE_BUCKETS[state.size];
      if (sbs) {
        if (sbs.min) params.minSize = sbs.min;
        if (sbs.max) params.maxSize = sbs.max;
      }
    } else {
      // home | category | browse | rank —— 统一走 rank 接口：
      // 旧实现 home/category 用 sample（随机取样、无 page 游标），既不能分页（“加载更多”返回同
      // 一批重复图），也让排序下拉完全失效；rank 同时支持 page + sort + type 过滤，一举修好分页与排序。
      path = 'rank';
      params.page = state.page;
      params.sort = state.sort || '_add_time';
      if (state.type) params.type = state.type;
      // 画质/体积 facet（与分类/排序正交叠加）：将档位换算为 minSize/maxSize 传后端 rank
      var sb = SIZE_BUCKETS[state.size];
      if (sb) {
        if (sb.min) params.minSize = sb.min;
        if (sb.max) params.maxSize = sb.max;
      }
    }

    var timeout = global.setTimeout(function () {
      if (state.controller) state.controller.abort();
    }, 20000); // 20秒超时，API 有时响应较慢

    apiGet(path, params)
      .then(function (data) {
        global.clearTimeout(timeout);
        var list = Array.isArray(data) ? data : (data && data.list) || [];
        // 接口分页信息：展示总张数，让“到底了/还有多少”对用户可预期
        var pag = !Array.isArray(data) && data && data.pagination;
        if (pag && pag.total && !append) {
          updateCount(state.mode === 'search'
            ? '找到 ' + fmtTotal(pag.total) + ' 个结果'
            : '共 ' + fmtTotal(pag.total) + ' 张壁纸');
        }
        if (append) {
          // 去重兵定：按 _id 剔除已展示过的条目，无新增即判定到底
          var seen = {};
          state.items.forEach(function (it) { seen[it._id] = 1; });
          list = list.filter(function (it) { return !seen[it._id]; });
          if (list.length === 0) {
            state.hasMore = false;
            if (moreBtn) moreBtn.hidden = true;
            hideState(stateEl);
            return;
          }
        } else if (list.length < PAGE_SIZE) {
          state.hasMore = false;
        }
        if (list.length === 0 && !append) {
          showState(stateEl, state.mode === 'search'
            ? '没有找到相关壁纸，换个关键词试试'
            : (state.type ? '该分类暂无图片，看看其他分类吧' : '暂无图片，请稍后重试'));
          grid.innerHTML = '';
          return;
        }
        state.items = append ? state.items.concat(list) : list;
        // 主色调维度数据门控：本批数据到位后复查是否确有可用主色调字段
        applyColorAvailability($('#gmColor'));
        renderItems(grid, applyClientFilters(list), append);
        state.page++;
        if (moreBtn && state.hasMore) moreBtn.hidden = false;
        hideState(stateEl);
        // WO-262：数据落地后刷新当前历史条目的瀑布流快照（含分页进度），供前进/后退回放
        stampHistory();
      })
      .catch(function (err) {
        global.clearTimeout(timeout);
        if (err && err.name === 'AbortError') {
          // 被新请求/超时中断：清掉本次遗留的加载提示，后续状态由新请求接管
          hideState(stateEl);
          return;
        }
        console.error('[gallery] loadImages error:', err);
        showState(stateEl, '加载失败，请稍后重试', 'error');
      })
      .finally(function () {
        state.loading = false;
        // 新一批落地后主动复查哨兵：若按钮仍靠近视口（内容不足以滚动）则续发下一页，
        // 避免 IO 只在「相交变化」时回调导致自动加载卡在最后一屏。
        global.setTimeout(tryAutoMore, 300);
      });
  }

  /* ------------------------------ 搜索 ------------------------------ */
  function initSearch(formEl, inputEl, historyEl, hotEl) {
    if (!formEl) return;

    // 渲染搜索历史
    function renderHistory() {
      if (!historyEl) return;
      var list = getSearchHistory();
      if (!list.length) { historyEl.hidden = true; return; }
      historyEl.hidden = false;
      historyEl.innerHTML = '<span class="gm-his-label">搜索历史</span>' +
        list.map(function (w) { return '<button class="gm-his-chip" type="button">' + escHtml(w) + '</button>'; }).join('') +
        '<button class="gm-his-chip" type="button" id="gmHisClear">清除</button>';
      $$('.gm-his-chip', historyEl).forEach(function (chip) {
        chip.addEventListener('click', function () {
          if (chip.id === 'gmHisClear') {
            writeStore(HIS_KEY, '[]');
            historyEl.hidden = true;
            return;
          }
          var kw = chip.textContent.trim();
          if (kw) doSearch(kw);
        });
      });
    }

    function doSearch(kw) {
      if (!kw) return;
      addSearchHistory(kw);
      state.mode = 'search';
      state.keyword = kw;
      // 保留已选分类/画质档：search 接口已支持 type + size 区间，令关键词与二者正交叠加，
      // 不再清空 state.type/state.size（旧实现清空后端却仍支持，且 chip 高亮/URL 残留成死参数）。
      state.hasMore = true;
      if (inputEl) inputEl.value = kw;
      renderHistory();
      // 触发页面重新加载
      var grid = $('#gmGrid');
      var stateEl = $('#gmState');
      var moreBtn = $('#gmMore');
      if (grid) loadImages(grid, stateEl, moreBtn, false);
      if (global.Tracker) global.Tracker.track('search', { keyword: kw });
      syncBrowseUrl(true);
    }

    formEl.addEventListener('submit', function (e) {
      e.preventDefault();
      var kw = (inputEl.value || '').trim();
      doSearch(kw);
    });

    // 热搜词点击
    if (hotEl) {
      $$('.gm-his-chip', hotEl).forEach(function (chip) {
        chip.addEventListener('click', function (e) {
          e.preventDefault();
          var kw = chip.textContent.trim();
          if (inputEl) inputEl.value = kw;
          doSearch(kw);
        });
      });
    }

    renderHistory();
  }

  /* ------------------------------ 分类 chip ------------------------------ */
  function initCats(container, onPick) {
    if (!container) return;
    $$('.gm-cat-chip', container).forEach(function (chip) {
      chip.addEventListener('click', function (e) {
        e.preventDefault();
        $$('.gm-cat-chip', container).forEach(function (c) { c.classList.remove('is-active'); });
        chip.classList.add('is-active');
        var type = chip.getAttribute('data-type') || '';
        if (onPick) onPick(type);
      });
    });
  }

  /* ------------------------------ 大小/画质 chip（与分类可叠加） ------------------------------ */
  function initSizes(container, onPick) {
    if (!container) return;
    $$('.gm-size-chip', container).forEach(function (chip) {
      chip.addEventListener('click', function (e) {
        e.preventDefault();
        var size = chip.getAttribute('data-size') || '';
        // 再次点当前非「不限」档 => 取消（回到不限）
        if (size && size === state.size) size = '';
        $$('.gm-size-chip', container).forEach(function (c) {
          c.classList.toggle('is-active', (c.getAttribute('data-size') || '') === size);
        });
        if (onPick) onPick(size);
      });
    });
  }

  function activateSize(container, size) {
    if (!container) return;
    $$('.gm-size-chip', container).forEach(function (c) {
      c.classList.toggle('is-active', (c.getAttribute('data-size') || '') === (size || ''));
    });
  }

  /* 分类 chip 初始激活（按 data-type 精确切换，清除「全部」在 HTML 里的硬编码 is-active，避免双高亮） */
  function activateCats(container, type) {
    if (!container) return;
    type = type || '';
    $$('.gm-cat-chip', container).forEach(function (c) {
      c.classList.toggle('is-active', (c.getAttribute('data-type') || '') === type);
    });
  }

  /* 宽高比 chip（前端本地过滤，与分类/分辨率/排序正交叠加；后端无 ratio 参数故不进 API 请求） */
  function initAspect(container, onPick) {
    if (!container) return;
    $$('[data-aspect]', container).forEach(function (chip) {
      chip.addEventListener('click', function (e) {
        e.preventDefault();
        var a = chip.getAttribute('data-aspect') || '';
        // 再次点当前非「不限」档 => 取消（回到不限）
        if (a && a === state.aspect) a = '';
        $$('[data-aspect]', container).forEach(function (c) {
          c.classList.toggle('is-active', (c.getAttribute('data-aspect') || '') === a);
        });
        if (onPick) onPick(a);
      });
    });
  }
  function activateAspect(container, a) {
    if (!container) return;
    $$('[data-aspect]', container).forEach(function (c) {
      c.classList.toggle('is-active', (c.getAttribute('data-aspect') || '') === (a || ''));
    });
  }

  /* 主色调 chip（WO-187，数据门控）：图源无主色调字段时按钮 disabled + 显示说明，
     不写 URL、不过滤；仅当运行时数据确实带可用主色调字段时才启用。 */
  function initColor(container, onPick) {
    if (!container) return;
    $$('[data-color]', container).forEach(function (chip) {
      chip.addEventListener('click', function (e) {
        e.preventDefault();
        if (chip.disabled) return;
        var c = chip.getAttribute('data-color') || '';
        // 再次点当前档 => 取消（回到不限）
        if (c && c === state.color) c = '';
        $$('[data-color]', container).forEach(function (x) {
          x.classList.toggle('is-active', (x.getAttribute('data-color') || '') === c);
        });
        if (onPick) onPick(c);
      });
    });
  }
  function activateColor(container, c) {
    if (!container) return;
    $$('[data-color]', container).forEach(function (x) {
      x.classList.toggle('is-active', (x.getAttribute('data-color') || '') === (c || ''));
    });
  }
  function applyColorAvailability(container) {
    if (!container) return false;
    // items 为空（落地/加载中）时沿用上次结论，避免 URL 在 loadImages 重置 items 的瞬间被误清洗
    if (state.items.length) colorEnabled = colorDataAvailable();
    var ok = colorEnabled;
    var note = $('.gm-color-note', container);
    $$('[data-color]', container).forEach(function (chip) {
      chip.disabled = !ok;
      chip.title = ok ? '按主色调筛选' : '图源暂无主色调数据';
    });
    if (note) {
      note.textContent = ok ? '' : '图源暂无主色调数据';
      note.hidden = ok;
    }
    if (!ok && state.color) { state.color = ''; activateColor(container, ''); }
    container.setAttribute('data-color-enabled', ok ? '1' : '0');
    return ok;
  }

  /* 随机一张（WO-187）：从「当前可见结果集」里挑一张打开灯箱；取 DOM 卡片而非 state.items
     全量，保证遵循 aspect / 设备尺寸 / 主色调等客户端过滤后的真实结果。无结果给空态提示，
     不跳死链；首屏 SSG 静态卡（无 data-id）场景回退到有效详情链接。 */
  function randomOne(grid, stateEl) {
    var ids = $$('.gm-card[data-id]', grid)
      .map(function (c) { return c.getAttribute('data-id'); })
      .filter(function (id) {
        return id && state.items.some(function (it) { return it._id === id; });
      });
    if (ids.length) {
      var pick = ids[Math.floor(Math.random() * ids.length)];
      openLightboxById(pick);
      if (global.Tracker) global.Tracker.track('random_one', { id: pick });
      return;
    }
    var staticLinks = $$('.gm-card[href^="/p/"]', grid).map(function (a) { return a.getAttribute('href'); });
    if (staticLinks.length) {
      global.location.href = staticLinks[Math.floor(Math.random() * staticLinks.length)];
      return;
    }
    showState(stateEl, '当前筛选条件下暂无图片，试试「重置筛选」或放宽条件');
    toast('当前没有可随机的图片');
  }

  /* ------------------------------ 排序 ------------------------------ */
  function initSort(selectEl, onChange) {
    if (!selectEl) return;
    selectEl.addEventListener('change', function () {
      if (onChange) onChange(selectEl.value);
    });
  }

  /* 筛选状态回写 URL（home / browse 页）：分类/大小/宽高比/搜索/排序可分享、可前进后退。
     首次落地清洗用 replaceState，后续交互用 pushState（浏览器前进/后退可逐档恢复筛选态）。 */
  var urlFirstSynced = false;
  var popstateBound = false;

  /* ---- WO-262：瀑布流前进/后退状态恢复 ----
     每个历史条目随 URL 一起携带一份「瀑布流快照」：当前已加载的图片数组、分页进度、
     hasMore、滚动位置与筛选态。前进/后退时直接回放快照（瞬时、不闪骨架、保留加载深度与
     滚动位置），不再清空重拉第 1 页。无快照的旧历史条目 / 外部深链回退到下方「按 URL 恢复
     筛选态 + 重新取数」逻辑，保证向后兼容。 */
  var FLOW_HIST = 'gmFlow';
  var FLOW_VER = 1;
  /* WO-400：整页返回时启动回放期间，flowSnapshot() 必须沿用快照里的 scrollY。
     否则 syncBrowseUrl() 会在页面仍处于顶部时把历史条目里的滚动位置改写成 0。 */
  var bootRestoreY = null;
  function isValidFlowSnap(s) {
    return !!(s && s.v === FLOW_VER && Array.isArray(s.items));
  }
  function currentListUrl() {
    var page = doc.body && doc.body.getAttribute('data-page');
    if (page !== 'browse' && page !== 'home') return null;
    var p = new URLSearchParams();
    if (state.type) p.set('type', state.type);
    if (state.size) p.set('size', state.size);
    if (state.aspect) p.set('aspect', state.aspect);
    // 主色调仅在图源确有可用主色调字段时写入，避免无数据时的 URL 死参数
    if (state.color && COLOR_BUCKETS[state.color] && colorEnabled) p.set('color', state.color);
    if (state.mode === 'search' && state.keyword) p.set('s', state.keyword);
    // 排序仅对 rank 生效；search 接口不支持交互排序，搜索态不写入 sort，避免 URL 死参数（与请求不一致）
    if (state.sort && state.sort !== '_add_time' && state.mode !== 'search') p.set('sort', state.sort);
    var q = p.toString();
    return location.pathname + (q ? '?' + q : '');
  }
  function scrollPos() {
    return Math.round(global.scrollY || doc.documentElement.scrollTop || doc.body.scrollTop || 0);
  }
  function flowSnapshot() {
    return {
      v: FLOW_VER,
      items: state.items,
      page: state.page,
      hasMore: state.hasMore,
      scrollY: bootRestoreY === null ? scrollPos() : bootRestoreY,
      filters: {
        mode: state.mode, type: state.type, size: state.size, aspect: state.aspect,
        color: state.color, sort: state.sort, keyword: state.keyword
      }
    };
  }
  function stateWithFlow() {
    var o = {}; o[FLOW_HIST] = flowSnapshot(); return o;
  }
  // 每批数据落地后刷新当前条目的快照（此时 items/page/hasMore 已是最新）
  function stampHistory() {
    var url = currentListUrl();
    if (url === null) return;
    try { history.replaceState(stateWithFlow(), '', url); } catch (e) {}
  }
  // 滚动时节流更新当前条目的 scrollY，前进/后退才能回到原来的浏览位置
  var scrollStampTimer = null;
  function onScrollStamp() {
    if (scrollStampTimer) return;
    scrollStampTimer = global.setTimeout(function () {
      scrollStampTimer = null;
      try {
        var cur = history.state && history.state[FLOW_HIST];
        if (cur && cur.v === FLOW_VER) {
          cur.scrollY = scrollPos();
          history.replaceState(history.state, '', location.href);
        }
      } catch (e) {}
    }, 200);
  }
  function syncBrowseUrl(push) {
    var url = currentListUrl();
    if (url === null) return;
    try {
      if (push && urlFirstSynced) history.pushState(stateWithFlow(), '', url);
      else { history.replaceState(stateWithFlow(), '', url); urlFirstSynced = true; }
    } catch (e) {}
  }

  /* ------------------------------ 工具函数 ------------------------------ */
  function escHtml(s) {
    if (!s) return '';
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function escAttr(s) { return escHtml(s); }
  function formatSize(bytes) {
    if (!bytes) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / 1048576).toFixed(1) + ' MB';
  }

  /* ------------------------------ 无限滚动 ------------------------------ */
  // 观察“加载更多”按钮：进入视口即自动触发下一页；每批加载完成后再主动复查一次位置，
  // 补成 IO 只在相交「变化」时回调的盲区（短内容时哨兵常驻视口会停住不再续发）。
  // 按钮本身保留，兼容不支持 IntersectionObserver 或不希望自动加载的场景。
  var autoMore = null; // { moreBtn, grid, stateEl, io }
  function loadMoreNow() {
    if (!autoMore || !autoMore.moreBtn || autoMore.moreBtn.hidden || state.loading || !state.hasMore) return;
    if (state.mode === 'favorites') return;
    loadImages(autoMore.grid, autoMore.stateEl, autoMore.moreBtn, true);
  }
  function tryAutoMore() {
    if (!autoMore || !autoMore.moreBtn) return;
    var moreBtn = autoMore.moreBtn;
    if (moreBtn.hidden || state.loading || !state.hasMore) return;
    if (state.mode === 'favorites') return;
    if (!autoMore.io) {
      // 无 IntersectionObserver 的老浏览器：退回同步测量，保持原有兜底
      var viewportH = global.innerHeight || doc.documentElement.clientHeight || 800;
      var rect = moreBtn.getBoundingClientRect();
      if (rect.top - viewportH > 700) return;
      loadMoreNow();
      return;
    }
    // 重新 observe 触发异步相交回调：避免批量渲染后同步读布局造成强制回流
    autoMore.io.unobserve(moreBtn);
    autoMore.io.observe(moreBtn);
  }
  function initAutoMore(moreBtn, grid, stateEl) {
    autoMore = { moreBtn: moreBtn, grid: grid, stateEl: stateEl, io: null };
    if (!moreBtn || !global.IntersectionObserver) return;
    var io = new global.IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting) loadMoreNow();
      });
    }, { rootMargin: '700px 0px' });
    autoMore.io = io;
    io.observe(moreBtn);
  }

  /* ------------------------------ 收藏页（纯本地） ------------------------------ */
  function renderFavorites(grid, stateEl, moreBtn) {
    state.mode = 'favorites';
    var all = getFavorites();
    var selected = state.favoriteCollection;
    var collection = selected && global.GMFavorites
      ? global.GMFavorites.collections().filter(function (row) { return row.id === selected; })[0] : null;
    if (selected && !collection) { selected = state.favoriteCollection = ''; }
    state.items = selected && collection
      ? all.filter(function (item) { return collection.ids.indexOf(item._id) >= 0; })
      : all;
    state.hasMore = false;
    if (moreBtn) moreBtn.hidden = true;
    grid.innerHTML = '';
    if (!state.items.length) {
      showState(stateEl, all.length ? '这个合集还没有图片，可在全部收藏中为卡片选择合集。' : FAV_EMPTY_MSG);
      updateCount('');
      return;
    }
    hideState(stateEl);
    state.items.forEach(function (item, i) { grid.appendChild(createCard(item, i)); });
    updateCount((collection ? collection.name + '：' : '') + '共 ' + state.items.length + ' 张收藏');
  }

  /* ------------------------------ 页面初始化入口 ------------------------------ */
  function initPage() {
    var body = doc.body;
    var page = body.getAttribute('data-page');
    var grid = $('#gmGrid');
    var stateEl = $('#gmState');
    var moreBtn = $('#gmMore');
    var searchForm = $('#gmSearchForm');
    var searchInput = $('#gmSearchInput');
    var historyEl = $('#gmHistory');
    var hotEl = $('#gmHotWords');
    var catContainer = $('#gmCats');
    var sizeContainer = $('#gmSizes');
    var aspectContainer = $('#gmAspect');
    var colorContainer = $('#gmColor');
    var sortEl = $('#gmSort');

    if (!grid) return;

    /* WO-400：把原 popstate 的快照回放抽成共用函数。整页从详情返回时
       history.state 仍带 gmFlow，但页面重新加载不会触发 popstate；启动时也必须
       回放，否则列表回到顶部并重新从第 1 页取数（判据：返回滚动偏差 ≤1 屏）。 */
    function restoreFlow(snap, isBoot) {
      var f = snap.filters || {};
      state.mode = f.mode || page;
      state.type = f.type || '';
      state.size = f.size || '';
      state.aspect = f.aspect || '';
      state.color = f.color || '';
      state.sort = f.sort || '_add_time';
      state.keyword = f.keyword || '';
      state.items = snap.items;
      state.page = snap.page || 1;
      state.hasMore = !!snap.hasMore;
      state.loading = false;
      if (state.controller) { try { state.controller.abort(); } catch (er) {} state.controller = null; }
      if (searchInput) searchInput.value = state.keyword || '';
      activateCats(catContainer, state.type);
      activateSize(sizeContainer, state.size);
      activateAspect(aspectContainer, state.aspect);
      activateColor(colorContainer, state.color);
      applyColorAvailability(colorContainer);
      if (sortEl) sortEl.value = state.sort || '_add_time';
      hideState(stateEl);
      if (moreBtn) moreBtn.hidden = !state.hasMore;
      renderItems(grid, applyClientFilters(state.items), false);
      if (snap.scrollY) {
        bootRestoreY = snap.scrollY;
        global.requestAnimationFrame(function () {
          global.scrollTo(0, snap.scrollY);
          // 图片按固有宽高落位后再校正一次，避免首帧文档高度不足把滚动截断
          global.requestAnimationFrame(function () {
            global.scrollTo(0, snap.scrollY);
            bootRestoreY = null;
          });
        });
      } else {
        bootRestoreY = null;
      }
      if (global.Tracker) global.Tracker.track('history_restore', { mode: state.mode, count: state.items.length, boot: !!isBoot });
    }

    // 搜索
    initSearch(searchForm, searchInput, historyEl, hotEl);

    // 分类 chip
    initCats(catContainer, function (type) {
      state.type = type;
      // 搜索态下点分类：作为叠加维度（关键词×分类），不切出 search 模式；非搜索态沿用原 mode 推断。
      if (state.mode !== 'search') state.mode = type ? 'category' : (state.size ? 'browse' : 'home');
      loadImages(grid, stateEl, moreBtn, false);
      if (global.Tracker) global.Tracker.track('category_pick', { type: type || 'all' });
      syncBrowseUrl(true);
    });

    // 大小/画质 chip（与分类叠加；含设备尺寸预设，共用 state.size）
    initSizes(sizeContainer, function (size) {
      state.size = size;
      if (state.mode !== 'search') state.mode = size || state.type ? (state.type ? 'category' : 'browse') : 'home';
      loadImages(grid, stateEl, moreBtn, false);
      if (global.Tracker) global.Tracker.track('size_pick', { size: size || 'any' });
      syncBrowseUrl(true);
    });

    // 宽高比 chip（前端本地过滤，与分类/分辨率/排序正交叠加）
    initAspect(aspectContainer, function (a) {
      state.aspect = a;
      loadImages(grid, stateEl, moreBtn, false);
      if (global.Tracker) global.Tracker.track('aspect_pick', { aspect: a || 'any' });
      syncBrowseUrl(true);
    });

    // 主色调 chip（数据门控：图源无主色调字段时控件禁用，点击不触发）
    initColor(colorContainer, function (c) {
      state.color = c;
      loadImages(grid, stateEl, moreBtn, false);
      if (global.Tracker) global.Tracker.track('color_pick', { color: c || 'any' });
      syncBrowseUrl(true);
    });

    // 排序
    initSort(sortEl, function (val) {
      // 搜索态：search 接口不支持交互排序，不污染 state.sort、也不写进 URL（避免死参数），保持结果一致
      if (state.mode === 'search') { if (sortEl) sortEl.value = state.sort || '_add_time'; return; }
      state.sort = val || '_add_time';
      loadImages(grid, stateEl, moreBtn, false);
      syncBrowseUrl(true);
    });

    // 加载更多 + 滚到底部自动加载
    if (moreBtn) {
      moreBtn.addEventListener('click', function () {
        loadImages(grid, stateEl, moreBtn, true);
      });
      initAutoMore(moreBtn, grid, stateEl);
    }

    // 收藏页：数据源为 localStorage，不走 API
    if (page === 'favorites') {
      var clearBtn = $('#gmClearFavs');
      if (clearBtn) {
        clearBtn.addEventListener('click', function () {
          if (!global.confirm('确定清空全部收藏和命名合集？此操作不可撤销，建议先导出备份。')) return;
          var result = global.GMFavorites ? global.GMFavorites.clear() : { ok: false, msg: '收藏组件未加载' };
          toast(result.ok ? '已清空收藏' : result.msg);
          if (!result.ok) return;
          if (global.Tracker) global.Tracker.track('clear_favorites', {});
          state.favoriteCollection = '';
          renderFavorites(grid, stateEl, moreBtn);
        });
      }
      renderFavorites(grid, stateEl, moreBtn);
      global.addEventListener('gm-favorites-render', function () { renderFavorites(grid, stateEl, moreBtn); });
      global.addEventListener('gm-favorites-change', function () { renderFavorites(grid, stateEl, moreBtn); });
      global.addEventListener('gm-collection-filter', function (e) {
        state.favoriteCollection = e && e.detail ? e.detail.id : '';
        renderFavorites(grid, stateEl, moreBtn);
      });
      return;
    }

    // 根据页面模式设置初始状态
    if (page === 'browse') {
      state.mode = 'browse';
      state.sort = '_add_time';
    } else if (page === 'rank') {
      state.mode = 'rank';
      state.sort = sortEl ? sortEl.value : '_add_time';
    } else if (page === 'category') {
      // 分类页不自动加载，等用户点选
      return;
    } else {
      state.mode = 'home';
    }

    // URL 参数处理
    var params = new URLSearchParams(global.location.search);
    var urlType = params.get('type');
    var urlSearch = params.get('s') || params.get('keyword');
    var urlSort = params.get('sort');
    var urlSize = params.get('size');
    var urlAspect = params.get('aspect');
    var urlColor = params.get('color');
    if (urlSize && SIZE_BUCKETS[urlSize]) state.size = urlSize;
    if (urlAspect && ASPECT_BUCKETS[urlAspect]) state.aspect = urlAspect;
    if (urlColor && COLOR_BUCKETS[urlColor]) state.color = urlColor;
    // 关键词与分类正交：此前 type 处理挂在 urlSearch 的 else 分支，?s=&type= 同现时 type 被整体丢弃
    // （结果集放大、URL 残留死参数、高亮与请求不一致）。改为独立解析 state.type，交由下方统一 chip 激活。
    if (urlType) state.type = urlType;
    if (urlSearch) {
      state.mode = 'search';
      state.keyword = urlSearch;
      if (searchInput) searchInput.value = urlSearch;
      addSearchHistory(urlSearch);
    }
    // 排序：搜索态不支持交互排序（rank 专用），回填下拉为默认并复位 state.sort，避免高亮/下拉与请求不一致
    if (urlSort && sortEl && state.mode !== 'search') { sortEl.value = urlSort; state.sort = urlSort; }
    else if (sortEl) { sortEl.value = state.sort || '_add_time'; }
    // 统一激活分类 chip（覆盖 ?type= 与 ?s=&type= 两种入口，与 state.type 严格一致，消除双高亮/死参数）
    activateCats(catContainer, state.type);
    // 宽高比 / 主色调 chip 初始激活（按 URL 回显）+ 主色调数据门控
    activateAspect(aspectContainer, state.aspect);
    activateColor(colorContainer, state.color);
    applyColorAvailability(colorContainer);

    // WO-400：整页从详情返回时 history.state 仍有瀑布流快照，但不会触发 popstate。
    // 有快照直接回放（数据 / 分页 / 筛选 / 滚动位置），无快照才走首次取数。
    var bootSnap = (page === 'home' || page === 'browse')
      ? (global.history.state && global.history.state[FLOW_HIST]) : null;
    if (isValidFlowSnap(bootSnap)) {
      try { if ('scrollRestoration' in global.history) global.history.scrollRestoration = 'manual'; } catch (e) {}
      restoreFlow(bootSnap, true);
    } else {
      loadImages(grid, stateEl, moreBtn, false);
    }

    // 尺寸 chip 初始激活（按 URL 回显）+ 重置 / 随机一张按钮
    activateSize(sizeContainer, state.size);
    function resetAllFilters() {
      state.type = '';
      state.size = '';
      state.aspect = '';
      state.color = '';
      state.sort = '_add_time';
      state.keyword = '';
      state.mode = doc.body.getAttribute('data-page') === 'browse' ? 'browse' : 'home';
      activateCats(catContainer, '');
      activateSize(sizeContainer, '');
      activateAspect(aspectContainer, '');
      activateColor(colorContainer, '');
      if (sortEl) sortEl.value = '_add_time';
      if (searchInput) searchInput.value = '';
      loadImages(grid, stateEl, moreBtn, false);
      syncBrowseUrl(true);
    }
    $$('#gmReset, [data-gm-reset]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        resetAllFilters();
        if (global.Tracker) global.Tracker.track('reset_filters', {});
      });
    });
    var randomBtn = $('#gmRandom');
    if (randomBtn) randomBtn.addEventListener('click', function () { randomOne(grid, stateEl); });

    // 落地即清洗 URL：搜索深链携带的 sort 是 rank 专用死参数（search 不支持交互排序），
    // 据当前 state 规范化一次，使地址栏与请求/高亮即时一致，无需等用户首次交互才清除。
    syncBrowseUrl();

    // 浏览器前进/后退：优先回放瀑布流快照（数据/分页/滚动位置/筛选态），无快照则回退到按 URL 恢复。
    // 仅在 home / browse 注册一次，避免其他页（rank/category/favorites/detail）误响应。
    if (!popstateBound && (page === 'home' || page === 'browse')) {
      popstateBound = true;
      global.addEventListener('scroll', onScrollStamp, { passive: true });
      global.addEventListener('popstate', function (e) {
        var snap = e && e.state && e.state[FLOW_HIST];
        if (isValidFlowSnap(snap)) {
          // WO-262：直接回放已加载的瀑布流，保留加载深度与滚动位置，不重新取数、不闪骨架。
          restoreFlow(snap, false);
          return;
        }
        // 回退：无快照的历史条目 / 外部深链 —— 按 URL 参数恢复筛选态并重新取数（原逻辑）。
        var q = new URLSearchParams(global.location.search);
        var uType = q.get('type');
        var uSearch = q.get('s') || q.get('keyword');
        var uSort = q.get('sort');
        var uSize = q.get('size');
        var uAspect = q.get('aspect');
        var uColor = q.get('color');
        state.size = (uSize && SIZE_BUCKETS[uSize]) ? uSize : '';
        state.aspect = (uAspect && ASPECT_BUCKETS[uAspect]) ? uAspect : '';
        state.color = (uColor && COLOR_BUCKETS[uColor] && colorEnabled) ? uColor : '';
        state.type = uType || '';
        if (uSearch) {
          state.mode = 'search'; state.keyword = uSearch; if (searchInput) searchInput.value = uSearch;
        } else if (state.mode === 'search') {
          state.mode = page === 'browse' ? 'browse' : 'home'; state.keyword = ''; if (searchInput) searchInput.value = '';
        }
        if (uSort && state.mode !== 'search') { if (sortEl) sortEl.value = uSort; state.sort = uSort; }
        else if (sortEl) { sortEl.value = state.sort || '_add_time'; }
        activateCats(catContainer, state.type);
        activateSize(sizeContainer, state.size);
        activateAspect(aspectContainer, state.aspect);
        activateColor(colorContainer, state.color);
        loadImages(grid, stateEl, moreBtn, false);
        syncBrowseUrl();
      });
    }
  }

  /* ------------------------------ 启动 ------------------------------ */
  function boot() {
    initPage();
  }

  if (doc.readyState === 'loading') {
    doc.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})(window);
