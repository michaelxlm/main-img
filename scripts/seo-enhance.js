'use strict';

/* ==========================================================================
   scripts/seo-enhance.js · 构建期 SEO 建议结构化数据读取（WO-443）
   --------------------------------------------------------------------------
   中台下发的 seoEnhance.json 里 sites['*'] 是全站通用建议（实测 287 条 Article，
   无 url / mainEntityOfPage）。main-img 若按旧逻辑回退到 '*'，会把这 287 段
   JSON-LD 注入每一页：scene/solar-term.html 由 54 KB 被撑到 231,917 B，且把
   壁纸场景页误标成与内容无关的文章。coupon/scripts/build.js 已按同一边界
   （只认本站键、不吃通用 '*'）整改，这里保持同源口径。
   fail-soft：文件缺失 / 坏 JSON / 非数组一律返回空数组，不阻断构建。
   ========================================================================== */

const fs = require('fs');
const path = require('path');

function readSeoEnhanceLd(root, siteKey) {
  try {
    const file = path.join(root, 'data', 'seo-enhance.json');
    if (!fs.existsSync(file)) return [];
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    const site = json && json.sites && json.sites[siteKey];
    return Array.isArray(site && site.ld) ? site.ld.filter(Boolean) : [];
  } catch (e) {
    return [];
  }
}

module.exports = { readSeoEnhanceLd };
