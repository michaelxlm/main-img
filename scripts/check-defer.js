#!/usr/bin/env node
/*
 * check-defer.js —— 入口页首屏脚本非阻塞门禁（WO-369）
 *
 * 目的：强制仓库内所有 HTML 里的外链 `<script src>` 均为非阻塞加载
 *       （`defer` / `async` / `type="module"` 任一），杜绝同步阻塞脚本
 *       拖慢首屏 `time_total`。历史上「6 个同步阻塞脚本改 defer」只落到
 *       首页 index.html + build 生成的详情页，browse/rank/favorites/
 *       category/about 等手工维护的入口页漏改，故加此守卫防再漂移。
 *
 * 用法：
 *   node scripts/check-defer.js            # 检测：发现同步阻塞外链脚本则 exit 1（CI 门禁）
 *   node scripts/check-defer.js --report   # 只打印明细，不改退出码
 *
 * 判定：
 *   - 仅检 `<script ... src=...>` 外链标签；内联 `<script>` 不计。
 *   - 带 `defer` / `async` / `type="module"` 视为合规（module 天然延迟）。
 *   - 保留依赖顺序由标签在文档中的先后保证，`defer` 不改变相对执行序。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SKIP_DIRS = new Set(['node_modules', '.git', '.codebuddy', '.devtools', 'dist', 'build', 'run', 'logs', 'release', 'file']);

const args = process.argv.slice(2);
const REPORT = args.includes('--report');

function walk(dir, out) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue;
      walk(full, out);
    } else if (/\.html?$/i.test(name)) {
      out.push(full);
    }
  }
  return out;
}

const files = walk(ROOT, []);
const offenders = []; // { rel, line, tag }

for (const f of files) {
  const text = fs.readFileSync(f, 'utf8');
  const rel = path.relative(ROOT, f);
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const tags = line.match(/<script\b[^>]*>/gi);
    if (!tags) continue;
    for (const tag of tags) {
      if (!/\bsrc\s*=/i.test(tag)) continue;                    // 内联脚本跳过
      if (/\bdefer\b/i.test(tag)) continue;                     // 延迟执行，合规
      if (/\basync\b/i.test(tag)) continue;                     // 异步加载，合规
      if (/type\s*=\s*["']module["']/i.test(tag)) continue;     // ES module 默认延迟
      offenders.push({ rel, line: i + 1, tag });
    }
  }
}

console.log('');
console.log(`扫描 HTML 文件：${files.length}`);
console.log(`同步阻塞外链脚本（缺 defer/async/module）：${offenders.length}`);

if (offenders.length) {
  console.log('\n需改为非阻塞加载的脚本（前 40 处）：');
  offenders.slice(0, 40).forEach((o) => console.log(`  ${o.rel}:${o.line}  ${o.tag}`));
}

if (offenders.length > 0 && !REPORT) {
  console.error(`\n✗ 首屏脚本门禁未通过：仍有 ${offenders.length} 处同步阻塞外链脚本（WO-369）。`);
  process.exit(1);
}
console.log('\n✓ 首屏脚本门禁通过：所有外链脚本均为非阻塞加载。');
