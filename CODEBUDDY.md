# main-img · 协作记忆

<!-- HOT:START (build-hotmem.js，勿手改块内) -->

# main-img · 热记忆片段（自动生成，勿手改）

> 由 `knowledge/scripts/build-hotmem.js` 从库内 `hot: true` 条目编译，事实源是知识库仓。
> 生成时间：2026-12-09 09:50Z　条数：4
- **架构口径：零依赖纯静态 + 运行期取中台图片数据（客户端渲染，SEO 弱）**（2026-12-09）
  main-img（小满美图 · img.fangkelianmeng.com）为**零依赖纯静态**（HTML + CSS + Vanilla JS，无框架），图片数据**运行期取中台接口**——即客户端渲染，因此 **SEO 弱**是形态本身带来的既定权衡（收录优化挂在 WO 系列，非默认已解）。
  出处：`10-projects/main-img/decisions.md:16`
- **CLS 收敛：券位合入画廊 section + adQuota 1→2 + govern() 跳过未填充位**（2026-12-09）
  main-img 桌面 CLS 0.1352（几乎全部来自券条整节塌陷 282px）由三点组合修复：① 首页/排行的 `[data-coupon-slot]` 从独立 `<section>` 合入画廊 section（`data-coupon-moved="1"` 为 `relocate()` 逃生阀），空态塌陷只影响内部 div；② 注册表 `adQuota` 1→2，让 ad-inline（100）与 coupon（60）共存不再互斥静音；③ `site-shell.js` 的 `govern()` 用 `isSlotUnresolved()` 跳过「只有预留高度、尚无 filled/empty 标记」的宿主，避免 boot 时过早 `display:none`。填充态实测 main-img 桌面 ~0.004–0.013、平板 0。
  出处：`10-projects/main-img/decisions.md:31`
- **三条既有约束不得回退**（2026-12-08）
  ① **不做 33 万全量预渲染**（客户端渲染是既定取舍，SEO 弱属已知现状而非待修 bug）；② 构建期**禁用非锚定 regex 的 `search`**（会误匹配整站路径）；③ 新增分类必须同步 `main-img/data/categories.json`，否则分类页与首页不一致。
  出处：`10-projects/main-img/pitfalls.md:16`
- **`site-shell.css` 副本领先单源，改站点侧必须回灌 packages**（2026-12-08）
  WO-247 单源漂移普查实测：main-img 的 `site-shell.css` 副本提交（`aa04b63`，2026-11-17）**晚于** packages 单源末次提交（`6145447`，2026-11-14），属「真漂移且副本领先」——改动只落在站点侧、没上升回 `packages/static-build-kit/src/`，下次 sync 就会被旧版覆盖。同批 color-tool（`c978097`）/ coupon（`18c6e74`）同型。另注意 `slot-loader.js` × 10 站的红灯是 **CRLF/LF 换行伪漂移**，不是内容差异。
  出处：`10-projects/main-img/pitfalls.md:46`
<!-- HOT:END -->
