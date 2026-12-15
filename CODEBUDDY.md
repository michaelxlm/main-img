# main-img · 协作记忆

<!-- HOT:START (build-hotmem.js，勿手改块内) -->

# main-img · 热记忆片段（自动生成，勿手改）

> 由 `knowledge/scripts/build-hotmem.js` 从库内 `hot: true` 条目编译，事实源是知识库仓。
> 生成时间：2026-12-15 13:45Z　条数：4
- **架构口径：零依赖纯静态 + 运行期取中台图片数据（客户端渲染，SEO 弱）**（2026-12-09）
  main-img（小满美图 · img.fangkelianmeng.com）为**零依赖纯静态**（HTML + CSS + Vanilla JS，无框架），图片数据**运行期取中台接口**——即客户端渲染，因此 **SEO 弱**是形态本身带来的既定权衡（收录优化挂在 WO 系列，非默认已解）。
  出处：`10-projects/main-img/decisions.md:16`
- **CLS 收敛：券位合入画廊 section + adQuota 1→2 + govern() 跳过未填充位**（2026-12-09）
  main-img 桌面 CLS 0.1352（几乎全部来自券条整节塌陷 282px）由三点组合修复：① 首页/排行的 `[data-coupon-slot]` 从独立 `<section>` 合入画廊 section（`data-coupon-moved="1"` 为 `relocate()` 逃生阀），空态塌陷只影响内部 div；② 注册表 `adQuota` 1→2，让 ad-inline（100）与 coupon（60）共存不再互斥静音；③ `site-shell.js` 的 `govern()` 用 `isSlotUnresolved()` 跳过「只有预留高度、尚无 filled/empty 标记」的宿主，避免 boot 时过早 `display:none`。填充态实测 main-img 桌面 ~0.004–0.013、平板 0。
  出处：`10-projects/main-img/decisions.md:31`
- **缓存失效两条轨：`?v=` 内容哈希 + 页壳文件名指纹（WO-400）**（2026-12-09）
  本站不跑 `fingerprint.js`，但**并非「不参与构建与指纹」**。① 站点 `assets/css/*` 与 `assets/js/*`（`detail-set.js` 除外）由 `scripts/build.js` 的 `assetContentHash(rel)` 盖 `?v=`：取文件 sha256 **hex** 前 10 位，源文件缺失才回落日期戳 `BUILD_VERSION`；② 共享展示层 CSS/JS 由 `scripts/apply-site-shell.js` 的 `fingerprintAsset()` 复制为 `name.<hash>.ext`（sha256 base64url 前 10 位），HTML 引用改文件名，不下发 `?v=`。`detail-set.js` 与生成页同批产出、必须常新，故意不盖令牌。2026-12-09 前 
  出处：`10-projects/main-img/decisions.md:62`
- **`tar cf - | ssh … tar xmf -` 在 39.107 → 60.205 挂起**（2026-12-09）
  跨机 SSH 大流量管道会卡在 `Sync`（39.107 侧 Send-Q 积压、60.205 侧 `tar xmf -` 等待 stdin），10MB 通道测试 20 s 超时、1MB scp 20 s 仅到 448KB，而 1400B ping 0% 丢包——**不是 MTU / 丢包，别去调网络参数**。改为 runner 本地 `tar czf` 压成单包 → `scp` → 远端 `tar xzf`（787KB / 21 s）后恢复，`4f91f46` 固化进 `deploy.yml`。传输换了但语义没换：仍是增量覆盖、不删远端多余文件，两条远端收尾腿必须保留。
  出处：`10-projects/main-img/pitfalls.md:76`
> ⚠ 超出 3000B 预算，已丢弃 5 条（按日期从新到旧保留）；未列出的条目见库内源文件。
<!-- HOT:END -->
