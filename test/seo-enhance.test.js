'use strict';

/* WO-443：构建期 SEO 建议只能取本站键，通用 sites['*'] 不得注入壁纸页。
 * 287 条无目标 URL 的 Article 会让 scene/*.html 从 ~54 KB 膨胀到 232 KB。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readSeoEnhanceLd } = require('../scripts/seo-enhance');

function withEnhance(json, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'main-img-seo-'));
  try {
    fs.mkdirSync(path.join(root, 'data'));
    fs.writeFileSync(path.join(root, 'data', 'seo-enhance.json'), JSON.stringify(json));
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const generic = { '@type': 'Article', headline: '通用文章', description: '不应注入壁纸页' };
const own = { '@type': 'FAQPage', name: '本站建议' };

test('只认 sites[main-img]，不回退通用 sites[*]', () => {
  withEnhance({ sites: { '*': { ld: Array.from({ length: 287 }, () => generic) } } }, (root) => {
    assert.deepEqual(readSeoEnhanceLd(root, 'main-img'), []);
  });
});

test('本站键存在时只输出本站建议', () => {
  const siteLd = { '@type': 'CollectionPage', name: '壁纸合集' };
  withEnhance({ sites: { '*': { ld: [generic] }, 'main-img': { ld: [siteLd] } } }, (root) => {
    assert.deepEqual(readSeoEnhanceLd(root, 'main-img'), [siteLd]);
  });
});

test('缺文件 / 坏 JSON / 非数组一律 fail-soft 返回空', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'main-img-seo-'));
  try {
    assert.deepEqual(readSeoEnhanceLd(root, 'main-img'), []);
    fs.mkdirSync(path.join(root, 'data'));
    fs.writeFileSync(path.join(root, 'data', 'seo-enhance.json'), '{bad');
    assert.deepEqual(readSeoEnhanceLd(root, 'main-img'), []);
    fs.writeFileSync(path.join(root, 'data', 'seo-enhance.json'), JSON.stringify({ sites: { 'main-img': { ld: own } } }));
    assert.deepEqual(readSeoEnhanceLd(root, 'main-img'), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
