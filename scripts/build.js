/* ==========================================================================
   scripts/build.js · 小满美图 构建脚本
   功能：
     1. 给 CSS/JS 资源链接添加 ?v= 缓存令牌
     2.（P3-2）从 API 拉取分类热门图，预渲染分类落地页 + 图片详情精选集，
        扩量 sitemap.xml（主页面 + 分类页 + 详情页），并同步收录观测台账
     3. 产出 detail-set.js（供运行时灯箱判定「有无详情页可跳」）

   纯静态 + 运行时取数基线不变：本脚本只对「精选集」做首屏预渲染（分类 9 页 +
   详情上限 DETAIL_LIMIT 页），全站 33 万图片仍走 gallery.js 运行时取数，
   不做全量预渲染。API 不可达时全部降级为只重写 5 主页面（与历史行为一致）。

   用法：node scripts/build.js
   ========================================================================== */

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
// 跨站图片接力规则单点源（与浏览器端 gallery.js 同一份文件）。
// 白名单不许在 build.js 里再抄一份——历史上「双清单漂移」踩过两次。
const GmRelay = require('../assets/js/relay.js');
const { CONTACT_EMAIL } = require('./site-shell-registry');
const { readSeoEnhanceLd } = require('./seo-enhance');

const ROOT = path.resolve(__dirname, '..');
// M4 方案A（WO-227~230）：构建期读取中台下发的已采纳 SEO 增强建议。
// WO-443：只认 sites['main-img']，不回退通用 sites['*']（287 条无目标 URL 的 Article
// 会把每页撑到 232 KB 并误标文章），与 coupon/scripts/build.js 同一边界口径。
const SEO_ENHANCE_LD_HTML = readSeoEnhanceLd(ROOT, 'main-img').map(function (o) {
  return '<script type="application/ld+json">\n' + JSON.stringify(o).replace(/</g, '\\u003c') + '\n</script>';
}).filter(Boolean).join('\n');

// 可用 MAIN_IMG_API_BASE / MAIN_IMG_API_ATTEMPTS 离线复演 API 降级路径（默认不变）
const API_BASE = process.env.MAIN_IMG_API_BASE || 'https://api.xuyiheng.com/api/v1/front/antucao/image';
const API_ATTEMPTS = Math.max(1, Number(process.env.MAIN_IMG_API_ATTEMPTS || 3) || 3);
const SITE_URL = 'https://img.fangkelianmeng.com';
const MAIN_URL = 'img.fangkelianmeng.com'; // sourceGuard 放行凭证，须与 projects.url 一致
const BUILD_VERSION = new Date().toISOString().slice(0, 10).replace(/-/g, '.');

// P3-2 精选集规模上限（控制仓库体积与构建时长；全站图片不预渲染）
// WO-155 / D-img-ssg-pilot：owner 2026-11-21 裁定「正常扩容」——图源盘点 224,098 条 main.images /
// 391,275 个 OSS 正常图片，自有/AI 生成占 99.99%、淘宝买家秀类 UGC 前缀 0 条，按白名单口径温和放大：
// 分类首屏 20→40、详情精选 121→300、候选池 80/3 页→200/6 页；仍不做全量预渲染。
const PER_CATEGORY_FETCH = 200;  // 每类拉取用于选品与同类推荐（放大候选池，保证扩容后精选集达标）
const CATEGORY_ABOVE = 40;       // 分类落地页预渲染的首屏图数
const DETAIL_LIMIT = 400;        // 详情页精选集硬上限
const DETAIL_TARGET = 300;       // 扩容后精选集目标规模（仍远小于 22 万在库图）
// 收录率战役（2026-12）：构建与提交解耦。picked 仍按 DETAIL_TARGET 全量构建（首屏预渲染/
// 站内静态内链/detail-set 灯箱不变），但 sitemap / image-sitemap 只提交精选子集：
// 未提交页随 CI Remote prune 在线上清退，由 nginx /p/_shell.html 内容壳 200 兜底。
const SUBMIT_TARGET = 50;        // /p/ 提交面上限（有真实价值页才提交）
const SUBMIT_PER_CAT = 5;        // 每类目 /p/ 提交上限，防长尾类目凑数
const SUBMIT_GLOBAL_TOP = 30;    // 全局下载榜前 N 名自动进提交面
const RANK_PAGES = 6;            // rank 每类追加拉取的页数（API 单页上限约 50，扩大候选池）
const SITE_NAME = '小满美图';

// WO-194 公安备案号（跨站预留钩子）：与 ICP 同源——从中文页正则提取「京公网安备\d+号」，缺省不显示
const GONGAN = (function () {
  var counts = {};
  fs.readdirSync(ROOT).filter(function (f) { return /\.html$/.test(f); }).forEach(function (f) {
    var m = fs.readFileSync(path.join(ROOT, f), 'utf8').match(/京公网安备\d+号/);
    if (m) counts[m[0]] = (counts[m[0]] || 0) + 1;
  });
  return Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; })[0] || '';
})();

/* ------------------------------ HTTP 工具 ------------------------------ */
// attempts：有限重试（CI 实测批量请求会被网关短暂挡回 HTML 错误页，重试 + 退避可恢复）
function fetchJSON(url, attempts) {
  var max = attempts || 1;
  return new Promise(function (resolve, reject) {
    function attempt(tried) {
      https.get(url, { headers: { 'User-Agent': 'main-img-build/1.0' } }, function (res) {
        if (res.statusCode >= 400) {
          res.resume();
          return retry(new Error('HTTP ' + res.statusCode));
        }
        var data = '';
        res.on('data', function (chunk) { data += chunk; });
        res.on('end', function () {
          try { resolve(JSON.parse(data)); } catch (e) { retry(e); }
        });
      }).on('error', retry);
      function retry(e) {
        if (tried < max) setTimeout(function () { attempt(tried + 1); }, 800 * tried * tried);
        else reject(e);
      }
    }
    attempt(1);
  });
}

// 拉取 rank 列表（带 mainUrl 放行凭证），返回 { list, pagination }
function fetchRank(params) {
  var qs = ['mainUrl=' + encodeURIComponent(MAIN_URL)];
  for (var k in params) {
    if (params[k] !== undefined && params[k] !== null && params[k] !== '') {
      qs.push(encodeURIComponent(k) + '=' + encodeURIComponent(params[k]));
    }
  }
  return fetchJSON(API_BASE + '/rank?' + qs.join('&'), API_ATTEMPTS).then(function (j) {
    var d = (j && j.data) || j || {};
    return { list: d.list || [], pagination: d.pagination || {} };
  });
}

// 随机取样（用于枚举库内真实存在的分类码：type 以中台字典 imageType 为准，
// 本地 categories.json 的 slug 可能与库内码不一致，命中与否以 API 实据为凭）
function fetchSample(pageSize) {
  return fetchJSON(API_BASE + '/sample?mainUrl=' + encodeURIComponent(MAIN_URL) + '&pageSize=' + (pageSize || 100), Math.min(2, API_ATTEMPTS))
    .then(function (j) {
      var d = (j && j.data) || j || {};
      return d.list || [];
    });
}

// WO-155：上次构建产物的 URL 清单（仓库即 last-known-good）。API 部分失败时沿用，
// 不再因一次网关抖动把已生成的类目/详情页从 sitemap 与观测台账里抹掉。
function readPrevManifest() {
  var out = {};
  try {
    var xml = fs.readFileSync(path.join(ROOT, 'sitemap.xml'), 'utf8');
    var re = /<url>\s*<loc>([^<]+)<\/loc>\s*<changefreq>([^<]+)<\/changefreq>\s*<priority>([^<]+)<\/priority>\s*<\/url>/g;
    var m;
    while ((m = re.exec(xml))) {
      var loc = m[1].replace(SITE_URL, '');
      out[loc] = { loc: loc, changefreq: m[2], priority: m[3] };
    }
  } catch (e) { /* 首次构建无 sitemap */ }
  return out;
}

/* ------------------------------ 图片 URL 工具 ------------------------------ */
// 与 gallery.js 同口径：统一 https；OSS 图走 x-oss-process 裁剪；gif 不转格式
function toHttps(u) { return u && u.indexOf('http://') === 0 ? 'https://' + u.slice(7) : u; }
function imgUrl(item) {
  if (!item) return '';
  var raw = item.ali_url || item.url || '';
  if (!raw) return '';
  if (raw.indexOf('http') !== 0) raw = 'https://antucao.oss-cn-beijing.aliyuncs.com/' + raw;
  return toHttps(raw);
}
function isOssUrl(u) { return !!u && u.indexOf('aliyuncs.com') >= 0; }
function ossResize(u, w) {
  if (!u || u.indexOf('x-oss-process') >= 0) return u;
  var sep = u.indexOf('?') >= 0 ? '&' : '?';
  var gif = /\.gif([?#]|$)/i.test(u);
  var proc = gif ? 'image/resize,w_' + w : 'image/resize,w_' + w + '/format,webp/quality,q_80';
  return u + sep + 'x-oss-process=' + proc;
}
function ossAvif(u, w) {
  if (!u || u.indexOf('x-oss-process') >= 0) return u;
  var sep = u.indexOf('?') >= 0 ? '&' : '?';
  var gif = /\.gif([?#]|$)/i.test(u);
  if (gif) return u;
  var proc = 'image/resize,w_' + w + '/format,avif/quality,q_80';
  return u + sep + 'x-oss-process=' + proc;
}
function xenc(s) { return encodeURIComponent(s); }
function thumbUrl(item) { var raw = imgUrl(item); if (!raw) return ''; return isOssUrl(raw) ? ossResize(raw, 400) : raw; }
function thumbUrlAvif(item) { var raw = imgUrl(item); if (!raw || !isOssUrl(raw) || /\.gif([?#]|$)/i.test(raw)) return ''; return ossAvif(raw, 400); }
function bigUrl(item) { var raw = imgUrl(item); if (!raw) return ''; return isOssUrl(raw) ? ossResize(raw, 1920) : raw; }
function bigUrlAvif(item) { var raw = imgUrl(item); if (!raw || !isOssUrl(raw) || /\.gif([?#]|$)/i.test(raw)) return ''; return ossAvif(raw, 1920); }

/* ------------------------------ 文本工具 ------------------------------ */
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function escAttr(s) { return esc(s).replace(/"/g, '&quot;'); }
function fmtSize(bytes) {
  var n = parseInt(bytes, 10) || 0;
  if (n <= 0) return '';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}
function fmtCount(n) {
  n = parseInt(n, 10) || 0;
  if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + '万';
  return String(n);
}
function ld(obj) {
  return '<script type="application/ld+json">\n' + JSON.stringify(obj) + '\n</script>';
}

/* ------------------------------ 页面外壳（与现网主页面同构） ------------------------------ */
var CATS = []; // 由 categories.json 填充，供页头导航/相关分类使用

function renderHead(o) {
  var canonical = SITE_URL + o.canonical;
  var ogImage = o.ogImage || (SITE_URL + '/assets/img/og-cover.png');
  return '<!DOCTYPE html>\n<html lang="zh-CN" data-theme="light">\n<head>\n'
    + '  <meta charset="UTF-8" />\n'
    + '  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />\n'
    + '  <title>' + esc(o.title) + '</title>\n'
    + '  <meta name="description" content="' + escAttr(o.desc) + '">\n'
    + (o.keywords ? '  <meta name="keywords" content="' + escAttr(o.keywords) + '">\n' : '')
    + '  <meta name="robots" content="index,follow">\n'
    + '  <link rel="dns-prefetch" href="//api.xuyiheng.com">\n'
    + '  <link rel="preconnect" href="https://api.xuyiheng.com" crossorigin>\n'
    + '  <link rel="dns-prefetch" href="//antucao.oss-cn-beijing.aliyuncs.com">\n'
    + '  <link rel="preconnect" href="https://antucao.oss-cn-beijing.aliyuncs.com" crossorigin>\n'
    + '  <link rel="icon" href="/assets/img/favicon.svg">\n'
    + '  <link rel="canonical" href="' + escAttr(canonical) + '">\n'
    + '  <meta property="og:type" content="' + (o.ogType || 'website') + '">\n'
    + '  <meta property="og:site_name" content="' + SITE_NAME + '">\n'
    + '  <meta property="og:locale" content="zh_CN">\n'
    + '  <meta property="og:title" content="' + escAttr(o.ogTitle || o.title) + '">\n'
    + '  <meta property="og:description" content="' + escAttr(o.ogDesc || o.desc) + '">\n'
    + '  <meta property="og:url" content="' + escAttr(canonical) + '">\n'
    + '  <meta property="og:image" content="' + escAttr(ogImage) + '">\n'
    + '  <meta name="twitter:card" content="summary_large_image">\n'
    + '  <meta name="twitter:title" content="' + escAttr(o.ogTitle || o.title) + '">\n'
    + '  <meta name="twitter:description" content="' + escAttr(o.ogDesc || o.desc) + '">\n'
    + '  <meta name="twitter:image" content="' + escAttr(ogImage) + '">\n'
    + o.jsonld
    + (SEO_ENHANCE_LD_HTML ? '\n' + SEO_ENHANCE_LD_HTML : '')
    + '  <link rel="stylesheet" href="/assets/css/tokens.css?v=5">\n'
    + '  <link rel="stylesheet" href="/assets/css/main.css?v=5" />\n'
    + '  <link rel="stylesheet" href="/assets/css/gallery.css?v=5" />\n'
    + '  <script type="speculationrules">{"prefetch":[{"where":{"and":[{"href_matches":"/*"},{"not":{"or":[{"href_matches":"/api/*"},{"href_matches":"/admin/*"},{"href_matches":"/login*"},{"href_matches":"*logout*"}]}}]},"eagerness":"moderate"}]}</script>\n'
    + '  <style>@view-transition{navigation:auto}</style>\n'
    + '</head>\n';
}

function renderHeader(active) {
  function nav(href, label, key) {
    var is = key === active ? ' is-active' : '';
    var cur = key === active ? ' aria-current="page"' : '';
    return '        <a class="nav-link' + is + '" href="' + href + '"' + cur + '>' + label + '</a>';
  }
  return '  <header class="site-header">\n    <div class="container header-inner">\n'
    + '      <a class="brand" href="/" aria-label="' + SITE_NAME + ' 首页">\n'
    + '        <span class="brand-mark">图</span>\n        <span class="brand-text">' + SITE_NAME + '</span>\n      </a>\n'
    + '      <nav class="nav" id="primaryNav" aria-label="主导航">\n'
    + nav('/', '首页', 'home') + '\n'
    + nav('/browse.html', '全部图片', 'browse') + '\n'
    + nav('/rank.html', '热门排行', 'rank') + '\n'
    + nav('/report.html', '访问热榜', 'report') + '\n'
    + nav('/category.html', '分类', 'category') + '\n'
    + nav('/favorites.html', '收藏', 'favorites') + '\n'
    + nav('/about.html', '关于', 'about') + '\n'
    + '      </nav>\n'
    + '      <div class="header-actions">\n'
    + '        <button class="icon-btn" id="themeToggle" type="button" aria-label="切换深色 / 浅色"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8"></circle><path d="M12 4a8 8 0 0 0 0 16"></path></svg></button>\n'
    + '        <button class="icon-btn nav-toggle" id="navToggle" type="button" aria-label="展开菜单" aria-expanded="false"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"></path></svg></button>\n'
    + '      </div>\n    </div>\n  </header>\n';
}

function renderFooter() {
  // 「更多站点」跟其他站一样带 ?src=hub：这是归因字典里的「九站互推」渠道
  // （main-api/app/utils/channelSrcHelper.js），不带参的页脚互推全部落未归因。
  // 口径已于 2026-11-03 定回“带 hub”并归位到单源 main-api/shared/partials；旧注释
  //（owner 1d3bb04 “移除全部页面该参数”）作废。本页硬编码需与单源一致，否则
  // sync-more-sites --check 会与本构建产物互相覆盖（就是当初 142/149 页漂移的同款成因）。
  // sync-more-sites.js --write 对 main-img 生成的「更多站点」块是逐字节不动点：
  //   </h4> 后换行、<ul> 顶格（缩进 0）、每个 <li> 缩进 2 空格、</ul> 顶格。
  //   本构建产物必须产出同一结构，否则 build.js 与守卫会轮流覆盖（当初 142/149
  //   页漂移的同款病根）。条目与单源 SISTER_SITES 一致（已按本站域名 img.fangkelianmeng.com 自我排除）。
  var more = [
    [ 'https://xuliming.com/?src=hub', '明先生日常 · xuliming.com' ],
    [ 'https://2002cs.com/?src=hub', 'cs调色盘 · 2002cs.com' ],
    [ 'https://fangkelianmeng.com/?src=hub', '访客小站 · fangkelianmeng.com' ],
    [ 'https://zangeng.com/?src=hub', '小满手记 · zangeng.com' ],
    [ 'https://585.ink/?src=hub', '实测手记 · 585.ink' ],
    [ 'https://20101115.com/?src=hub', '年表拾遗 · 20101115.com' ],
    [ 'https://coupon.zangeng.com/?src=hub', '小满券仓 · coupon.zangeng.com' ],
    [ 'https://xuyiheng.com/?src=hub', '一成长笔记 · xuyiheng.com' ],
  ].map(function (m) { return '  <li><a href="' + m[0] + '" target="_blank" rel="noopener">' + m[1] + '</a></li>'; }).join('\n');
  return '  <footer class="site-footer">\n    <div class="container">\n      <div class="footer-grid">\n'
    + '        <div class="footer-brand">\n          <a class="brand" href="/">\n            <span class="brand-mark">图</span>\n            <span class="brand-text">' + SITE_NAME + '</span>\n          </a>\n'
    + '          <p>高清壁纸图片精选，发现美图，装点屏幕</p>\n          <div class="footer-contact"><h4>联系</h4><ul>\n'
    + '            <li><a href="mailto:' + CONTACT_EMAIL + '">' + CONTACT_EMAIL + '</a></li>\n            <li><a href="https://antucao.com" target="_blank" rel="noopener">反馈 / 其他 → antucao.com</a></li>\n          </ul></div>\n        </div>\n'
    + '        <div class="footer-col"><h4>站点</h4><ul>\n'
    + '          <li><a href="/">首页</a></li>\n          <li><a href="/browse.html">全部图片</a></li>\n          <li><a href="/rank.html">热门排行</a></li>\n          <li><a href="/report.html">访问热榜</a></li>\n          <li><a href="/category.html">分类浏览</a></li>\n          <li><a href="/favorites.html">我的收藏</a></li>\n          <li><a href="/about.html">关于与免责</a></li>\n        </ul></div>\n'
    + '        <div class="footer-col"><h4>更多站点</h4>\n<ul>\n' + more + '\n</ul></div>\n      </div>\n'
    + '      <div class="container"><div class="ad-slot" data-ad-slot="footer"></div></div>\n'
    + '      <div class="footer-bottom"><span>© 2026 ' + SITE_NAME + '</span><div class="footer-links"><a href="https://beian.miit.gov.cn/" target="_blank" rel="noopener">京ICP备18062653号-23</a>'
    + (GONGAN ? '<a href="https://www.beian.gov.cn/portal/registerSystemInfo?recordcode=' + GONGAN.replace(/\D/g, '') + '" target="_blank" rel="noopener noreferrer">' + GONGAN + '</a>' : '')
    + '</div></div>\n    </div>\n  </footer>\n';
}

function renderScripts() {
  return '  <script src="/assets/js/tracker.js" defer></script>\n'
    + '  <script src="/assets/js/app.js" defer></script>\n'
    + '  <script>window.AdSlotsConfig={site:"img-fangkelianmeng",fallbackSrc:\'/data/ad-slots.json\'};</script>\n'
    + '  <script src="/assets/js/coupon-slot.js" defer></script>\n'
    + '  <script src="/assets/js/ad-slots.js" defer></script>\n';
}

function renderShell(o) {
  return renderHead(o)
    + '<body data-page="' + (o.page || 'seo') + '" data-theme-default="light">\n'
    + '  <a class="skip-link" href="#main">跳到主内容</a>\n'
    + '  <script>(function(){try{var t=localStorage.getItem(\'mrx_theme\')||document.documentElement.getAttribute(\'data-theme-default\')||\'light\';document.documentElement.setAttribute(\'data-theme\',t);}catch(e){}})();</script>\n'
    + '  <script>window.TrackerConfig={"endpoint":"https://api.xuyiheng.com/api/v1/public/track","project":"img-fangkelianmeng","terminal":"web"};</script>\n\n'
    + renderHeader(o.activeNav) + '\n'
    + o.body + '\n'
    + renderFooter() + '\n'
    + renderScripts()
    + '</body>\n</html>\n';
}

/* ------------------------------ 卡片渲染 ------------------------------ */
// WO-394：alt 兜底链——生成 alt → title → 首标签 → 原图文件名，保证 SSG 卡 alt 非空且互异。
function cardAlt(item) {
  if (item.alt && String(item.alt).trim()) return String(item.alt).trim();
  if (item.title && String(item.title).trim()) return String(item.title).trim();
  var tags = item.tag || item.tags;
  if (Array.isArray(tags) && tags.length && String(tags[0]).trim()) return String(tags[0]).trim();
  var url = imgUrl(item) || '';
  var file = String(url).split(/[?#]/)[0].split('/').pop() || '';
  return file || '壁纸图片';
}
// 运行时可跳转详情的卡片带 data-detail，静态卡片直接渲染为 <a href>
function staticCard(item, detailSet, eager) {
  var href = detailSet[item._id] ? ('/p/' + item._id + '.html') : ('/browse.html?type=' + xenc(item.type && item.type[0] ? item.type[0] : ''));
  var w = parseInt(item.width, 10) || 400, h = parseInt(item.height, 10) || 300;
  var ratio = w / h; if (ratio < 0.3) ratio = 0.3; if (ratio > 4) ratio = 4;
  var tags = (item.tag || []).slice(0, 3).map(function (t) { return '<span class="gm-tag">' + esc(t) + '</span>'; }).join('');
  var avif = thumbUrlAvif(item);
  var raw = imgUrl(item);
  var webp = isOssUrl(raw) ? [400, 800].map(function (width) { return ossResize(raw, width) + ' ' + width + 'w'; }).join(', ') : (raw ? raw + ' 1x, ' + raw + ' 2x' : '');
  // 与 gallery.css 的 .gm-grid 列断点对齐：≤1200 4 列 / ≤980 3 列 / ≤720 2 列 / ≤480 仍 2 列。
  var sizes = '(max-width: 480px) 50vw, (max-width: 720px) 50vw, (max-width: 980px) 33vw, (max-width: 1200px) 25vw, 320px';
  // 首屏前 6 张立即加载，避免「筛选收起后卡片已进视口但还在懒加载」出现空白。
  var loadingAttr = 'loading="' + (eager ? 'eager' : 'lazy') + '"' + (eager ? ' fetchpriority="high"' : '');
  // WO-219 消费腿（预渲染与 gallery.js 运行时同口径）：alt 优先取 API 附上的生成值（rank/sample 都走
  //   service 的 _attachAlt），title 只作兜底，去掉通用 '壁纸' 占位词；JSON-LD 的 name 与面包屑仍用 title。
  var srcsetAttr = webp ? ' srcset="' + escAttr(webp) + '"' : '';
  var imageAttrs = srcsetAttr + ' sizes="' + sizes + '" alt="' + escAttr(cardAlt(item)) + '" width="' + w + '" height="' + h + '" ' + loadingAttr + ' decoding="async" referrerpolicy="no-referrer" style="aspect-ratio:' + ratio.toFixed(4) + '"';
  var imgHtml = avif
    ? '<picture><source srcset="' + escAttr(avif) + '" type="image/avif"><source srcset="' + escAttr(webp) + '" type="image/webp"><img src="' + escAttr(thumbUrl(item)) + '"' + imageAttrs + '></picture>'
    : '<img src="' + escAttr(thumbUrl(item)) + '"' + imageAttrs + '>';
  return '<a class="gm-card" href="' + escAttr(href) + '">'
    + imgHtml
    + '<div class="gm-overlay"><div class="gm-overlay-title">' + esc(item.title || '未命名壁纸') + '</div>'
    + '<div class="gm-overlay-meta">' + (item.width && item.height ? '<span>' + esc(item.width) + '×' + esc(item.height) + '</span>' : '') + '</div>'
    + (tags ? '<div class="gm-tags">' + tags + '</div>' : '')
    + '</div></a>';
}

// WO-155：列表页（首页 / browse / rank）首屏预渲染上限。全站 33 万图仍走
// gallery.js 运行时取数，此处仅把首屏若干张热门图静态写入 #gmGrid，供无 JS
// 爬虫抓取首屏（运行时 JS 会 innerHTML='' 覆盖，不影响交互），与分类/详情页同口径。
const LIST_PRERENDER = 12;

// 幂等注入：用 SSG:GRID 标记包裹首屏卡片，重跑只替换标记内内容，不叠加。
// 锚点为仓库内三页的 `<div id="gmGrid" class="gm-grid"></div>`（构建前为空壳）。
function injectListGrid(file, items, detailSet, limit) {
  if (!fs.existsSync(file)) return 0;
  var html = fs.readFileSync(file, 'utf8');
  var inner = items.slice(0, limit).map(function (it, i) { return staticCard(it, detailSet, i < 6); }).join('\n          ');
  var block = '<!--SSG:GRID-START-->\n          ' + inner + '\n        <!--SSG:GRID-END-->';
  if (/<!--SSG:GRID-START-->[\s\S]*?<!--SSG:GRID-END-->/.test(html)) {
    html = html.replace(/<!--SSG:GRID-START-->[\s\S]*?<!--SSG:GRID-END-->/, block);
  } else {
    var replaced = html.replace(/<div id="gmGrid" class="gm-grid"><\/div>/,
      '<div id="gmGrid" class="gm-grid">' + block + '</div>');
    if (replaced === html) return 0; // 锚点未命中（页面结构已变）→ 不动文件
    html = replaced;
  }
  fs.writeFileSync(file, html, 'utf8');
  return Math.min(items.length, limit);
}

/* ------------------------------ 分类落地页 ------------------------------ */
/* 分类页 SEO 正文与 FAQ 模板（可见文本与 FAQPage 同源，随分类名/数量定制） */
function catSeoIntro(name, total, desc) {
  return name + '高清壁纸专区汇集 ' + total + ' 张精选图片'
    + (desc ? ('（' + desc + '）') : '')
    + '，持续更新。你可以在这里按缩略图快速预览，点进任意一张图片的详情页查看分辨率、格式与文件大小，并下载原图用作电脑或手机桌面背景。想浏览更多同类美图，可通过顶部「分类」导航或画廊查看。';
}
function catSeoFaq(name) {
  return [
    [name + '壁纸都有哪些尺寸和分辨率？', '本页' + name + '高清壁纸包含多种常见分辨率，适配桌面与手机屏幕；每张详情页都标注了尺寸、格式与文件大小，可按自己的屏幕挑选。'],
    ['如何下载' + name + '壁纸？', '点进任意一张图片的详情页即可查看并下载原图；全站图片支持免费浏览。'],
    [name + '壁纸可以用于商用吗？', '请查看具体图片详情页标注的来源与授权说明，商用前务必确认其可用范围，以免产生侵权风险。']
  ];
}

function genCategoryPage(cat, items, detailSet) {
  var slug = cat.slug, name = cat.name;
  var total = (cat._pagination && cat._pagination.total) || items.length;
  var title = name + '壁纸 · 高清' + name + '图片大全 | ' + SITE_NAME;
  var desc = SITE_NAME + ' ' + name + '高清壁纸精选（' + total + ' 张）：' + cat.desc;
  var keywords = name + '壁纸,高清' + name + ',' + name + '图片,' + name + '桌面壁纸';
  var canonical = '/category/' + slug + '.html';

  var grid = items.map(function (it) { return staticCard(it, detailSet); }).join('\n          ');
  var otherCats = CATS.filter(function (c) { return c.slug !== slug; }).map(function (c) {
    return '<a class="btn btn-ghost" href="/category/' + c.slug + '.html">' + esc(c.name) + '</a>';
  }).join(' ');

  var breadcrumb = {
    '@context': 'https://schema.org', '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: '首页', item: SITE_URL + '/' },
      { '@type': 'ListItem', position: 2, name: '分类', item: SITE_URL + '/category.html' },
      { '@type': 'ListItem', position: 3, name: name, item: SITE_URL + canonical },
    ],
  };
  var collection = {
    '@context': 'https://schema.org', '@type': 'CollectionPage',
    name: name + '壁纸', description: desc, url: SITE_URL + canonical, inLanguage: 'zh-CN',
    isPartOf: { '@type': 'WebSite', name: SITE_NAME, url: SITE_URL },
  };
  var itemList = {
    '@context': 'https://schema.org', '@type': 'ItemList',
    numberOfItems: total,
    itemListElement: items.slice(0, CATEGORY_ABOVE).map(function (it, i) {
      return { '@type': 'ListItem', position: i + 1, url: SITE_URL + '/p/' + it._id + '.html' };
    }),
  };
  var faqPairs = catSeoFaq(name);
  var faqLd = {
    '@context': 'https://schema.org', '@type': 'FAQPage', inLanguage: 'zh-CN',
    mainEntity: faqPairs.map(function (qa) {
      return { '@type': 'Question', name: qa[0], acceptedAnswer: { '@type': 'Answer', text: qa[1] } };
    }),
  };
  var jsonld = ld([collection, breadcrumb, itemList, faqLd]);

  var faqHtml = faqPairs.map(function (qa) {
    return '        <details>\n          <summary>' + esc(qa[0]) + '</summary>\n          <p>' + esc(qa[1]) + '</p>\n        </details>';
  }).join('\n');
  var seoText =
    '    <section class="section"><div class="container">\n'
    + '      <div class="section-head left"><h2>关于' + esc(name) + '壁纸</h2></div>\n'
    + '      <p>' + esc(catSeoIntro(name, total, cat.desc)) + '</p>\n'
    + '      <div class="section-head left mt-32"><h2>常见问题</h2></div>\n'
    + faqHtml + '\n'
    + '    </div></section>\n';

  var body = '  <main id="main">\n    <section class="section hero">\n      <div class="container">\n'
    + '        <span class="eyebrow">分类 · ' + esc(name) + '</span>\n        <h1>' + esc(name) + '高清壁纸</h1>\n'
    + '        <p class="hero-sub">' + esc(cat.desc) + '</p>\n      </div>\n    </section>\n'
    + '    <section class="section"><div class="container"><div class="coupon-slot" data-coupon-slot="strip"></div></div></section>\n'
    + '    <section class="section"><div class="container">\n'
    + '      <div class="section-head left"><h2>' + esc(name) + '精选（共 ' + total + ' 张）</h2></div>\n'
    + '      <div class="gm-grid">\n          ' + grid + '\n      </div>\n'
    + '      <div class="btn-row center mt-32"><a class="btn btn-primary" href="/browse.html?type=' + xenc(slug) + '">在画廊中浏览全部 ' + esc(name) + ' →</a></div>\n'
    + '      <div class="section-head left mt-32"><h2>其他分类</h2></div>\n<div class="btn-row">' + otherCats + '</div>\n'
    + '    </div></section>\n'
    + seoText
    + '  </main>\n';

  return { file: path.join(ROOT, 'category', slug + '.html'), rel: canonical, title: title, changefreq: 'weekly', priority: '0.8',
    html: renderShell({ title: title, desc: desc, keywords: keywords, canonical: canonical, jsonld: jsonld, body: body, activeNav: 'category', page: 'category-landing' }) };
}

/* ------------------------------ 图片详情页 ------------------------------ */
function genDetailPage(item, detailSet, siblings) {
  var id = item._id;
  var catSlug = item.type && item.type[0] ? item.type[0] : '';
  var catName = (item.typeList && item.typeList[0] && item.typeList[0].name) || catSlug || '壁纸';
  var title = (item.title || '高清壁纸') + ' · ' + catName + ' | ' + SITE_NAME;
  var rawDesc = item.desc || (item.title + ' 高清壁纸' + (item.width && item.height ? ('，分辨率 ' + item.width + '×' + item.height) : ''));
  var desc = String(rawDesc).slice(0, 120);
  var keywords = [catName].concat(item.tag || []).concat([item.title]).filter(Boolean).join(',');
  var canonical = '/p/' + id + '.html';
  var big = bigUrl(item);
  var bigAvif = bigUrlAvif(item);
  // 接力入口：详情页是纯静态（不加载 gallery.js），链接必须构建期落好；
  // paletteLink 判定不可接力（域名无 ACAO / 非图片 / 超长）时返回 ''，此处就不给按钮。
  var relayHref = GmRelay.paletteLink(imgUrl(item));

  var metaParts = [];
  if (item.width && item.height) metaParts.push('分辨率 ' + esc(item.width) + '×' + esc(item.height));
  if (item.format) metaParts.push(esc(item.format));
  if (item.size) metaParts.push(fmtSize(item.size));
  if (item.counts) {
    if (item.counts.view) metaParts.push('浏览 ' + fmtCount(item.counts.view));
    if (item.counts.download) metaParts.push('下载 ' + fmtCount(item.counts.download));
    if (item.counts.like) metaParts.push('点赞 ' + fmtCount(item.counts.like));
  }
  var metaHtml = metaParts.join(' · ');
  var tagsHtml = (item.tag || []).slice(0, 8).map(function (t) { return '<span class="gm-tag">' + esc(t) + '</span>'; }).join(' ');

  var related = (siblings || []).filter(function (s) { return s._id !== id; }).slice(0, 8)
    .map(function (s) { return staticCard(s, detailSet); }).join('\n          ');

  var breadcrumb = {
    '@context': 'https://schema.org', '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: '首页', item: SITE_URL + '/' },
      { '@type': 'ListItem', position: 2, name: catName, item: SITE_URL + '/category/' + catSlug + '.html' },
      { '@type': 'ListItem', position: 3, name: item.title || '壁纸', item: SITE_URL + canonical },
    ],
  };
  var imageObj = {
    '@context': 'https://schema.org', '@type': 'ImageObject',
    name: item.title || '高清壁纸', contentUrl: imgUrl(item), url: SITE_URL + canonical,
    inLanguage: 'zh-CN',
  };
  if (item.width && parseInt(item.width, 10)) imageObj.width = String(item.width);
  if (item.height && parseInt(item.height, 10)) imageObj.height = String(item.height);
  if (item.caption || item.desc) imageObj.caption = String(item.caption || item.desc).slice(0, 200);
  var jsonld = ld([imageObj, breadcrumb]);

  var opUrl = API_BASE + '/operation?mainUrl=' + xenc(MAIN_URL);
  var body = '  <main id="main">\n    <section class="section" style="padding-top:24px">\n      <div class="container" style="max-width:960px">\n'
    + '        <nav class="gm-crumb" aria-label="面包屑"><a href="/">首页</a> / <a href="/category.html">分类</a>'
    + (catSlug ? ' / <a href="/category/' + esc(catSlug) + '.html">' + esc(catName) + '</a>' : '') + ' / <span>' + esc(item.title || '壁纸') + '</span></nav>\n'
    + '        <h1 style="margin:8px 0 4px">' + esc(item.title || '高清壁纸') + '</h1>\n'
    + (item.desc ? '        <p class="hero-sub">' + esc(item.desc) + '</p>\n' : '')
    + '        <p class="muted" style="margin:6px 0">' + metaHtml + '</p>\n'
    + (tagsHtml ? '        <div class="gm-tags" style="opacity:1;margin:6px 0 16px">' + tagsHtml + '</div>\n' : '')
    + '        <figure style="margin:0 0 16px">' + (bigAvif
        ? '<picture><source srcset="' + escAttr(bigAvif) + '" type="image/avif"><img src="' + escAttr(big) + '" alt="' + escAttr(item.alt || item.title || '') + '"' + (item.width && item.height ? ' width="' + esc(item.width) + '" height="' + esc(item.height) + '"' : '') + ' decoding="async" referrerpolicy="no-referrer" style="width:100%;height:auto;border-radius:12px;display:block"></picture>'
        : '<img src="' + escAttr(big) + '" alt="' + escAttr(item.alt || item.title || '') + '"' + (item.width && item.height ? ' width="' + esc(item.width) + '" height="' + esc(item.height) + '"' : '') + ' decoding="async" referrerpolicy="no-referrer" style="width:100%;height:auto;border-radius:12px;display:block">') + '</figure>\n'
    + '        <div class="btn-row">\n'
    + '          <a class="btn btn-primary" href="' + escAttr(imgUrl(item)) + '" target="_blank" rel="noopener" download onclick=\'try{fetch("' + opUrl + '",{method:"POST",mode:"cors",keepalive:true,headers:{"Content-Type":"application/json"},body:JSON.stringify({img_id:"' + id.replace(/[^0-9a-fA-F]/g, "") + '",type:"download",inc:1})})}catch(e){}\'>⤓ 下载原图</a>\n'
    + (catSlug ? '          <a class="btn btn-ghost" href="/category/' + esc(catSlug) + '.html">更多' + esc(catName) + '壁纸 →</a>\n' : '')
    + (relayHref ? '          <a class="btn btn-ghost" href="' + escAttr(relayHref) + '" target="_blank" rel="noopener">到 cs调色盘 取主色 →</a>\n' : '')
    + '        </div>\n'
    + '        <div class="ad-slot" data-ad-slot="inline" style="margin:20px 0"></div>\n'
    + (related ? '        <div class="section-head left mt-32"><h2>同类推荐</h2></div>\n        <div class="gm-grid">\n          ' + related + '\n        </div>\n' : '')
    + '      </div>\n    </section>\n  </main>\n';

  return { file: path.join(ROOT, 'p', id + '.html'), rel: canonical, title: title, changefreq: 'monthly', priority: '0.6',
    html: renderShell({ title: title, desc: desc, keywords: keywords, canonical: canonical, ogType: 'article', ogImage: big || undefined, jsonld: jsonld, body: body, activeNav: '', page: 'detail' }) };
}

/* ------------------------------ 缓存令牌 ------------------------------ */
// WO-244：slot 资源版本令牌升级为「内容哈希」。
// 日期戳 BUILD_VERSION 只按天变化，同一天内改一字节 slot 源码，回访用户仍命中 1y immutable
// 旧缓存（nginx.conf L20-23）。改为对 assets/js 下 slot 源文件取 sha256 前 10 位作令牌，
// 与两 manifest 站的 fingerprint manifest token 同算法：源码一变令牌即变，回访下次可见。
// 集合与 packages/site-sdk/sync.js 的 WEB_SDKS + slot-loader 合并加载器对齐。
// 收藏数据层与画廊也按内容哈希失效，避免同一天发布后回访用户继续使用旧收藏逻辑。
// WO-400（2026-12-09）：站点 CSS 曾因日期戳在同日二次部署后仍被 CDN 以旧 ?v= 缓存命中
// （源站 main.css 已含 44px 修复，带 ?v=2026.12.09 的响应仍是旧版）。故 CSS 与全部 JS
// 一律走内容哈希，只有 detail-set.js 例外（与生成页同批产出、必须常新）。
function assetContentHash(rel) {
  var abs = path.join(ROOT, rel.replace(/^\//, ''));
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex').slice(0, 10);
  } catch (e) {
    return null; // 源文件缺失时回落到日期戳，不制造 404
  }
}
function stampAssets(htmlFile) {
  var html = fs.readFileSync(htmlFile, 'utf8');
  html = html.replace(/href="(\/assets\/css\/[^"?]+)(\?[^"]*)?"/g, function (m, p1) {
    return 'href="' + p1 + '?v=' + (assetContentHash(p1) || BUILD_VERSION) + '"';
  });
  // detail-set.js 不盖版本令牌：它与生成页同批产出、必须常新，
  // 若随日级版本缓存会把灯箱「查看详情」链到已清退的旧详情页（304 最长一天）
  html = html.replace(/src="(\/assets\/js\/[^"?]+)(\?[^"]*)?"/g, function (m, p1) {
    if (/\/detail-set\.js$/.test(p1)) return 'src="' + p1 + '"';
    return 'src="' + p1 + '?v=' + (assetContentHash(p1) || BUILD_VERSION) + '"';
  });
  html = html.replace(/data-build="[^"]*"/g, 'data-build="' + BUILD_VERSION + '"');
  fs.writeFileSync(htmlFile, html, 'utf8');
}
function stampDir(dir, filter) {
  if (!fs.existsSync(dir)) return 0;
  var n = 0;
  fs.readdirSync(dir).forEach(function (f) {
    if (!/\.html$/.test(f)) return;
    if (filter && !filter(f)) return;
    stampAssets(path.join(dir, f)); n++;
  });
  return n;
}

/* ------------------------------ Sitemap ------------------------------ */
function refreshSitemap(extraPages) {
  var seen = {};
  var pages = [
    { loc: '/', changefreq: 'daily', priority: '1.0' },
    { loc: '/browse.html', changefreq: 'daily', priority: '0.9' },
    { loc: '/rank.html', changefreq: 'daily', priority: '0.9' },
    { loc: '/report.html', changefreq: 'monthly', priority: '0.6' },
    { loc: '/category.html', changefreq: 'weekly', priority: '0.8' },
    { loc: '/about.html', changefreq: 'monthly', priority: '0.4' },
  ].concat(extraPages || []).filter(function (p) {
    if (!p || !p.loc || seen[p.loc]) return false;
    seen[p.loc] = true;
    return true;
  });

  var xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';
  pages.forEach(function (p) {
    xml += '  <url>\n';
    xml += '    <loc>' + SITE_URL + p.loc + '</loc>\n';
    xml += '    <changefreq>' + p.changefreq + '</changefreq>\n';
    xml += '    <priority>' + p.priority + '</priority>\n';
    xml += '  </url>\n';
  });
  xml += '</urlset>\n';
  fs.writeFileSync(path.join(ROOT, 'sitemap.xml'), xml, 'utf8');
  return pages.length;
}

/* ------------------------------ Image Sitemap ------------------------------ */
// 图片型站点补全 image sitemap（Google 图片索引弱）：每个详情页对应一张原图，
// 与 genDetailPage 同口径取 imgUrl（原图，非裁剪 resize）作 image:loc；detail 集合即 p/ 全集。
function refreshImageSitemap(items) {
  if (!items || !items.length) return 0;
  var xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n';
  items.forEach(function (it) {
    var loc = imgUrl(it);
    if (!loc) return;
    xml += '  <url>\n';
    xml += '    <loc>' + esc(SITE_URL + '/p/' + it._id + '.html') + '</loc>\n';
    xml += '    <image:image>\n';
    xml += '      <image:loc>' + escAttr(loc) + '</image:loc>\n';
    if (it.title) xml += '      <image:title>' + esc(String(it.title).slice(0, 200)) + '</image:title>\n';
    if (it.desc) xml += '      <image:caption>' + esc(String(it.desc).slice(0, 200)) + '</image:caption>\n';
    xml += '    </image:image>\n';
    xml += '  </url>\n';
  });
  xml += '</urlset>\n';
  fs.writeFileSync(path.join(ROOT, 'image-sitemap.xml'), xml, 'utf8');
  return items.length;
}

/* ------------------------------ 收录观测台账同步 ------------------------------ */
// 保持 data/index-observation.json 的 URL 与 sitemap 一一对应：
// 新增条目补入（indexed 一律 unknown），sitemap 里已移除的旧 URL 条目删除，保留既有状态字段
function syncObservation(relLocs) {
  var obsPath = path.join(ROOT, 'data', 'index-observation.json');
  var obs;
  try { obs = JSON.parse(fs.readFileSync(obsPath, 'utf8')); } catch (e) { return; }
  var wanted = {};
  relLocs.forEach(function (r) { wanted[SITE_URL + r] = true; });
  var kept = (obs.entries || []).filter(function (e) { return wanted[e.url]; });
  var haveIds = {};
  kept.forEach(function (e) { haveIds[e.url] = true; });
  relLocs.forEach(function (r) {
    var url = SITE_URL + r;
    if (!haveIds[url]) {
      kept.push({ url: url, lang: 'zh', type: r.indexOf('/p/') === 0 ? 'image' : (r.indexOf('/category/') === 0 ? 'category' : 'page'), http_status: '', in_sitemap: true, indexed: 'unknown', checked_at: '', submitted_at: '' });
      haveIds[url] = true;
    }
  });
  obs.entries = kept;
  obs.updated = BUILD_VERSION.replace(/\./g, '-');
  fs.writeFileSync(obsPath, JSON.stringify(obs, null, 2) + '\n', 'utf8');
  return kept.length;
}

// API 部分失败时，image sitemap 也要保留未被本轮重选覆盖的旧详情页图片条目（maxAdd 限幅防提交面回胀）。
function mergeImageSitemap(items, oldXml, maxAdd) {
  var keepIds = {};
  (items || []).forEach(function (it) { keepIds[it._id] = true; });
  var file = path.join(ROOT, 'image-sitemap.xml');
  var old = oldXml || '';
  var blocks = old.match(/  <url>[\s\S]*?<\/url>/g) || [];
  var add = blocks.filter(function (b) {
    var m = /<loc>https:\/\/img\.fangkelianmeng\.com\/p\/([0-9a-f]{32})\.html<\/loc>/.exec(b);
    return m && !keepIds[m[1]];
  });
  if (Number.isFinite(maxAdd)) add = add.slice(0, Math.max(0, maxAdd));
  if (!add.length) return 0;
  fs.writeFileSync(file, old.replace('</urlset>', add.join('\n') + '\n</urlset>'), 'utf8');
  return add.length;
}

// WO-155 产物门禁：列表页首屏必须有静态卡且全部指向在册详情页，类目页产物非空。
// 失败即中断构建，避免「空 body / 死链」被 CI 同步上线；与 API 降级路径共用。
function checkSsgArtifacts() {
  var stats = { list: {}, category: 0, detailLinks: 0 };
  [ 'index.html', 'browse.html', 'rank.html' ].forEach(function (f) {
    var html = fs.readFileSync(path.join(ROOT, f), 'utf8');
    var m = /<!--SSG:GRID-START-->([\s\S]*?)<!--SSG:GRID-END-->/.exec(html);
    if (!m) throw new Error(f + ' 缺 SSG:GRID 标记');
    var ids = [];
    var re = /<a class="gm-card" href="\/p\/([0-9a-f]{32})\.html"/g;
    var hit;
    while ((hit = re.exec(m[1]))) ids.push(hit[1]);
    if (ids.length < LIST_PRERENDER) throw new Error(f + ' 首屏静态卡不足 ' + LIST_PRERENDER + '（实得 ' + ids.length + '）');
    ids.forEach(function (id) {
      if (!fs.existsSync(path.join(ROOT, 'p', id + '.html'))) throw new Error(f + ' 静态卡指向不存在的详情页 /p/' + id + '.html');
    });
    stats.list[f] = ids.length;
    stats.detailLinks += ids.length;
  });
  var sm = fs.readFileSync(path.join(ROOT, 'sitemap.xml'), 'utf8');
  var locs = (sm.match(/<loc>([^<]+)<\/loc>/g) || []).map(function (s) { return s.replace(/<\/?loc>/g, ''); });
  locs.filter(function (u) { return /\/category\/[^/]+\.html$/.test(u); }).forEach(function (u) {
    var rel = u.replace(SITE_URL, '');
    var file = path.join(ROOT, rel);
    if (!fs.existsSync(file)) throw new Error('sitemap 类目页无产物：' + rel);
    var html = fs.readFileSync(file, 'utf8');
    if (!/<a class="gm-card"/.test(html)) throw new Error('类目页首屏无静态卡：' + rel);
    stats.category++;
  });
  return stats;
}

/* ------------------------------ 选品 ------------------------------ */
// WO-187：精选集数量校正。旧实现「类内顺序 + 严格门槛（title + desc|tag）」去重后
// 常只剩几十张（线上 72、仓库一度 49），与 README / sitemap / 台账声明的 121 不符。
// 改为先汇总去重候选并按质量分级排序（高质量优先），再取满 DETAIL_TARGET；
// 放宽到「有 title 即入选」，避免长尾分类被整体丢弃，仍受 DETAIL_LIMIT 硬上限约束。
function pickDetailIds(itemsByCat) {
  var seen = {};
  var cands = [];
  function quality(it) {
    if (!it || !it._id || !(it.title && String(it.title).trim())) return 0;
    var q = 1;                                  // 有标题即可入选
    if (it.desc) q++;                           // 有描述 +1
    if (it.tag && it.tag.length) q++;           // 有标签 +1
    return q;
  }
  // 先把全局下载榜（cat __global__）排前，再各类；i 记录原始顺序用于同分稳定排序
  var order = Object.keys(itemsByCat);
  order.sort(function (a, b) { return (a === '__global__' ? -1 : 1) - (b === '__global__' ? -1 : 1); });
  order.forEach(function (key) {
    (itemsByCat[key] || []).forEach(function (it) {
      if (!it || !it._id || seen[it._id]) return;
      var q = quality(it);
      if (!q) return;
      seen[it._id] = true;
      cands.push({ it: it, q: q, i: cands.length });
    });
  });
  cands.sort(function (a, b) { return b.q - a.q || a.i - b.i; });
  var limit = Math.min(DETAIL_LIMIT, DETAIL_TARGET);
  return cands.slice(0, limit).map(function (c) { return c.it; });
}

// 收录率战役：/p/ 提交面收敛（indexObs 实测 300 条 /p/ 收录率 0%，分母膨胀的主因）。
// 入选条件（任一）：有真实热度（download|like|view>0）、质量三全（title+desc+tag）、
// 全局下载榜前 SUBMIT_GLOBAL_TOP；每类目≤ SUBMIT_PER_CAT，总量≤ SUBMIT_TARGET。
// picked 已按质量降序，这里顺序扫描取满即止，同分保留原序。
function pickSubmitIds(picked, itemsByCat) {
  var globalRank = {};
  (itemsByCat.__global__ || []).forEach(function (it, idx) {
    if (it && it._id && !(it._id in globalRank)) globalRank[it._id] = idx;
  });
  var perCat = {};
  var out = [];
  picked.forEach(function (it) {
    var counts = it.counts || {};
    var heat = (Number(counts.download) || 0) > 0 || (Number(counts.like) || 0) > 0 || (Number(counts.view) || 0) > 0;
    var full = !!(it.title && String(it.title).trim() && it.desc && it.tag && it.tag.length);
    var hot = Object.prototype.hasOwnProperty.call(globalRank, it._id) && globalRank[it._id] < SUBMIT_GLOBAL_TOP;
    if (!heat && !full && !hot) return;
    var cat = (it.type && it.type[0]) || '';
    perCat[cat] = (perCat[cat] || 0) + 1;
    if (perCat[cat] > SUBMIT_PER_CAT) return;
    out.push(it);
  });
  return out.slice(0, SUBMIT_TARGET);
}

/* ------------------------------ WO-386 场景取图入口 ------------------------------ */
// 场景入口只复用本轮已从现有中台图源拉取的图片：按 data/scenes.json 关键词筛选标题/标签，
// 不新增图源、不新建数据表、不增加人工标注；下载两档用现有 OSS resize 参数生成。
function sceneItems(scene, pool) {
  var seen = {};
  var hits = [];
  var fallback = [];
  (pool || []).forEach(function (it) {
    if (!it || !it._id || seen[it._id]) return;
    seen[it._id] = true;
    var text = [ it.title, it.alt, it.desc ].concat(it.tag || it.tags || []).join(' ');
    if (scene.keywords.some(function (kw) { return text.indexOf(kw) >= 0; })) hits.push(it);
    if ((it.type || []).indexOf(scene.fallbackType) >= 0) fallback.push(it);
  });
  var list = hits.length >= 24 ? hits : hits.concat(fallback.filter(function (it) { return hits.indexOf(it) < 0; }));
  return list;
}

function genScenePage(scene, items, detailSet, pageIndex, totalPages) {
  var pageSize = 24;
  var name = scene.name;
  var rel = '/scene/' + scene.slug + (pageIndex > 1 ? '-' + pageIndex : '') + '.html';
  var canonical = SITE_URL + rel;
  var title = name + '壁纸场景取图 · ' + (pageIndex > 1 ? '第 ' + pageIndex + ' 页 · ' : '') + '高清图片 | ' + SITE_NAME;
  var desc = SITE_NAME + name + '场景壁纸，按现有图库标题与标签筛选，适配手机与桌面；每张图可切换两档尺寸下载。';
  var grid = items.map(function (it, i) { return staticCard(it, detailSet, i < 6); }).join('\n          ');
  var pager = [];
  for (var i = 1; i <= totalPages; i++) {
    pager.push(i === pageIndex
      ? '<span aria-current="page">' + i + '</span>'
      : '<a href="/scene/' + scene.slug + (i > 1 ? '-' + i : '') + '.html">' + i + '</a>');
  }
  var downloads = items.slice(0, 6).map(function (it) {
    var raw = imgUrl(it);
    if (!raw) return '';
    var phone = isOssUrl(raw) ? ossResize(raw, 1080) : raw;
    var desktop = isOssUrl(raw) ? ossResize(raw, 1920) : raw;
    return '        <li>' + esc(it.title || cardAlt(it)) + ' · <a href="' + escAttr(phone) + '" download>手机 1080</a> / <a href="' + escAttr(desktop) + '" download>桌面 1920</a></li>';
  }).filter(Boolean).join('\n');
  var itemList = { '@context': 'https://schema.org', '@type': 'ItemList', numberOfItems: items.length,
    itemListElement: items.slice(0, pageSize).map(function (it, i) { return { '@type': 'ListItem', position: i + 1, url: SITE_URL + '/p/' + it._id + '.html' }; }) };
  var collection = { '@context': 'https://schema.org', '@type': 'CollectionPage', name: name + '壁纸', description: desc, url: canonical, inLanguage: 'zh-CN' };
  var crumb = { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [
    { '@type': 'ListItem', position: 1, name: '首页', item: SITE_URL + '/' },
    { '@type': 'ListItem', position: 2, name: '分类', item: SITE_URL + '/category.html' },
    { '@type': 'ListItem', position: 3, name: name, item: SITE_URL + '/scene/' + scene.slug + '.html' },
  ] };
  var body = '  <main id="main">\n    <section class="section hero"><div class="container">\n'
    + '      <span class="eyebrow">场景 · ' + esc(name) + '</span><h1>' + esc(name) + '壁纸取图</h1>\n'
    + '      <p class="hero-sub">' + esc(scene.desc) + '</p>\n'
    + '      <div class="btn-row"><a class="btn btn-ghost" href="/category.html">全部分类</a><a class="btn btn-ghost" href="/scene/other.html">其他场景</a></div>\n'
    + '    </div></section>\n'
    + '    <section class="section"><div class="container">\n'
    + '      <div class="section-head left"><h2>' + esc(name) + '精选 · 第 ' + pageIndex + '/' + totalPages + ' 页</h2></div>\n'
    + '      <div class="gm-grid">\n          ' + grid + '\n      </div>\n'
    + '      <nav class="btn-row center mt-32" aria-label="分页">' + pager.join(' ') + '</nav>\n'
    + '      <div class="section-head left mt-32"><h2>两档尺寸下载（前 6 张）</h2></div>\n<ul class="gm-tag">' + downloads + '</ul>\n'
    + '    </div></section>\n  </main>\n';
  return { file: path.join(ROOT, 'scene', rel.replace(/^\/scene\//, '')), rel: rel, title: title, changefreq: 'weekly', priority: '0.7',
    html: renderShell({ title: title, desc: desc, keywords: name + '壁纸,' + name + '场景,' + SITE_NAME, canonical: rel,
      jsonld: ld([collection, crumb, itemList]), body: body, activeNav: 'category', page: 'category-landing' }) };
}

/* ------------------------------ 主流程 ------------------------------ */
async function main() {
  console.log('Building main-img v' + BUILD_VERSION + '...\n');

  try { CATS = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'categories.json'), 'utf8')).categories || []; }
  catch (e) { CATS = []; }

  // 1. 枚举库内真实分类码（sample 抽样 typeList），再逐类拉下载榜
  //    （失败非致命 → 降级为只重写主页面 sitemap）
  //    sample 是随机抽样，长尾分类未必每轮都命中；用 data/type-registry.json 累计登记历史命中的码，
  //    避免落地页因抽样波动被反复生成/清退（收录抖动）；仅当某码 rank 成功返回空才清退
  var realCodes = {}; // code -> name（API 字典实证，含历史登记）
  var regPath = path.join(ROOT, 'data', 'type-registry.json');
  try { Object.assign(realCodes, JSON.parse(fs.readFileSync(regPath, 'utf8')).codes || {}); }
  catch (e) { /* 首次构建无登记表 */ }
  var prevManifest = readPrevManifest();   // 仓库内上次成功构建的 URL 清单
  var failedSlugs = {};                    // API 拉取失败（非「确认空」）的分类
  var degraded = false;                    // 部分数据源失败 → 只增不删，沿用旧产物
  var sampleOk = false;
  try {
    for (var s = 0; s < 3; s++) {
      var samples = await fetchSample(100);
      samples.forEach(function (it) {
        (it.typeList || []).forEach(function (t) { if (t && t.code) realCodes[t.code] = t.name || t.code; });
      });
      sampleOk = true;
    }
    console.log('  分类码登记（含历史）' + Object.keys(realCodes).length + ' 个: ' + Object.keys(realCodes).join(', '));
  } catch (e) {
    console.log('  sample 枚举失败（非致命，用历史登记/categories.json 兜底）:', e.message);
  }

  var catDefs = {};
  CATS.forEach(function (c) { catDefs[c.slug] = c; });
  var activeSlugs = Object.keys(realCodes).length
    ? Object.keys(realCodes)
    : CATS.map(function (c) { return c.slug; });
  // 字典（categories.json）是分类落地页唯一收口口径：type-registry.json 中的历史码
  // （如 bing / military）不在字典内，其旧分类页应从 category/ 与 sitemap 清退，避免孤儿页与计数漂移。
  var dictSlugs = {};
  CATS.forEach(function (c) { dictSlugs[c.slug] = true; });
  function isStaleCategoryLoc(loc) {
    var m = /^\/category\/([^/]+)\.html$/.exec(String(loc || ''));
    return !!(m && !dictSlugs[m[1]]);
  }
  function cleanStaleCategoryPages() {
    var dir = path.join(ROOT, 'category');
    if (!fs.existsSync(dir)) return 0;
    var removed = 0;
    fs.readdirSync(dir).forEach(function (f) {
      if (/\.html$/.test(f) && isStaleCategoryLoc('/category/' + f)) {
        fs.unlinkSync(path.join(dir, f));
        removed++;
      }
    });
    if (removed) console.log('  清退字典外旧分类页 ' + removed + ' 个');
    return removed;
  }
  cleanStaleCategoryPages();

  var itemsByCat = {};   // slug -> list（下载榜头部，用于分类页 + 选品）
  var paginationByCat = {};
  var apiOk = false;
  var emptyConfirmed = {}; // rank 成功但空 → 确认无数据，可清退
  // WO-187：rank 单页受 API 上限（约 50 张）约束，22 类首页去重后带标题的图不足 121，
  // 故按 sort=download 追加拉取若干页扩大候选池；某页空即停，失败非致命。
  if (activeSlugs.length) {
    for (var i = 0; i < activeSlugs.length; i++) {
      var slug = activeSlugs[i];
      try {
        var first = await fetchRank({ type: slug, sort: 'download', pageSize: PER_CATEGORY_FETCH, page: 1 });
        var list = first.list.slice();
        for (var pg = 2; pg <= RANK_PAGES; pg++) {
          try {
            var rp = await fetchRank({ type: slug, sort: 'download', pageSize: PER_CATEGORY_FETCH, page: pg });
            if (!rp.list.length) break;
            list = list.concat(rp.list);
          } catch (e) { break; }
        }
        itemsByCat[slug] = list;
        paginationByCat[slug] = first.pagination;
        if (list.length) apiOk = true;
        else emptyConfirmed[slug] = true;
        console.log('  rank[' + slug + '] → ' + list.length + ' 张');
      } catch (e) {
        console.log('  rank[' + slug + '] 失败（非致命，沿用上次产物）:', e.message);
        failedSlugs[slug] = true;
        degraded = true;
        itemsByCat[slug] = [];
      }
    }
    // 全站热门（跨类补充）
    try {
      var g = await fetchRank({ sort: 'download', pageSize: PER_CATEGORY_FETCH, page: 1 });
      var glist = g.list.slice();
      for (var pg2 = 2; pg2 <= RANK_PAGES; pg2++) {
        try {
          var gp = await fetchRank({ sort: 'download', pageSize: PER_CATEGORY_FETCH, page: pg2 });
          if (!gp.list.length) break;
          glist = glist.concat(gp.list);
        } catch (e) { break; }
      }
      itemsByCat.__global__ = glist;
      if (glist.length) apiOk = true;
      console.log('  rank[全局] → ' + glist.length + ' 张');
    } catch (e) {
      itemsByCat.__global__ = [];
      degraded = true;
      console.log('  rank[全局] 失败（非致命，沿用上次产物）:', e.message);
    }
  }

  // WO-245：--dump-ids=<file> 导出候选池 _id 并集（预渲染消费面的超集：分类首屏 + 详情精选 + 同类推荐
  //   都从 itemsByCat 里选），供 main-api scripts/img-alt-batch.js --ids-file 定向生成 alt。
  //   只写指定文件，不影响构建产物本身；API 不可达（apiOk=false）时不导出空清单冒充覆盖。
  var dumpIdsArg = process.argv.find(function (a) { return a.indexOf('--dump-ids=') === 0; });
  if (dumpIdsArg && apiOk) {
    var idSet = {};
    Object.keys(itemsByCat).forEach(function (k) {
      (itemsByCat[k] || []).forEach(function (it) { if (it && it._id) idSet[it._id] = 1; });
    });
    var dumpPath = path.resolve(dumpIdsArg.slice('--dump-ids='.length));
    fs.writeFileSync(dumpPath, JSON.stringify(Object.keys(idSet)) + '\n', 'utf8');
    console.log('  [dump-ids] 候选池并集 ' + Object.keys(idSet).length + ' 个 id → ' + dumpPath);
  }

  var extraPages = [];
  var detailSet = {};

  if (apiOk) {
    fs.mkdirSync(path.join(ROOT, 'category'), { recursive: true });
    fs.mkdirSync(path.join(ROOT, 'p'), { recursive: true });

    // 2. 详情页精选集（构建全量 picked，提交面只取 submitPicked 子集）
    var picked = pickDetailIds(itemsByCat);
    var submitPicked = pickSubmitIds(picked, itemsByCat);
    var submitIds = {};
    submitPicked.forEach(function (it) { submitIds[it._id] = 1; });
    picked.forEach(function (it) { detailSet[it._id] = 1; });
    console.log('\nGenerating detail pages (' + picked.length + '; 提交面 ' + submitPicked.length + ')...');
    picked.forEach(function (it) {
      var slug = it.type && it.type[0] ? it.type[0] : '';
      var siblings = itemsByCat[slug] || [];
      var page = genDetailPage(it, detailSet, siblings);
      fs.writeFileSync(page.file, page.html, 'utf8');
      // 构建与提交解耦：页面全量写盘，仅精选提交面进 sitemap
      if (submitIds[it._id]) extraPages.push({ loc: page.rel, changefreq: page.changefreq, priority: page.priority });
    });

    // 5b. image sitemap（与主 sitemap 同口径：仅提交面精选集；降级时补回旧条目但不超过提交面上限）
    var prevImageXml = '';
    try { prevImageXml = fs.readFileSync(path.join(ROOT, 'image-sitemap.xml'), 'utf8'); } catch (e) { /* 首次构建 */ }
    var imgSm = refreshImageSitemap(submitPicked);
    if (degraded) imgSm += mergeImageSitemap(submitPicked, prevImageXml, Math.max(0, SUBMIT_TARGET - imgSm));
    console.log('  image-sitemap.xml refreshed (' + imgSm + ' images)');

    // 清退：删除精选集之外的旧详情页（仅在全量数据成功时执行）。API 部分失败时
    // 候选池不完整，旧详情仍有效：沿用上次 sitemap 条目且不清退，防抖动误删收录页。
    if (degraded) {
      var retained = 0;
      Object.keys(prevManifest).forEach(function (loc) {
        if (loc.indexOf('/p/') === 0) { extraPages.push(prevManifest[loc]); retained++; }
      });
      console.log('  API 部分失败：沿用 ' + retained + ' 条旧详情页，不清退');
    } else if (picked.length) {
      var keep = {};
      picked.forEach(function (it) { keep[it._id + '.html'] = true; });
      var removed = 0;
      fs.readdirSync(path.join(ROOT, 'p')).forEach(function (f) {
        // _shell.html 是内容路由回退壳（nginx `location ^~ /p/ { try_files $uri /p/_shell.html; }` 的目标）：
        // 它不在精选集里但永不可删——删了以后旧 /p/<id> 链会由 200 壳变 404 坏链。以 _ 开头的文件一律保留。
        if (/\.html$/.test(f) && f.charAt(0) !== '_' && !keep[f]) { fs.unlinkSync(path.join(ROOT, 'p', f)); removed++; }
      });
      if (removed) console.log('  清退过期详情页 ' + removed + ' 个');
    }

    // 3. 分类落地页（以 API 命中的真实分类为准；文案取 categories.json，缺失用字典名兜底）
    console.log('\nGenerating category landing pages...');
    var generatedSlugs = {};
    activeSlugs.forEach(function (slug) {
      if (!dictSlugs[slug]) return; // 字典外历史分类码不再生成落地页
      var list = (itemsByCat[slug] || []).slice(0, CATEGORY_ABOVE);
      if (!list.length) {
        // API 失败 ≠ 该类目无数据：保留已生成的落地页与 sitemap 条目，等下次成功再刷新
        var keepLoc = '/category/' + slug + '.html';
        if (failedSlugs[slug] && prevManifest[keepLoc]) {
          extraPages.push(prevManifest[keepLoc]);
          console.log('  category[' + slug + '] API 失败，沿用上次产物');
        }
        return;
      }
      var cat = catDefs[slug] || { slug: slug, name: realCodes[slug] || slug, desc: (realCodes[slug] || slug) + '高清壁纸精选。' };
      cat._pagination = paginationByCat[slug] || {};
      generatedSlugs[slug + '.html'] = true;
      var page = genCategoryPage(cat, list, detailSet);
      fs.writeFileSync(page.file, page.html, 'utf8');
      extraPages.push({ loc: page.rel, changefreq: page.changefreq, priority: page.priority });
    });

    // WO-386：场景取图入口（复用本轮图池，按标题/标签确定性筛选，首屏 24 张 + 分页）
    try {
      var scenes = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'scenes.json'), 'utf8')).scenes || [];
      fs.mkdirSync(path.join(ROOT, 'scene'), { recursive: true });
      var pool = (itemsByCat.__global__ || []).concat(Object.keys(itemsByCat).filter(function (k) { return k !== '__global__'; })
        .reduce(function (acc, k) { return acc.concat(itemsByCat[k] || []); }, []));
      var sceneCards = scenes.map(function (scene) {
        return '<a class="card" href="/scene/' + scene.slug + '.html"><span class="card-icon">' + scene.icon + '</span><h3>' + esc(scene.name) + '</h3><p>' + esc(scene.desc) + '</p><span class="card-link">查看壁纸 →</span></a>';
      }).join('');
      var indexHtml = renderShell({ title: '场景取图 · 节气与情绪壁纸 | ' + SITE_NAME, desc: '按节气与情绪场景从现有图库挑选壁纸，手机与桌面两档尺寸下载。',
        canonical: '/scene/index.html', jsonld: ld([{ '@context': 'https://schema.org', '@type': 'CollectionPage', name: '场景取图', url: SITE_URL + '/scene/index.html' }]),
        body: '  <main id="main"><section class="section hero"><div class="container"><span class="eyebrow">场景取图</span><h1>按场景挑一张壁纸</h1><p class="hero-sub">从现有图库筛选，不新增图源，也不增加人工标注。</p></div></section><section class="section"><div class="container"><div class="grid grid-3">' + sceneCards + '</div></div></section></main>',
        activeNav: 'category', page: 'category-landing' });
      fs.writeFileSync(path.join(ROOT, 'scene', 'index.html'), indexHtml, 'utf8');
      // other.html 是独立场景页：canonical / og:url 必须自指，不能与 /scene/index.html 重复规范页
      var otherHtml = indexHtml
        .replace(/<link rel="canonical" href="[^"]*\/scene\/index\.html">/, '<link rel="canonical" href="' + SITE_URL + '/scene/other.html">')
        .replace(/<meta property="og:url" content="[^"]*\/scene\/index\.html">/, '<meta property="og:url" content="' + SITE_URL + '/scene/other.html">');
      fs.writeFileSync(path.join(ROOT, 'scene', 'other.html'), otherHtml, 'utf8');
      extraPages.push({ loc: '/scene/index.html', changefreq: 'weekly', priority: '0.7' });

      scenes.forEach(function (scene) {
        var list = sceneItems(scene, pool);
        var pageSize = 24;
        var totalPages = Math.max(1, Math.ceil(list.length / pageSize));
        for (var pg = 1; pg <= totalPages; pg++) {
          var page = genScenePage(scene, list.slice((pg - 1) * pageSize, pg * pageSize), detailSet, pg, totalPages);
          fs.writeFileSync(page.file, page.html, 'utf8');
          // 场景分页页只提交第 1 页（indexObs 实测 43 个分页页 0% 收录），深层页靠页内 prev/next 内链被发现
          if (pg === 1) extraPages.push({ loc: page.rel, changefreq: page.changefreq, priority: page.priority });
        }
        console.log('  scene[' + scene.slug + '] → ' + list.length + ' 张 / ' + totalPages + ' 页');
      });
    } catch (e) {
      console.log('  scene 生成失败（非致命，保留旧产物）:', e.message);
    }

    // 清退：仅删「本轮确认无数据」的旧落地页（抽样未命中、API 失败都不删，防抖动）
    if (!degraded && (Object.keys(generatedSlugs).length || Object.keys(emptyConfirmed).length)) {
      var removedCats = 0;
      fs.readdirSync(path.join(ROOT, 'category')).forEach(function (f) {
        var slug0 = f.replace(/\.html$/, '');
        if (/\.html$/.test(f) && !generatedSlugs[f] && emptyConfirmed[slug0]) { fs.unlinkSync(path.join(ROOT, 'category', f)); removedCats++; }
      });
      if (removedCats) console.log('  清退过期分类页 ' + removedCats + ' 个');
    }

    // 写回分类码登记表（累计历史命中）
    if (sampleOk) {
      fs.writeFileSync(regPath, JSON.stringify({ _note: '已命中的 images.type 分类码登记（build.js 自动维护，防 sample 随机抽样波动导致落地页反复生成/清退）', updated: BUILD_VERSION.replace(/\./g, '-'), codes: realCodes }, null, 2) + '\n', 'utf8');
    }

    // 4. detail-set.js（供运行时灯箱判定可跳转详情页）
    fs.writeFileSync(path.join(ROOT, 'assets', 'js', 'detail-set.js'),
      'window.GM_DETAIL_IDS=' + JSON.stringify(detailSet) + ';\n', 'utf8');

    // 4b. WO-155：首页 / browse / rank 列表页首屏预渲染。取详情页精选集 picked
    //     （已按质量门槛筛过、且全部在 detailSet 内）→ 静态卡片稳定内链 /p/ 详情页，
    //     与分类页内链同口径；不用裸下载榜头部（多为无 title/tags 的未命名图，内链退化成 browse?type=）。
    if (picked.length) {
      console.log('\nPrerendering list-page first screen...');
      [ 'index.html', 'browse.html', 'rank.html' ].forEach(function (f) {
        var n = injectListGrid(path.join(ROOT, f), picked, detailSet, LIST_PRERENDER);
        console.log('  ' + f + ' → 注入首屏 ' + n + ' 张');
      });
    }
  } else {
    console.log('\nAPI 不可达，沿用上次 sitemap / 生成页（不清空已收录 URL）。');
    Object.keys(prevManifest).forEach(function (loc) {
      if (['/', '/browse.html', '/rank.html', '/report.html', '/category.html', '/about.html'].indexOf(loc) === -1 && !isStaleCategoryLoc(loc)) {
        extraPages.push(prevManifest[loc]);
      }
    });
  }

  // 5. sitemap（主页面 + 本轮生成页）+ 台账同步（台账与 sitemap 全量一一对应，含 5 主页面）
  console.log('\nRefreshing sitemap...');
  var coreLocs = ['/', '/browse.html', '/rank.html', '/report.html', '/category.html', '/about.html'];
  var count = refreshSitemap(extraPages);
  var locs = coreLocs.concat(extraPages.map(function (p) { return p.loc; }));
  var obsCount = syncObservation(locs);
  console.log('  sitemap.xml refreshed (' + count + ' URLs) / observation entries synced (' + obsCount + ')');

  // 6. 缓存令牌（根页面 + 分类页 + 详情页）
  console.log('\nStamping assets...');
  var n1 = stampDir(ROOT, function (f) { return true; });
  var n2 = stampDir(path.join(ROOT, 'category'));
  var n3 = stampDir(path.join(ROOT, 'p'));
  console.log('  stamped ' + (n1 + n2 + n3) + ' html files');

  var gate = checkSsgArtifacts();
  console.log('\nSSG gate: 列表页 ' + Object.keys(gate.list).length + ' 个 / 静态卡 ' + gate.detailLinks +
    ' 张 / 类目页 ' + gate.category + ' 个，全部有首屏内容');

  console.log('\nBuild complete!');
}

main().catch(function (e) {
  console.error('Build failed:', e);
  process.exit(1);
});
