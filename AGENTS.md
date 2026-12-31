# AGENTS.md — Fireank Drive 维护指南

> 给接手这个仓库的人（或 AI）看的操作手册。先读这一页，再动代码。
> 建立于 2026-11-14（基线提交 `506a806`，当时 `BUILD = '2026-07-21.35'`）。
>
> **关于位置**：源码已拆为 `src/` 下多个 ES modules（2026-12 重构）。文中的行号是 `BUILD 2026-12-13.21` 的约数，代码一改就会漂移——查找时请优先按**模块名 / 函数名 / 代码片段**搜（`Select-String` 或 grep），行号只作参考。

## 1. 这个项目是什么

多模块自建网盘：Cloudflare Workers + D1 + R2（**文件字节可选写入 S3 兼容存储**）。**运行时零依赖、无需构建步骤**：Wrangler 内置 esbuild 自动打包 `src/` 的相对 import，`wrangler.jsonc` 的 `main` 指向 `src/index.js`。

`src/` 是唯一应用源码（入口 `src/index.js`），按职责分成 17 个 ES modules：

| 模块 | 约行数 | 内容 |
|---|---:|---|
| `src/index.js` | 321 | 应用入口：`export default { fetch }` + 手写 if 路由链，**顺序敏感**；同时 `export { TransferRoom } from './transfer.js'`（Durable Object 类必须从入口导出） |
| `src/util.js` | 122 | BUILD、内部 key 过滤、HTTP 响应 / cookie、文件名清洗、链接 id 等通用工具 |
| `src/crypto.js` | 81 | Web Crypto：base64url / SHA-256 / HMAC / PBKDF2 密码哈希 |
| `src/storage-config.js` | 200 | 存储源配置：默认值、归一化、老形状迁移、选源、secret 加解密（纯函数） |
| `src/db.js` | 849 | D1 元数据层：建表与迁移、旧数据导入、users/passkeys/files/shares/requests/attempts/mpu/transfer 读写与持久化的存储源设置 |
| `src/auth.js` | 356 | 管理员密码哈希、会话令牌、登录限速、Turnstile、登录 / 登出路由 |
| `src/passkey.js` | 391 | 通行密钥（WebAuthn / Passkey）注册、登录与凭据管理 |
| `src/s3.js` | 341 | S3 兼容后端：SigV4 签名、XML 小工具、请求封装与绑定适配器 |
| `src/storage.js` | 428 | 多存储源调度：按 src 选后端、上传目标、列表、用量统计、R2 对象响应、分片旁路表 |
| `src/files.js` | 724 | 文件 handler：列表 / 搜索 / 上传 / 分片 / 下载 / 删除 / 信息 / 建目录 / 移动 / 公开文件 API |
| `src/shares.js` | 289 | 分享链接：创建 / 列表 / 删除、提取码与通行证、分享信息与下载 |
| `src/requests.js` | 222 | 文件请求：创建 / 列表 / 删除 / 信息 / 公开上传 |
| `src/admin.js` | 424 | 管理员 API：用户与文件管理、设置面板、存储源设置 |
| `src/appearance.js` | 165 | 外观：主题色、标题、站点图标、favicon |
| `src/webdav.js` | 742 | WebDAV 挂载点（`/dav`）：Basic 鉴权与 PROPFIND / GET / PUT / MOVE / LOCK 等 |
| `src/transfer.js` | 435 | 设备互传（P2P）信令：房间 / 令牌（D1 表）、D1 轮询信号、可选 Durable Object WebSocket 中继类 `TransferRoom` |
| `src/pages.js` | 8287 | 前端生成：`block` / `servePage` / `buildHtml` / `buildCss` / `buildBodyHtml` / `buildClientJs`，用 `block(String.raw\`…\`)` 整块拼装 |

前端不是独立文件，而是由 `src/pages.js` 里的后端函数拼出来的。**改前端 = 改 `src/pages.js` 里那些 String.raw 块**（少量带插值的行仍是 `js += '...'` 拼接），这也是本项目最大的维护成本来源。

## 2. 硬约束（别破坏）

1. **运行时零依赖、无构建步骤。** `node_modules` 里只有部署工具 `wrangler`（devDependency，`npm ci` 才会装）；`wrangler.jsonc` 的 `main` 指向 `src/index.js`，Wrangler 自带 esbuild 打包 `src/` 的相对 import，不需要额外的构建脚本或运行时 npm 依赖。不要从 npm 引入运行时包；CDN 库（pdf.js / marked / mammoth / jszip）仍只在浏览器里按需懒加载。
2. **`src/` 是多模块唯一源码，不要改回单文件。** 入口是 `src/index.js`（`export default { fetch }` + 路由）；不要再在根目录恢复 `worker.js`。新功能按职责放进对应模块，保持依赖单向（`util` / `crypto` → `storage-config` → `db` → `auth` / `passkey` / `s3` → `storage` → handlers → `appearance` / `pages` → `index`），不要新增 import 环。跨模块只读/调用；顶层可变状态（`src/storage.js` 的 `cfUsageCache`、`src/pages.js` 的 `cachedPage`）留在定义它的模块里，别在别的模块给 import 进来的绑定赋值。
   - Dashboard 部署改为在 Worker 编辑器上传文件：把 `src/` 下所有 `.js` 上传（或拖整个 `src` 目录，保留目录结构）；单文件粘贴已不可行。Wrangler 部署继续用 `npm run deploy`（或 `wrangler deploy --keep-vars`），无需构建步骤。
   - 新增模块时：`test/run.mjs` / `test/extract.mjs` / `tools/sync-public.mjs` 都会自动遍历 `src/*.js`，一般不用改清单；但不要留下未被 import 的孤儿模块。
3. **前端代码（生成物）里不能出现反引号和 `${`**——它们会被外层的 `String.raw` 模板吞掉。真要写，就改用普通 `js += '...'` 拼接。
4. **前端资源全部内联**：图标是内联 SVG（`MI_ICONS`、`FILE_ICON_PATHS`），CSS 内联在 `<style>`。

## 3. 每次改动的标准流程

```powershell
cd path/to/fireank-drive

# 1) 改前先拿到基线（约 20–40 秒，PBKDF2 占大头）
node test/run.mjs          # 期望末行 "=== 全部通过 ==="

# 2) 改 src/ 下对应模块（路由 src/index.js、前端 src/pages.js、D1 src/db.js、存储 src/storage.js …）

# 3) 改完必须做三件事
#    3a. 更新版本号（见第 4 节）
#    3b. node test/run.mjs 全绿
#    3c. 浏览器手测（见第 7 节）

# 4) 部署（见第 5 节）

# 5) 提交
git add -A
git commit -m "fix: ..."
```

## 4. BUILD 版本号 —— 每次改动都要改

`src/util.js:11`：

```js
export const BUILD = '2026-12-13.21';   // 格式 YYYY-MM-DD.N，N 是当天的递增序号
```

它出现在两处消费者：页面顶部 `<!-- build: ... -->`（`src/pages.js` 的 `buildHtml`）和浏览器控制台 `R2 Drive build: ...`（`src/pages.js` 的 `buildClientJs`）。

**它是确认「线上跑的是哪一版」的唯一手段**，所以规则是：

- 任何行为改动都改它，哪怕只改一行文案；
- 只改注释/格式可以不改；
- 部署后必须用 `view-source:` 或控制台确认版本号与仓库一致——不一致就是没部署成功。

坑：`servePage` 用模块级 `cachedPage`（`src/pages.js:30`）缓存整页 HTML。同一 isolate 内即使 `BUILD` 变了也可能返回旧页，验证时必须强制刷新 / 等 isolate 轮换，别急着怀疑部署。

## 5. 部署

**两种方式都支持，选一种为准**：

- **Wrangler（推荐）**：`npm ci` 一次（只装 `wrangler` 这一个 devDependency，运行时仍然零依赖）→ `npm run deploy`。配置在 `wrangler.jsonc`（`main` 指向 `src/index.js`，Wrangler 内置 esbuild 自动打包 ES modules，声明 R2 与 D1 绑定）。密钥走 `npx wrangler secret put ADMIN_PASSWORD`。本机可直接 `.\node_modules\.bin\wrangler.cmd deploy --keep-vars`。
- **Dashboard 上传文件**：在 Worker 的代码编辑器里上传 `src/` 下所有 `.js`（或拖整个 `src` 目录，保留目录结构与相对 import 路径，入口 `src/index.js`），**不再是单文件粘贴**；必须手工加 `MY_BUCKET` 与 `DB` 两个绑定。

两者会互相覆盖代码（Dashboard 改的会被下次 deploy 冲掉，反之亦然），不要混用。

首次用 Wrangler 需要：`npx wrangler login` → `npx wrangler d1 create fireank-drive` → 把 `wrangler.jsonc` 里的 `bucket_name` / `database_id` 换成自己的。
密钥一律走 `npx wrangler secret put <名字>`，**不要**写进 `wrangler.jsonc` 或提交历史。
`npm run deploy:dry` 可以在不真部署的情况下验证打包（会生成 `dist/`，已忽略）。

**这台机器的 PowerShell 禁用了脚本执行**（`about_Execution_Policies`），所以 `npx` / `npm` 会去找 `npx.ps1` / `npm.ps1` 然后被拦。改用 `.cmd` 版本：

```powershell
npm.cmd run deploy
.\node_modules\.bin\wrangler.cmd secret put ADMIN_PASSWORD --name <你的 Worker 名>
```

## 6. 编辑约定（最容易踩的坑）

### 6.1 三层转义

一段前端代码要穿过：JS 字符串 → 生成的 HTML → 属性值。三层各有一把锁，混用就是 XSS。

| 场景 | 用什么 | 说明 |
|---|---|---|
| 元素文本内容 | `escapeHtml(s)` | 内部是 `div.textContent → innerHTML`，转义 `& < >`，**不转义 `"` `'`** |
| 双引号属性值 | `escapeAttr(s)` | 转义 `& " < >`，**不转义 `'`** |
| URL 路径/查询参数 | `encodeURIComponent(s)` | 不要用上面两个 |
| 拼进 `<script>` 的数据 | `JSON.stringify` | 目前没有这种用法，新增时务必用它 |

**绝不要**把 `escapeHtml` 用进属性里（`title="' + escapeHtml(x) + '"`），也绝不要把用户数据拼进 `onclick=` / `onerror=` 之类的内联事件属性（事件全部走 `data-*` + 事件委托，见 `src/pages.js` 里的 `setupDelegatedActions`）。

`escapeJs`（`src/pages.js`，`buildClientJs` 内）是**未使用且不安全的**历史遗留，不要启用它。

**文件名落盘**：上传 / 新建目录的名字统一走 `sanitizeFileName`（`src/util.js`）。它只清 `" < >` 与控制字符，**保留 `/` 和前导点**——`/` 是现有约定（API 上传可以用名字里的 `/` 直接建子目录，测试夹具也靠它），前导点让 `.env` 不被改名。别拿 `sanitizeSegment`（`src/util.js`）替它：那个会吞掉 `/`。

### 6.2 编辑器换行

`src/*.js` 统一 **UTF-8 无 BOM + LF**（2026-12 拆分后的新约定；`.gitattributes` 的 `src/*.js text eol=lf` 固定换行，`core.autocrlf=false` 让字节原样入库）。文档 / 测试等既有文件保留各自原来的换行，不要顺手整体转换（会产生无关假 diff）；新写的 `src` 模块必须是 LF。

**别让编辑器把 `src/*.js` 改成 CRLF**——会产生整文件的假 diff。原来的单文件 `worker.js`（CRLF）已删除，只存在于旧的 Git 历史里（拆分提交 `45762f6` 的父提交）。

### 6.3 加一个功能要动哪几处

（下面用符号定位，具体行号会漂移。）

- **加一列**：CSS 里三处 grid 定义（表头 `.file-head`、行 `.file-row`、`@media` 里的移动端四列）→ `renderFileList`（表头）→ `renderFileRow`（每行）。
- **加一个文件操作**：`MI_ICONS` → 行内 `renderActions` → 右键 `showContextMenu` → 事件委托分发（`setupDelegatedActions` 与右键菜单分发）→ 桌面 CSS 与 `@media` 移动端 CSS。
- **加一个接口**：服务端路由 if 链在 `src/index.js`（注意「仅管理员」拦截点之前/之后决定谁能调；handler 按领域放在 `files.js` / `shares.js` / `requests.js` / `admin.js` / `webdav.js` 等）→ 前端（`src/pages.js`）`apiFetch` 或直接 `fetch` → 统一 401/403 语义。
- **改外观（主题色 / 标题 / 显示模式 / 通知样式）**：值存在 D1 `settings` 的 `appearance` 行；页面 HTML 里有 `__SITE_ACCENT__` / `__SITE_TITLE__` / `__SITE_SUBTITLE__` / `__DISPLAY_MODE__` / `__NOTIFICATION_STYLE__` 占位符，由 `servePage` 在响应时替换（和 Turnstile 同一套路），缓存按外观内容（accent/title/subtitle/icon/displayMode/glassThickness/notificationStyle）做 key 自动失效。**样式里不要再写死 #f5923e**，一律 `var(--accent)`。
  - **显示模式 / 玻璃厚度（2026-12）**：`appearance.displayMode` = `'default' | 'glass'`（`DEFAULT_APPEARANCE` 默认 `'default'`；`loadAppearance` 非 `'glass'` 归 `'default'`）；`appearance.glassThickness` = 0–100 的整数，默认 50（`normalizeGlassThickness` 校验，`loadAppearance` 对非法/缺失回退 50）。`handleSaveAppearance` 校验这两个字段（非法 400），body 不带/空串时保留当前值；站点图标上传/删除的 saveAppearance 调用要带上 `displayMode` 与 `glassThickness`（否则会丢）。另有 `POST /api/admin/appearance/prefs`（`handleSaveAppearancePrefs`，仅管理员）：只改 displayMode / glassThickness（至少一个），其它外观原样保留，用于「点一下就生效、不用点保存」。`servePage` 缓存 key 要带 `glassThickness`，并注入 `<html data-display-mode="glass|default">` 与 `:root{--glass-t:__GLASS_T__}`（`__GLASS_T__` 替换为数值）。前端：`applyAppearance` 同步 `data-display-mode`，并把 `glassThickness` 写进 `document.documentElement.style` 的 `--glass-t`；`syncGlassThicknessUI` 更新滑块值 / `--pct` / 文字，`syncGlassThicknessRow` 控制 `#glassThicknessRow` 的 hidden（默认模式隐藏）。分段控件的 change 监听立即 `applyAppearance({displayMode})` + `queueGlassPrefsSave()`；`#glassThickness` 的 input 即时预览，change 时 `queueGlassPrefsSave()`；`queueGlassPrefsSave` 串行 POST prefs，成功只回写模式/厚度，不能冲掉未保存的主题色预览。`loadSettings` 拉到设置后要 `renderAppearancePane()`（否则首次打开面板滑块可能是旧值）；`readAppearanceInputs` 必须带 `glassThickness`（点保存不能把厚度重置）；`resetAppearanceSettings` 归 displayMode=default、glassThickness=50。设置面板「外观」最上面一张卡是「显示模式」分段控件（`.display-mode-seg` / `.seg-opt`，label 包透明原生 radio，保留键盘与读屏语义）＋仅毛玻璃显示的「玻璃厚度」滑块（`.glass-range`，`--pct` 控制已填色，带 aria-label 与焦点环）。**登录成功过渡层也要是玻璃**：base 的 `.login-success` 是实色 `#1c1c1c`；glass 下由 `showLoginSuccess` 给 `.login-card` 加 `login-success-on`（`showLogin` 移除），CSS `.login-card.login-success-on > :not(.login-success){visibility:hidden}` + `.login-success{background:transparent;border-radius:inherit}`，直接复用同一张玻璃登录卡（不要在子层再叠 backdrop-filter，会受 Backdrop Root 影响）；`enterAppWithReveal` 在 glass 下不铺 `#131313` 实底（`app.style.backgroundColor` 用 transparent），否则揭示动画里又变实色。以后新增登录态/全屏遮罩要检查 glass 下的实色底。
  - **通知样式（2026-12）**：`appearance.notificationStyle` = `'default' | 'island'`（`DEFAULT_APPEARANCE` 默认 `'default'`，`loadAppearance` 非 `'island'` 归 `'default'`）。`handleSaveAppearance` / `handleSaveAppearancePrefs` 都接受并校验（非法 400）；全量保存缺省/空串时保留当前值；prefs 至少一项（`displayMode` / `glassThickness` / `notificationStyle`）；站点图标上传/删除的 saveAppearance 也要带 `notificationStyle`，否则会丢。`servePage` 缓存 key 带 `notificationStyle`，替换 `__NOTIFICATION_STYLE__`，根元素 `<html data-notification-style="default|island">` 由服务端烘入（避免首屏闪烁）。前端：`applyAppearance` 同步根属性，变化时 `clearToastForStyleSwitch()`；`renderAppearancePane` / `readAppearanceInputs` / `currentGlassPrefs` / `resetAppearanceSettings` 都带 `notificationStyle`；`#notificationStyleSeg` change 立即 apply + `queueGlassPrefsSave` + 演示 Toast；`#notifyPreviewBtn` 调 `showToast("已上传","success")` 做真实预览。**默认模式的 `showToast` 分支必须保持原样**（右上角、颜色、blur、单文本节点）；`data-notification-style="island"` 时走 `showIslandToast`：同一时间只保留一颗 `.toast.island-toast`，新建时先以约 66×32 小胶囊插入，强制 reflow 后加 `.island-open` 展开（grid 列宽 `28px minmax(0,0fr)`→`28px minmax(0,1fr)` + padding `1px 14px`→`7px 14px 7px 7px`，360ms `cubic-bezier(.22,.9,.24,1)`，图标/文案分别延迟 70/90ms 渐显）；更新通知时保留 `.island-open`，加 `.island-swap` 只重播图标与文案的淡入（260/220ms，不再整岛缩放）；3 秒后只移除 `.island-swap` 并加 `.island-out`（**不要移除 `.island-open`**，否则宽度会水平回缩）：图标/文案先 90ms 淡出，玻璃壳在 `islandExit` 280ms `cubic-bezier(.4,0,.2,1)` 的 0–32% 保持不动，再以顶边中点为锚 `translateY(-3px) scale(.94,.72)` 且 opacity→0；**backdrop-filter 不参与动画**（HIG 提醒避免进出 blur），320ms 后移除节点；超长文案最多 2 行（`-webkit-line-clamp:2`）并用 `title` 保留全文；`toastIconKind` / `TOAST_ICON_PATHS` 按 type 和消息关键词映射 upload / download / trash / link / folder / check / error / info 图标。岛型 CSS 在 `buildCss()` 最末尾（桌面 action-menu 之后，压过 glass / 回退规则）：`.toast-container` 顶部居中（`left:50%; transform:translateX(-50%); width:max-content; max-width:calc(100vw - 24px)`，**`width:max-content` 不能删**——fixed + `left:50%` 时可用宽度只有半屏，手机长文案会被挤成窄条）；玻璃岛型外观：`.toast.island-toast` 是 `display:inline-grid`、两列 `28px minmax(0,0fr)`→`.island-open` 时 `28px minmax(0,1fr)`、`column-gap:8px`；岛体 `background:rgba(20,22,28,.70)` + `border:1px solid rgba(255,255,255,.2)`（“套框” 1px 细白框）+ `box-shadow:0 12px 32px rgba(0,0,0,.28),inset 0 1px 0 rgba(255,255,255,.20)` + `-webkit-backdrop-filter:blur(22px) saturate(150%)` / `backdrop-filter:blur(22px) saturate(150%)`（apple-design 的 regular 毛玻璃：约 60–80% 深色填充、20–40px blur、1.2–1.5× 饱和；无渐变亮面，填充 .70 时白字叠白底约 6.7:1）。`html[data-display-mode="glass"]` 下不再覆盖成实色，同样走这套玻璃。末尾回退块：`@media (prefers-reduced-transparency:reduce)` 与 `@supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px)))` 都退成 `#111318` 实色 + `.26` 边框 + 去 blur；`@media (prefers-contrast:more)` 填 `rgba(10,11,14,.92)` + `.5` 边框 + 外环。左侧图标 28×28 圆角 8px，**无填充背景（`background:transparent`），直接以岛体为背景**（不要在图标上再加色块；用户明确要求无填充），不是渐变圆形、不在图标上再叠玻璃；图标颜色按类型：默认 `var(--accent)`，error/bad `#ff6b6b`，info `#c9d1d9`。**`.toast.island-toast > .toast-msg` 的 `width:max-content` 不能删**：文案保持最终宽度、只在展开的 grid 列宽里被裁切揭示，否则中间宽度会把短文案临时挤成两行，高度先鼓后缩（实测 42→49→42）。收起态由 padding/grid 固定为约 66×32 小胶囊（含 1px 边框）；on create 必须 reflow 后再加 `.island-open` 才有展开过渡。动效只用 transform/opacity/grid-template-columns/padding；退场新规则是 `islandExit` 280ms + 内容 90ms 淡出，**不是旧的 islandCollapse 水平回缩**，backdrop-filter 全程不参与动画。交给全局 `prefers-reduced-motion` 压缩；不要恢复旧版 `islandIn` / `islandOut` / `islandIconIn` 的缩放+模糊弹入。`#toastContainer` 带 `role="status" aria-live="polite"`，岛 `pointer-events:none` 不挡操作。上传成功文案是「已上传 N 个文件」，`toastIconKind` 匹配到上传箭头图标。
  - **毛玻璃模式 CSS**：`buildCss()` 末尾单独的 `html[data-display-mode="glass"] ...` 整块（在 `prefers-reduced-motion` 块之后、`return c` 之前）。设计遵循 `apple-design` skill：浮层（header/topstack/modal/settings-panel/menu/nsel/toast/pdf-bar/lightbox-bar/login-card/detail-card）底色 alpha 约 0.24–0.36 + blur 24–34px + saturate；内容层（file-row/file-list-header/card/inputs/buttons 等）用白色高光霜面（alpha 约 0.025–0.045），不叠第二层大模糊；背景是随 `--accent-rgb` 变的深色光晕（.46 橙 / .42 蓝 / .32 青 + 中央 .16 的柔和补光）。**厚度可调**：`html[data-display-mode="glass"]` 上三个倍率：`--glass-d:calc(.35 + var(--glass-t,50) * .013)`（0.35–1.65×，50 时 =1）、`--glass-blur-k:calc(.55 + var(--glass-t,50) * .009)`（0.55–1.45×，乘到所有 glass 层的 backdrop-filter `blur(...)` 里，写法 `blur(calc(Npx * var(--glass-blur-k)))`）、`--glass-glow-k:calc(1 - max(0, var(--glass-t,50) - 50) * .008)`（50→100 时 1→.6，压暗环境光晕）。各层底色写成 `rgba(..., calc(基础 alpha * var(--glass-d)))`（边框 / 白字不乘）；新增玻璃底色或 blur 时也要接上对应倍率，否则滑块调不动它。只调 `--glass-d`、不缩放背景光晕和 blur 的话，滑块在列表页几乎看不出变化（用户反馈过）；三者一起变才明显。**毛玻璃背景光晕挂在 `body::before` 的 fixed 伪元素（`html` 是 #080b15 实色底、body 透明）**：`html[data-display-mode="glass"] body{position:relative;z-index:0;}` 建局部层叠上下文，`body::before{content:"";position:fixed;inset:0;z-index:-1;pointer-events:none;background:<5层渐变 + #080b15>}` 只合成一次。旧做法把 5 层 radial-gradient + `background-attachment:fixed` 写在 html 上，手机滚动时底部跟不上（逐帧重绘大渐变）；别改回。页面滚到底仍铺满。三个回退块（`prefers-reduced-transparency` / `@supports not (backdrop-filter)` / `prefers-contrast`）必须同时加 `html[data-display-mode="glass"] body::before{display:none;}`。手机端 `@media (max-width:768px)`（glass 块末尾）把 `--glass-blur-k` 降为 `calc(.40 + var(--glass-t,50) * .005)`、隐藏 `.file-list-edge`、`.file-row{animation:none}`，减少滚动 GPU 负担。**文件表头下沿的接触面模糊**：`.file-list-head`（sticky 容器，接管原表头的 top/z-index）里 `.file-list-header` 与 `.file-list-edge` 是**同级**节点；edge `position:absolute;top:calc(100% - 2px)`、高 30px，**只有 `backdrop-filter:blur(calc(16px * var(--glass-blur-k))) saturate(150%)`，没有 background、没有 border-radius**（任何底色或圆角都会在表头下露出自己的边角，用户说「劣质」，别加回来）。遮罩用两层：`linear-gradient(to bottom,#000 0,rgba(0,0,0,.88) 32%,rgba(0,0,0,.45) 66%,transparent 100%), linear-gradient(to right,transparent 0,#000 20px,#000 calc(100% - 20px),transparent 100%)`，配 `mask-composite:intersect` + `-webkit-mask-composite:source-in`，做到纵向渐隐、左右两端也淡出。**别做成表头的 `::after`**——表头的 `backdrop-filter` 会形成 Backdrop Root，子元素的 backdrop-filter 只在其根内采样、糊不到下面文件行（Chrome 实测）；默认模式 `.file-list-edge{display:none}`（wrapper 保持原布局）。调薄玻璃时要把次要文字一起提亮（`#cbd4e0` / `#cdd6e2` 一档）并在浏览器里复核对比度。主按钮 / `.badge-admin` 在 glass 下文字用深色 `#1a1612`（橙底白字对比度不足）。末尾 `prefers-reduced-transparency:reduce` 不只是关 blur，还要把主要表面背景换成实色（`#141824` / `#0f131e`）；`prefers-contrast:more` 压平背景 + 更亮边 + 更亮文字；`@supports not (backdrop-filter)` 同样回退实色表面；这些回退压平的是 `html[data-display-mode="glass"]` 的 background，不是 body。**不要在 glass 块里给每个行/卡加独立 backdrop-filter**（玻璃套玻璃会糊）；不要改默认模式的基础样式。
  - 站点图标：图片字节存 R2 的 `_settings/site-icon`，`appearance.icon` 只存版本号（拼 `?v=` 做缓存失效）；`/favicon` 是公开路由，没上传就吐跟随主题色的默认 SVG。SVG 响应带 `CSP: sandbox`，避免直接打开时执行脚本。HTML 里的 `__SITE_ICON_URL__` / `__SITE_LOGO__` 由 `servePage` 注入，页面缓存 key 也要带上 icon。
- **加一个下拉**：直接写原生 `<select>`，`enhanceSelects()` 会把它包成 `.nsel` 组件（原生那个被藏起来当值来源）。读值仍用 `select.value`，用户选择后组件会派发 `change` 事件；动态插入的 DOM 记得再调一次 `enhanceSelects(root)`。
- **事件通知统一（2026-12-27）**：所有瞬时事件反馈（登录 / 通行密钥 / 设置保存 / 存储源测试连接 / 外观与站点图标 / WebDAV / 用户管理 / 分享提取码 / 文件请求 / 移动校验等）都走全局 `showToast(msg, type)`——默认模式右上角 toast，岛型模式同一个 `showToast` 分支进岛。**不要在各面板里再放 `form-msg` / `*-error` 之类的常驻文字元素**；设置面板统一用 `settingsMsg(text, cls)`（内部把 `ok/bad/空` 映射成 success/error/info 后调 `showToast`）。旧的 `#storageMsg` / `#appearanceMsg` / `#webdavMsg` / `#siteIconMsg` / `#loginError` / `#adminError` / `#hashGenError` / `#passkeyError` / `#reqError` / `#moveError` / `#sharePasscodeErr` 已移除，`extract.mjs` 有反向断言盯着。只有文档预览区域的正文提示（`renderPreviewFallback`）还保留 `.textContent`，不是事件提示。
- **跨源投递（2026-12-27）**：管理员在文件右键菜单 / 移动端 ⋯ 菜单 / 详情页「跨源投递」按钮（`#detailDeliverBtn`）打开 `#deliverModal`；`openDeliverDialog(key, fromSrc)` 拉 `/api/admin/settings` 找到来源源与其它可用源，目标 `<select id="deliverTo">` 动态插入后要 `enhanceSelects(slot)`；`#deliverKeep` 默认勾选（保留来源 = 复制，取消勾选 = 移动）。`confirmDeliverFile()` POST `/api/file/deliver {key, from, to, move: !keep}`，成功后 toast、`loadFiles(currentPrefix)`、`loadStorage({fresh:true,restart:true})`，若设置面板开着再 `loadSettings()`。跨源投递目前只支持单个文件，文件夹入口会直接 toast。
- **上传跟随主页当前显示的源（2026-12-27）**：存储面板没有「写入」复选框（`renderStorageSourceList` 不再渲染 `.src-check` / `.src-target-cb`，`toggleStorageTarget` 与 `set-targets` 客户端逻辑已删）。主页进度条旁的选择器 `switchStorageSource` 改 `storageSrc` 并重载列表；`storageSrc` 同时作为所有上传 / 建目录 / 文件请求的 `src` 传给服务端：`uploadSmallBatches`（每批 FormData 带 `src`）、`uploadFileMultipart.startFresh`（JSON `src`）、`createFolder` / `confirmFolderUpload` 的 `/api/mkdir`（JSON `src`）、`createRequestLink` 的 `/api/request`（JSON `src`）。`loadStorage` 以服务端返回的 `current` 为准回写 `storageSrc`（本地记的源被删后不会继续带失效的 `src` 上传）。分片断点键 `mpuKeyOf` 末尾带 `|storageSrc`，旧记录自然失效。
- **批量上传按大小拆批（BUILD 2027-01-01.5）**：`uploadFiles(fileList, uploadPrefix)` 里 `var THRESHOLD = 95 * 1024 * 1024;`（静态断言要保留这个字面量）与 `var SMALL_BATCH_BYTES = 80 * 1024 * 1024;`；循环把文件分进 `batches`（当前批非空且 `curBytes + size > SMALL_BATCH_BYTES` 时开新批）、`large`（≥95MB，或独自一批也超过 80MB 的 80–95MB 单文件）。`uploadSmallBatches(batches, prefix)` 串行发 XHR：`beginUploadBar()` 一次、`xhr.upload.onprogress` 用 `(uploadedBytes + e.loaded) / totalBytes` 算跨批进度，每批成功后再发下一批；全部完成才 `loadFiles(currentPrefix)` + `loadStorage()` + `showToast('已上传 N 个文件', 'success')` + `endUploadBar()`；中途失败保留已上传的并提示错误。不要退回旧的 `uploadSmallFiles`（一次性 FormData 会把 20 个 20MB 文件凑成 400MB 请求直接撞 Workers 100MB 上限）。
- **我的分享管理 + 浏览 / 下载统计（BUILD 2027-01-01.5）**：`shares` 表新增 `views` / `downloads`（`D1_SCHEMA` 与 `runSchemaMigrations` 的 `d1EnsureColumn` 双写，老库自动补列）；`loadShare` 带上这两个计数，`saveShare` 不覆盖它们。`db.js` 的 `bumpShareStat(env, shareId, kind)` 只做 `UPDATE shares SET <kind> = COALESCE(<kind>, 0) + 1 WHERE id = ?`，内部吞错不影响分享主流程。计数点：`handleShareInfo` 通过提取码门禁后 `bumpShareStat(env, shareId, 'views')`；`handleShareDownload` 在 `serveR2Object` 返回 `res.ok`（200/206）后 `bumpShareStat(env, shareId, 'downloads')`；未过提取码 / 文件不存在不计。`handleListShares` 返回 `expiresAt` / `expireHours` / `hasPasscode` / `views` / `downloads`（SQL 只查 `passcode_hash` 用来转布尔，不回哈希 / 盐 / src）。前端：顶栏 `#mySharesBtn`（`updateHeaderUser` 里对已登录用户设为 `inline-flex`，普通用户也可见）→ `showMySharesModal()` 打开 `#mySharesModal`（`share-manage-modal`，`loadMyShares()` → `renderMyShares()` 渲染 `.share-manage-table`，含状态徽章 `.share-badge.active/expired/pass`、浏览 / 下载列、`data-sharecopy` 复制链接、`data-sharedelete` 删除调 `DELETE /api/share/<id>`）；`#mySharesList` 的点击用委托处理，**不要**用内联 onclick 拼用户数据；Esc 同时关闭 `#mySharesModal`。分享创建仍在 `renderDetailView` 的分享区里，列表管理是独立入口。
- **加会显示用户文本的 UI**：按 6.1 选转义函数。
- **详情页「存储源」标识（2026-12）**：`storageProviderInfo(source)` 在 `src/storage-config.js`，只返回 `{ key, name }` 提供商类别（cloudflare / aws / backblaze / minio / s3；无 source 回退 `{ key: '', name: '云存储' }`），绝不返回自定义源名 / 源 id / bucket / endpoint / region。`handleFileInfo`（`/api/info`）、`handlePublicFileInfo`（`/api/public/info`）、`handleShareInfo`（`/api/share/<id>/info`）三个响应都只附 `storageProvider` + `storageLabel`；`handleFileInfo` 用请求的 `src`，`handleShareInfo` 用 `share.src`，`handlePublicFileInfo` 的源按 `getFileMeta(env, key, settings.viewSrc)` 优先、没有再用 `getFileMeta(env, key)`（与 `bucketForKey` 的读路径一致）。**不要把完整 storage source 对象、`share.src` 或设置里的源名 / bucket / endpoint 放进公开 / 分享响应**——这些接口都可能被未登录访客调用。前端 `renderDetailView` 用 `.detail-facts` 包住 `.detail-info` 与右侧的 `.detail-storage`（标题「存储源」+ `detailStorageLogo(info.storageProvider)` + `escapeHtml(info.storageLabel)`）；`detailStorageLogo` 只消费服务端返回的 provider key；glass 模式有 `.detail-storage` 覆盖；`title` 提示「只显示存储服务类型，不公开存储位置与凭据」。e2e 断言 S3 兼容存储分类、公开 / 分享响应不含 `src` / bucket / endpoint / AccessKey / 源名。
- **开关（switch）**：全部 `input[type="checkbox"]` 全局自绘成 iOS 式开关（`appearance:none`，轨道 38×22 圆角 11，关 `#4a4a4d` / 开 `var(--accent)`，18×18 白圆滑块 `::after` 选中 `translateX(16px)`，按住滑块拉长 20px；`::before` 把命中区扩到 46×30；`:disabled` 降透明）。`check-row` / `src-check` / `sharePasscodeChk` 的标签文字在左、开关在右（`margin-left:auto` / `order:2`）。**别在各处再写 `accent-color` 或 `width:auto` / 固定宽高覆盖它**（旧的 `.check-row input` / `.src-check input` / `sharePasscodeChk` 内联尺寸已清掉；原生半选 `:indeterminate` 没有开关态，业务里也不用）。
- **首页多选 / 批量 ZIP**：`zipSelectedFiles`（key→{key,name,size,src,zipPath}），`renderFileRow` 在 `.file-name` 里给文件加 `.file-select` checkbox（文件夹加 `.file-select-gap`）；全局 `input[type=checkbox]` 会被开关样式命中，所以新 checkbox 用 `input[type="checkbox"].file-select-cb` / `.fu-cb` 的高优先级选择器覆盖成 18px 圆形勾选（`border-radius:50%`，选中橙底深勾 + 细描边），别删。**不要给 `.file-select` 加负 margin**：它必须 `width:18px;height:24px;margin:0`（文件夹行 `.file-select-gap` 占同样的 18px），否则会被 `.file-name{overflow:hidden}` 把圆环左边裁掉。文件行操作按钮（下载/删除）按 HIG plain button 重做：buildCss 末尾 `@media (min-width:769px)` 同时把 `.file-actions .action-menu` 容器（背景/边框/backdrop-filter/padding/gap）和其中的 `.btn-outline` 去框，只保留图标+文字、hover 淡底、min-height:28px、padding:4px、gap:6px；必须排在 glass 块之后并去掉删除按钮 inline border-color。**手机端（≤768px）仍保留 ⋯ 下拉的玻璃面板容器**，只把里面按钮自身描边去掉；桌面规则若无 media 限定会把手机下拉的 .action-menu 背景也去掉（用户截图里的「下载/删除外面还有一层框」就是 glass 给 .action-menu 的浮层样式漏到了桌面行内操作上）。`syncFileSelectionUI` 回填勾选和按钮；`loadFiles` / `runSearch` 开头 `clearFileSelection()`。`zipSelectedFilesDownload()` 懒加载 `PREVIEW_LIBS.docx[0]`（JSZip），逐个 `GET /api/file/<key>?src=` 流式读并 `zip.file(...)`，`generateAsync({type:"blob",compression:"STORE"})` 后 `saveDownloadBlob`；`zipBusy` 防重复，`barMode === "merge"` 时 `uploadFiles` 拒绝，非 storage 时 zip 拒绝；`barMode = "merge"` 时 `setMergePercent` 才生效。
- **文件夹上传**：`#folderUploadBtn`（Chrome / Edge 走 `showDirectoryPicker` + `walkDirectoryHandle`，能遍历空文件夹；不支持时 fallback 到 `#folderInput webkitdirectory`）、`openFolderUploadPicker` / `showFolderUploadPicker` / `renderFolderUploadPicker` / `syncFolderUploadUI` / `onFolderUploadCheckChange` / `toggleFolderUploadSelectAll` / `confirmFolderUpload`。目录树用 `selDirs` / `selFiles`：勾文件自动补祖先目录、点目录级联后代、全选包括目录和文件。上传时给 `uploadFiles(clonedFiles, destPrefix)` 传目标前缀；克隆 `new File([f], rel, ...)` 让 name 带相对路径（服务端 `sanitizeFileName` 保留 `/`）。管理员先按浅→深逐个 `POST /api/mkdir {name: dp, prefix: dest}` 建出选中的文件夹（空文件夹也成立）；普通用户没有 mkdir 权限，靠带路径的文件隐式建目录，纯空目录会被拒绝。**`/api/mkdir` 仍在管理员闸之后，没改权限**。`uploadFiles(fileList, uploadPrefix)` 把列表分成 `uploadSmallBatches(batches, dest)` 与 `uploadLargeFiles(large, 0, dest)`：小文件按累计 ≤ `SMALL_BATCH_BYTES`（80 * 1024 * 1024）一批串行 POST `/api/upload`（每批一个 FormData，带 `src` 与 `prefix`，**不要退回「所有小文件塞进一个 FormData」**）；单文件 ≥95MB 或 80–95MB 的走 multipart 分片；进度条按总字节跨批累计。各函数都要把 prefix 往下传；文件夹的相对路径靠名字里的 `/` 保留。
- **进度条换字 / 数字逐位滚动**：标签换字恢复**最初的两行垂直滚动**——`rollText` 里旧字 `translateY(-100%)` 上移出、新字从下方 `translateY(-100%)` 顶入，`.rolltext{overflow:hidden;height:1.5em}` 负责裁切，两层同时 260ms `var(--ease-out)`。滚动时只给 `#storageLabel.rolling` 加两项优化：容器上下边缘 `mask-image:linear-gradient(to bottom,transparent 0,#000 12%,#000 88%,transparent 100%)`（`-webkit-mask-image` 同步）避免字形被 `overflow:hidden` 切出硬边；两层用 `@keyframes rollTextBlur` 在 260ms 内做 `0% blur(0) → 45% blur(2px) → 100% blur(0)` 的运动柔化（旧版恒定 4px，2px 更克制且起落平滑，滚动结束即清晰；`will-change:transform` 只在滚动期间挂上）。**不要改回 `scale` 交叉淡化，也不要恢复旧的 `.rolltext.rolling{overflow:visible}` / `.rolling .rt-next{top:0}`（会把垂直滚动破坏成叠字）**；`270ms` 后收尾清 inline transform/opacity/filter/width 并移除 `.rolling`（遮罩与模糊同时撤掉，静止文案完全清晰）。非 storageLabel 的 storageText 只做数字逐位滚动，不套标签遮罩/模糊。`rollDigits` 把数字拆成 `.d-col`（`.d-old` / `.d-new`），只给变化位设 transition，`transition-delay = fromRight * (150+20)ms`（个位先、十位次之……），结束 timer 回写纯文本；`beginUploadBar/setUploadPercent/beginDownloadBar/setDownloadPercent/beginMergeBar/setMergePercent` 已都用 `setRollTextInstant` / `rollDigits`。不要把 `%` 拼进数字文本（`#storagePct` 独立）。打包进度标签「合并」由 `beginMergeBar` / `endMergeBar` 管（`.storage-bar.merging`）。
- **存储源卡片 provider logo**：`SRC_LOGO_PATHS`（simpleicons 的 cloudflare/backblaze/minio 路径）+ `storageProviderInfo(源)`（内置 R2 → cloudflare；S3 按 `new URL(endpoint).hostname` 判 cloudflarestorage.com / amazonaws.com / backblazeb2.com / minio / 通用 s3）+ `storageProviderLogoSvg`（AWS、通用 S3 用字标本）。`renderStorageSourceList` 在 `.src-item` 末尾插 `.src-logo.logo-<provider>`（aria-hidden，opacity .2）；`.src-item` `position:relative;overflow:hidden;padding-right:62px` 给 logo 留位，`.src-check/.src-main/.src-actions` 提到 z-index:1。**不要再把 `s.endpoint` push 进 `bits`**（S3 卡片只显示文件数/占用/桶名）；endpoint 只在编辑表单里。
- **玻璃厚度滑块**：`.glass-thickness-head` margin-bottom 10px、`.glass-thickness-ends` margin-top 2px；**不要加回 `.glass-range:focus-visible` 的 thumb box-shadow 高亮环**（用户反馈点击拖动时不要高亮框；`.glass-range{outline:none}` 保留）。
- **TXT 阅读器**（2026-12）：`src/pages.js` 里的 `openTxtReader` / `ensureTxtReaderDom` / `renderTxtReaderText` / `splitTxtChapters` / `txtReaderOnScroll`；详情页的「阅读模式」按钮 `#openTxtReaderBtn`（仅 `isText && fileSize <= TEXT_PREVIEW_MAX` 才渲染，且只读同一份 `previewUrl`）。偏好存 localStorage `txtReaderPrefs`（`fontSize` 14–28 / `theme` dark|sepia|light），阅读位置存 `txtReaderPos:<fileKey>`（`pct`）。文本解码走 `decodeTxtBytes()`（与 `renderTextPreview` 共用）。
- **通行密钥（Passkey / WebAuthn，`src/passkey.js`）**：支持 ES256 / ES384 / ES512 / EdDSA(Ed25519) / RS256 / RS384 / RS512 / PS256 / PS384 / PS512（COSE alg：-7/-35/-36/-8/-257/-258/-259/-37/-38/-39；`PASSKEY_ALGORITHMS` 表，顺序即 begin 的 `pubKeyCredParams` 偏好，ES256 排第一）。COSE 公钥 → JWK（`coseToJwk`）；ECDSA 验签要把 WebAuthn 的 DER 签名转 P1363（`derToP1363`，P-521 的 DER 正文 >127 字节要用长格式长度——测试夹具 `rawToDer` 也要支持）；EdDSA/RSA 签名原样。存储：ES256 保持旧的 `base64url(0x04||x||y)`（老凭据兼容）；其它算法存 `'jwk:'+base64url(JSON JWK)` 在同一 `pub_key` 列。注册 finish 会用 `importPasskeyJwk` 试导入公钥（当前运行环境不支持的算法/曲线当场 400，免得注册成功却登录不了）。RSA 要求 modulus 2048–8192 位；PS 的 saltLength = 哈希字节长（32/48/64）。登录验签入口 `verifyPasskeySignature(cred, sigB64, signedData)`。
- **图片灯箱的拖动 / 全局拖拽上传**：灯箱放大后拖动是 pointer 事件平移（`lightboxState.x/y`、`lightboxClampPan`、`transform: translate(...) scale(...) rotate(...)`；`#lightboxImg.draggable=false` + `dragstart` 阻止默认；`.zoomed`→grab、`.dragging`→grabbing+关过渡）。**别给灯箱/详情预览的 `<img>` 恢复原生拖拽**；全局 drop 上传的 `canDrop()` 除 hash 外还必须看 `detailView` / `mainContent` 的真实可见性——点文件名进详情走 `.js-open` 的 click（`preventDefault`，hash 不变），只查 hash 会把灯箱里拖图片当作「拖入文件」直接 `uploadFiles()`（BUILD .30 修的 bug）。

### 6.4 前端生成的写法（2026-12 重构后）

前端代码不再是一行行 `js += '...'`，而是整块模板：

```js
  c += block(String.raw`
.topstack{position:sticky;top:48px;z-index:90;}
.search-box{display:flex;align-items:center;}
  `);
```

规则：

- **块内从第 0 列写**（不缩进）。`block()` 只剥掉外层那两个换行，不做缩进裁剪——因为块内代码本身可能整段有基准缩进（HTML 片段），按最小缩进裁会把那层吃掉。
- 只有「连续 ≥4 行纯字面量」才折成块；带变量插值的行、1–3 行的短片段仍写 `js += '...'`，免得为了 1 行内容包 3 行壳。
- 块内**不能出现反引号和 `${`**。出现了就得退回普通拼接（现在的生成物里没有，`extract.mjs` 也不允许）。
- 块内不需要转义单双引号，`\` 也保持字面量（`String.raw` 的作用），所以正则、`\n` 这类写法照抄即可。

**纯重构/纯搬移时，用字节对比验收**（2026-12 拆模块就是这么做的）：

```powershell
# 拆分前的单文件基线在 Git 历史里（拆分提交 45762f6 的父提交）：
git show 45762f6^:worker.js > $env:TEMP\old-worker.mjs
# 分别 import 旧基线（临时 .mjs）与 src/index.js，用同一 env 请求首页 / favicon，比较生成的 HTML 是否逐字节全等
```

`test/client.js` 是生成的，也能直接对比：重构前后 `node test/run.mjs` 得到的 `client.js` 应当逐字节一致。**只要生成的 HTML/JS 有任何一个字节不同，就说明只是"看起来一样"，不是纯重构。**

### 6.5 动效约定（2026-12）

`buildCss()` 末尾有一段「动效系统」，集中放 duration / easing token 和 `@keyframes`：

- token：`--dur-1:120ms`（按下）、`--dur-2:200ms`（淡入淡出）、`--dur-3:340ms`（弹窗升起）；`--ease-out`、`--ease-spring`
- 只动 `transform` 与 `opacity`，不动 `width/top/left` 之类的布局属性
- 常用类：`.pane-in`（分栏切换）、`.card` 的 `--i`、`.file-row` 的 `--i`（错峰入场）、`.leaving`（toast 退场）、`.closing`（弹窗退场）
- 错峰序号由 JS 写进 `style="--i:N"`，**上限 12**：行数再多就都算第 12 行，否则大目录要等好几秒才显示完
- 最后一段 `@media (prefers-reduced-motion:reduce)` 把动画/过渡压到 0.001ms——**新加动效不用单独处理，但别用 JS 定时器做动画**，那样这层兜不住
- 原则来自 HIG `motion.md`：动效只表达「状态变了 / 层级变了」，频繁交互（悬停、滚动）不做大动作
- **别给「默认隐藏、靠 class 才显示」的元素加 `animation`**：`fill-mode: both`/`forwards` 的终态会盖掉 `opacity:0`，元素会永远显示（手机上的 ⋯ 菜单就是这么坏的）。动画只加在 `.open` 这类展开态上
- 带入场动画（`fill: both`）的列表行会各自建立层叠上下文，行内弹出的浮动菜单需要给该行抬 `z-index`（见 `.file-row.menu-open`）
- **玻璃材质（高斯模糊，2026-12 保留，别删）**：默认模式下只用在浮于内容之上的功能层 —— `.modal-overlay` blur(18px)+rgba(0,0,0,.45)、`.modal`/`.settings-panel` blur(24px)+rgba(30,30,30,.86)、`.header`/`.topstack` blur(16px) rgba(24,24,24,.78)、`.context-menu`/`.action-menu`/`.nsel-list` blur(20px)、`.toast`（半透明类型色）blur(16px)、`.pdf-bar` blur(14px)、`.lightbox-bar`、`.drop-hint`/`.drop-hint-inner` blur(18px/24px)。有 `@supports not (backdrop-filter)` 回退与 `prefers-reduced-transparency:reduce` 降级（回到实色）。
- **毛玻璃显示模式（2026-12）**：用户在外观里选的 `glass` 模式，见 §6.3 的「显示模式」条目。全套玻璃样式在 `buildCss()` 末尾独立一块；靠 `<html data-display-mode="glass">` 启用。不要把它和上面默认模式的玻璃混在一起改：默认模式必须保持现状。设计依据 `apple-design` skill：`materials.md` / `liquid-glass.md`（Liquid Glass 只给功能层，内容层用 standard materials，别 glass-on-glass）、`color.md`（glass 本身无固有色，克制染色；橙底白字仅 2.32:1 → 用 `#1a1612` 深字）、`accessibility.md`（小字 ≥4.5:1，尽量 7:1；尊重 reduced-transparency / contrast / reduced-motion）。
- 曾经有一版把回弹/缩放/流光都删掉的动效改造（BUILD 2026-12-13.22），用户反馈「AI 味太重」后**已整体回退**（2026-12-13.23 回到原来的 popIn/spring/错峰/流光），只保留上面的高斯模糊。

## 7. 本地调试

```powershell
node test/serve.mjs        # http://127.0.0.1:8788  账号 admin / 密码 pw
```

- 内存版 R2（进程内 Map），**重启即清空**（数据不留存）。
- 内存桶实现了最小语义的 multipart（含断点续传），所以本地也能测 >95MB 的分片上传——但仍是全量缓冲，**别用它压几 GB 的文件**。
- **没有热重载**：改完 `src/` 下模块必须重启进程。
- 请求/响应全量缓冲，别用它压大文件。
- Turnstile 用环境变量 `TS_SITE_KEY` / `TS_SECRET` 注入。

## 8. 测试

```powershell
node test/run.mjs     # = npm test
```

四个步骤：对 `src/*.js` 逐个 `node --check`、`test/test.mjs`（758 条 e2e）、`test/extract.mjs`（668 条前端静态断言：667 OK + 1 WARN，后端源码断言读取 `src/` 所有模块的拼接文本）、生成的客户端 JS 语法检查。`test/test.mjs`、`test/extract.mjs`、`test/serve.mjs` 都直接 import `src/index.js`，不再拷贝 `worker.mjs`。

元数据相关的断言跑的是**真 SQLite**：`test/d1.mjs` 把 D1 接口（prepare/bind/first/all/run/batch/exec）套在 `node:sqlite` 上，所以建表语句、`ON CONFLICT`、事务行为都是真的在验。

**两个必须知道的坑**（详见 `docs/audit-2026-11-14.md`）：

1. `test/extract.mjs` 曾经**不会返回非零退出码**，MISS/FAIL 不影响 `run.mjs` 的结果（「假绿」）。2026-11-14 已修：脚本会统计 MISS/FAIL 并以退出码 1 结束。**如果你看到「全部通过」但上面有 `MISS`/`FAIL` 行，说明计数逻辑被改坏了，先修它。**
2. `test.mjs:810` 那段用 `new Function` 的「未定义引用检查」其实只检查语法，抓不到 `ReferenceError`。

`test/client.js` 是跑测试时生成的中间产物，已被 `.gitignore` 排除，**不要提交**。

## 9. Git 约定

- 分支 `main`，本地身份 `Fireank <fireank@localhost>`（如需改：`git config user.email ...`）。
- 提交信息中文、一句话说清「为什么」，前缀沿用：`fix:` / `feat:` / `refactor:` / `docs:` / `test:` / `chore:`。
- 一次提交一个主题。改 `BUILD` 的提交里不要混入无关重构。
- **不要提交**：`备份代码.txt`（.31 旧快照，带已知 bug，见 audit）、`test/client.js`、任何含密钥的文件。

## 10. 已知雷区

完整清单见 `docs/audit-2026-11-14.md`。改代码前至少记住这四条：

1. **`serveR2Object`（`src/storage.js`）不能用 `object.range` 判断 206**，必须以「客户端真的发了 Range」为准，否则移动端 Chrome 下载会判非法响应。已有回归测试（`test.mjs:241`）盯着。
2. **内部 key**（`_users/` `_shares/` `_requests/` `_attempts/` `_settings/` `_files_meta.json` `_storage_meta.json`）任何新端点都要用 `isInternalKey` 挡掉。
3. **元数据在 D1，读写都走 `db(env)`**（`src/db.js`）：写单条用 `upsertFileMeta` / `deleteFileMeta` / `renameFileMeta`，**别再调用 `saveFileMeta`（整表重写）**。涉及计数的逻辑仍然要小心：`handleRequestUpload`（`src/requests.js`）里的额度累加只信任 `await` 之前读到的值（有血泪注释）。
4. **失败限速的计数键**同时按主体和 IP 记（`_attempts/`），新增「可被穷举」的入口要照抄 `checkLocked` / `recordFail` 这套。
5. **`/api/storage` 有两个数据源**：配齐 `CF_ACCOUNT_ID` + `CF_API_TOKEN` + `R2_BUCKET_NAME` 时走 GraphQL Analytics（`r2StorageAdaptiveGroups`，按小时聚合、有延迟、结果在 isolate 内缓存 5 分钟），否则回退 `_storage_meta.json` 的本地累计计数（只增不减）。改这个接口时两个分支都要照顾到，返回里始终带 `source`。
6. **读文件必须按记录里的 `src` 选后端**，不能用当前显示 / 上传源——`viewSrc`（以及请求里显式带的 `src`）只决定**新上传**写哪个源，存量文件各在各的桶里。见第 11 节。

## 11. 存储源（多源：内置 R2 + N 个兼容 S3）

**两层结构**（改之前务必理解）：

```
控制面（永远在 D1）：users / passkeys / files / shares / requests / attempts / settings / storage / mpu
数据面（多选）：     文件字节，内置 R2 + 任意多个 S3 兼容存储
```

- `files` 主键是 **`(key, src)`**：同一路径可以在多个源上各有一条记录，大小/归属/公开状态各自独立。
  `src` 存的是**存储源 id**：内置 R2 是 `'r2'`，S3 源形如 `'s3-<8hex>'`（**不再是**老的 `'r2'|'s3'` 两值）。
- 存储源设置存在 D1 `settings`（key = `storage`）：
  ```js
  { sources: [{ id, type:'r2'|'s3', name, endpoint?, region?, bucket?, accessKeyId?,
                secret?{iv,data}, pathStyle?, updatedAt? }],
    viewSrc: id }        // 当前显示源，同时也是新上传源（文件列表 / 搜索 / 详情 / 下载 / 上传都跟着它；WebDAV 的源在 settings.webdav 里单独选）
  ```
  R2 永远在 `sources[0]`、不可删改。老形状 `{source, s3:{...}}` **读到即迁移并写回**（幂等，见 `migrateLegacyStorageSettings`；老 `source:'s3'` 迁成 `viewSrc` = 该 S3 源）。旧数据里若还有 `uploadTo`（多目标写入时代），`normalizeStorageSettings` **直接忽略并丢弃**，不再用于上传；没有「写入」开关了。
- `secret` 是 AES-GCM 密文，密钥 = `sha256('r2-drive/settings-enc/v1:' + (TOKEN_SECRET||ADMIN_PASSWORD))`。**换 TOKEN_SECRET 会解不开**，需要去面板重填 Secret（`resolveS3Config` 会给出明确报错）。

**代码位置**：配置纯函数与 secret 加解密在 `src/storage-config.js`；S3 协议实现在 `src/s3.js`；多源调度 / 用量 / R2 对象响应在 `src/storage.js`；`loadStorageSettings` / `saveStorageSettings` 的 D1 持久化与 `src/db.js` 放在一起（避免与 `db()` 循环依赖）。

关键函数（按调用顺序）：

| 函数 | 作用 |
|---|---|
| `loadStorageSettings` / `saveStorageSettings` | 读写 D1 `settings` 的 `storage` 行；读时顺手做老形状迁移 |
| `migrateLegacyStorageSettings(raw)` | 纯函数：老 `{source,s3}` → 新形状（老配置里的 `src:'s3'` 记录由 `importLegacyR2` 改写成真实源 id） |
| `pickSource` / `sourceUsable` / `publicSource` / `resolveSourceConfig` | 按 id 取源 / 能不能用 / 给前端的形状（无 secret）/ 无 secret 的配置 |
| `sealSecret` / `openSecret` | AES-GCM 加解密 |
| `resolveS3Config(env, source)` | **一个源对象** → 可直接发请求的配置（含解密后的 key） |
| `s3Send` | 手写 SigV4（AWS4-HMAC-SHA256），payload 固定 `UNSIGNED-PAYLOAD`（要求 HTTPS） |
| `s3Backend(cfg)` | 把 S3 包装成 R2 绑定那套接口：`head/get/put/delete/list` + 分片 4 方法 |
| `dataBucketFor(env, src)` | 按源 id 取后端（`'r2'` → 绑定本身；其它 → 现场构造 S3 适配器） |
| `bucketForKey(env, key, src)` | 该 key 走哪个后端：带 src 就用它；不带就按 viewSrc 的记录、再退任意一条、最后 r2 |
| `uploadTargets(env, requestedSrc)` | 解析**单个**上传后端：`requestedSrc || viewSrc || r2`；源不存在 / 配置不完整直接抛错（handler 转 400）。普通上传、分片 init、新建目录、文件请求上传都走它，返回 `[{src, bucket}]`（长度恒为 1） |
| `listData(env, opts)` | **单源**列表（`opts.src`，默认 r2）；光标就是该后端的原生 cursor，不再合并 |

新增文件时必须写 `src`；新增加「按 key 读写对象」的接口时，用 `bucketForKey` 而不是直接 `env.MY_BUCKET`。
上传路径统一走 `uploadTargets(env, src)`（只返回一个目标），别自己直接写 `env.MY_BUCKET`，也别假设它会返回多个源。

**多源语义（别改，改之前先想清楚可预期性）**：

- 普通上传 / 新建文件夹：只写**一个**源——客户端上传统一带主页当前显示的 `src`，缺省用服务端 `viewSrc`；每个文件一条元数据。`POST /api/upload` 的 `src` 不存在 / 不可用时 400（不会悄悄退回 R2）。
- 文件请求：创建请求时把当前显示源（或 body 显式 `src`）记进 `requests.src`；之后公开页提交都写这个源（`handleRequestUpload` 调 `uploadTargets(env, req.src)`）。
- 分片上传：`init` 只为当前源（或显式 `src`）建一个 multipart，返回 `targets:[{src,uploadId}]`（长度 1）；`part/complete/abort` 按 `mpu` 旁路表里的 `src` 找后端。前端 `mpuKeyOf(file, prefix)` 末尾带 `|storageSrc`，避免切源后错误续传另一个源的会话。
- 删除：带 `?src=` 只删那个源上的副本；**不带 `?src=` 删掉这个 key 在所有源上的副本**。普通用户只删得掉自己拥有的那些副本（别人的副本跳过，返回 `skipped`）。
- 移动/重命名：每个副本**在自己的源内**搬（不跨源搬家）。`body.src` 可只搬一个源。
- **跨源投递**（`handleDeliverFile`，`POST /api/file/deliver`，仅管理员）：`{key, from, to, move?}`。服务端从 `from` 源读对象流直接 `put` 到 `to` 源，字节不经过用户设备；`move` 缺省 / false = 复制（来源保留），true = 复制成功后删来源对象、删来源元数据、扣来源用量，并 `reassignSharesSource` 把 `shares.src` 改指向目标源（旧分享链接继续可用）。目标已有同名文件直接 409 `TARGET_EXISTS`（不覆盖）；只支持单文件，目录 key → 400；内部 key → 403；来源/目标源不存在 → 404；来源对象不存在 → 404。复制会按大小给目标源累加用量（`addStorageBytes`）。`s3Backend.put` 支持 `options.contentLength`（流式复制进 S3 必须带 `content-length`，且参与 SigV4 签名）。
- 分享固定在创建时那个源（`shares.src`），否则同一 key 多个副本会让链接指向漂移。
- 用量：`computeS3Usage(env, srcId, force)` 每个源一份缓存（`s3UsageCaches`），别退回全局单例。
- `storage` 表（`r2_bytes`/`s3_bytes`）是历史形状，**所有非 R2 源都汇总进 `s3Bytes`**；每源真实用量现算，不靠这张表。

S3 侧的硬限制（都已处理，改的时候别改回去）：

- **Workers 没有 MD5**，而 S3 `DeleteObjects` 要求 `Content-MD5` → 批量删除退化成逐条 DELETE（每批 20 并发）。
- 没有 `DOMParser` → `ListObjectsV2` / 分片响应都用 `xmlTag` / `xmlBlocks` 这两个正则小工具解析。
- 分片上传的 uploadId 两边不通用 → 用 D1 的 `mpu` 表旁路记录 `{src,key}`，complete/abort 时读它。
- `pathStyle` 默认开（R2/MinIO/B2 必需）；AWS 可关，关掉时把桶名塞进 host。

测试：`test.mjs` 里的 `makeFakeS3()` 内存假 S3（按 path-style 解析 URL、支持分片、桶名即隔离维度）覆盖了
配置保存、密钥加密落盘、上传只写当前显示源（含显式 `src` 覆盖）、`set-targets` 已取消、按源列表/搜索/删除、同名文件两源各一份、
跨源投递（复制 / 移动 / 冲突 409 / 分享改源 / S3↔R2 双向）、文件请求与 mkdir 指定源、分片单目标会话、删源报告孤儿记录、
老调用形状兼容，以及 `files` 单主键→复合主键的**结构迁移**。
改存储源相关代码时先跑它。

## 12. 元数据层（D1）

**所有元数据都在 D1**，文件字节不在。`db(env)`（`src/db.js`）是唯一入口：检查绑定 → 建表（`D1_SCHEMA`，`CREATE TABLE IF NOT EXISTS`，按 DB 实例用 WeakSet 记住）→ 一次性导入旧数据 → 返回 DB。存储源设置的持久化读写也在 `src/db.js`；外观（`settings.appearance`）的读写由 `src/appearance.js` 负责。

旧版升级不用手动迁移：检测到 `settings.legacy_imported` 不存在时，读 R2 里的 `_users/users.json`、`_files_meta.json`、`_storage_meta.json`、`_shares/*`、`_requests/*`、`_attempts/*`、`_settings/storage.json`、`_settings/mpu/*`，用 `INSERT OR IGNORE` 批量导入（每 40 条一个 batch），最后写标记。失败时清标记、下次重试，不阻塞服务。

改元数据时的规矩：

- **写单条不要整表重写**：用 `upsertFileMeta` / `deleteFileMeta` / `renameFileMeta` / `setFilePublished`——**不要整表重写**（旧的 `saveFileMeta` 已删除）。
- **多语句要原子就用 `database.batch([...])`**：`saveUsers`、`savePasskeys`、`deleteFileMeta(keys)` 都靠它做事务。
- **列表查询用索引列**：`files.owner`、`passkeys.username`、`shares.created_by`、`requests.created_by` 都建了索引。
- **`return await handleX()`**：路由 if 链里必须 await，否则 handler 抛错不会走外层 `catch`，会变成未处理拒绝。`extract.mjs` 里有一条断言盯着。

本地/测试用的是 `test/d1.mjs`（node:sqlite 之上的 D1 适配层），跑的是真 SQL。

- **部署前直接放进内置 R2 桶的对象**：`db(env)` 首次初始化时（旧 JSON 导入之后）会调用私有 `adoptExistingR2Objects(env)` 分批认领——每批 `MY_BUCKET.list({limit:1000, cursor})`，跳过 `isInternalKey` 与目录占位，`INSERT OR IGNORE INTO files (key, owner, published, uploaded, src, size)` 把所有孤儿对象登记成 `owner='admin'`、`published=0`（不要自动公开，私有桶里的旧文件可能敏感），按实际插入条目的 size 累加本地 `storage` 用量；游标存 `settings.r2_objects_adopt_cursor`，扫完写 `settings.r2_objects_adopted` 并删除游标，下个 isolate/请求直接跳过。`d1Bootstrapping` 防止认领/旧导入期间嵌套 `db()` 重入，`d1AdoptDone` 只是本 isolate 的完成缓存；别去掉 `r2_objects_adopted` 持久标记（否则会重复扫描，且可能在重命名中途把新对象误认领造成 `UNIQUE constraint failed: files.key, files.src`）。管理员在「设置 → 文件」把它设为公开后普通用户/分享/公开接口才可见；管理员主列表本来就能直接列桶看到它们，但管理后台文件列表、普通用户、发布/分享和用量统计都要靠这次认领补齐。

## 13. WebDAV

实现：`src/webdav.js`（`handleWebdav` / `davAuthenticate` / `loadWebdavSettings` / `resolveWebdavRoute` / `handleSaveWebdav`）。
**设置存 D1 settings 的 `'webdav'` 行**：`{ enabled, mainSrc, paths:{srcId:'/dav...'}, username, passwordHash, passwordSalt }`。
`enabled` 默认 false（「设置 → WebDAV」里手动勾）。`paths` 每个存储源一条（主源默认 `/dav`，其它默认 `/dav-<id>`），
保存时校验：以 `/` 开头、只允许字母数字 `. _ ~ -` 和 `/`、≤64、不能以 api/s/r/favicon 开头、不能相同或互相包含。
`username` 为空 = 沿用网盘账号（admin / users 表）；非空 = 只接受这一组凭据（role 固定 admin，密码 PBKDF2 哈希）。
`webdavPublic()` 是给前端的形状（不回传 hash / salt）。保存路由：`POST /api/admin/settings/webdav`（仅管理员）；
`GET /api/admin/settings` 的返回里多了 `webdav` 字段。

1. **路由要排在页面兜底之前，而且是动态的**：`index.js` 在 `try` 开头、**OPTIONS 预检之前**就
   `const davRoute = (path !== '/' && !path.startsWith('/api/')) ? await resolveWebdavRoute(env, path) : null;`（未启用返回 null）。
   随后 CORS 预检 `if (method === 'OPTIONS' && !davRoute) return corsResponse(null);`；路由链里
   `if (davRoute) return await handleWebdav(request, env, path, davRoute);`。还要保留「未启用（或链接被改走）时旧的 /dav → 404 文本」分支。
   `path === '/'` 与 `/api/...` 不查设置（性能）。
2. **base 必须全程显式传**：`handleWebdav(..., davRoute)` 得到 `{src, base}`；`davKeyOf(pathname, base)`、
   `davHref(key, base)`、`davPropfind(..., base)`、`davPropResponse(..., base)`、`davLockDiscovery(lock, base)`、
   `davProppatch(..., base)`、`davMoveCopy(..., base)`、`davLock(..., base)` 都要带，**别再写死 `/dav`**。
   `Destination` 头也用 `davKeyOf(url.pathname, base)` 解析。
3. **src 由链接决定**（不再是 viewSrc）：`davRoute.src` 传给每个 `davXxx` 的 src 参数；`viewSrc` / 进度条选择器只影响网页端（列表与上传），不影响 WebDAV。
   多源时各链接是独立路径空间，写入只落该链接对应的源（网页端上传则写当前显示源）。
4. **204 不能带 body**：`new Response('', { status: 204 })` 会直接抛 `Invalid response status code`，`davEmpty()` 里对 204/205/304 用 `null`。
5. **写操作必须复用网页端那套底层函数**（`upsertFileMeta` / `deleteFileMeta` / `renameFileMeta` / `fixupSharesForMove`），否则 WebDAV 传的文件网页里看不见、分享链接也会断。锁只用 D1 的 `dav_locks` 表记录，够满足 Windows/Office 的 LOCK 往返，不做精细互斥。
6. **鉴权**：`davAuthenticate(request, env, cfg)` 在设置了自定义凭据后只看 cfg（`verifyPassword(password, cfg.passwordHash, cfg.passwordSalt)`，role=admin），否则走原来的 admin 密码 / users 表；失败仍走 `checkLocked` / `recordFail`（锁键 `dav-user-<name>` / `dav-ip-<ip>`）。session cookie 兜底仍在。
7. **前端**：设置面板 `paneWebdav`（nav 按钮 `data-pane="webdav"`）；`switchSettingsPane` 的 panes map 已加 `webdav: "paneWebdav"`；`renderWebdavPane()` 动态生成每个源一行（`.wd-path-row` + `.wd-path-input`）。「主源」的 `<select id="webdavMainSrc">` 是动态填 option 的：**填完要拆掉旧 `.nsel` 再 `upgradeSelect(sel)` 重建自定义下拉**，否则下拉里没有选项。

测试在 `test/test.mjs` 的「WebDAV」段与「WebDAV 设置」段：覆盖默认关闭 404、手动启用、自定义链接 / 主源 / 多源、
自定义用户名密码、清空用户名回退网盘账号、改名 / 删源、校验错误（保留前缀 / 冲突 / 缺密码）等。

## 14. 分片上传 / 断点续传

- 分片记录在 D1 的 `mpu_parts`（**不用 R2 的 listParts**：R2 绑定的 `resumeMultipartUpload` 没有这个方法，S3 的 ListParts 还要额外解析 XML；自己记账两个后端行为一致）。
- 客户端把 `{key, uploadId}` 存进 localStorage，键是 `mpu:<prefix>|<name>|<size>|<lastModified>|<storageSrc>`（末尾带存储源）——所以**必须重新选择同一个文件且待在同一个源**才能续传（浏览器拿不到上次的 File 对象）。
- 续传前先 `GET /api/upload/multipart/status`，把已传分片倒进 `state.done`，只补缺口；单片失败重试 3 次再整单失败。
- 中断时**不 abort**（保留会话给下次续传），只有用户主动取消或服务端报会话失效才 abort；孤儿分片靠 R2 生命周期规则清。
- `complete` 里要先 `head` 一次拿真实大小再写 `files.size`——每片的 Content-Length 只是那一片的大小，写死 0 会让分片上传的元数据大小永远是 0（这个 bug 已修，测试盯着）。

## 15. 开源仓库（两个副本）

GitHub 上的公开仓库在 `../fireank-drive`（独立 git 仓库），**本目录仍是开发副本**。两者差异只有一处：

| 文件 | 本目录（开发副本） | 公开仓库 |
|---|---|---|
| `wrangler.jsonc` | 真实的 Worker / 桶 / `database_id` | **占位符**（`my-drive-bucket`、`REPLACE_WITH_YOUR_D1_DATABASE_ID`） |

其余文件一律以本目录为准，改完这样推：

```powershell
node tools/sync-public.mjs --check   # 先看差异
node tools/sync-public.mjs           # 同步过去（不会覆盖公开仓库的 wrangler.jsonc）
cd ../fireank-drive
git add -A && git commit -m "chore: sync from dev" && git push
```

- **别直接在 `../fireank-drive` 里改代码**，下次同步会被覆盖
- `tools/sync-public.mjs` 自己不进公开仓库（同步清单里没有它）
- `备份代码.txt`、`node_modules/`、`dist/`、`.wrangler/`、`test/client.js` 都不公开；`src/` 下全部 `.js` 都会公开（`tools/sync-public.mjs` 自动遍历该目录）

## 16. 相关文档

- `README.md` —— 面向用户的功能与部署说明（含 API 路由表），改接口时同步更新。
- `docs/audit-2026-11-14.md` —— 接手时的全量代码审计：安全、功能缺陷、死代码、测试缺口，含行号与修复建议。
- `tools/hash-admin-password.mjs` —— 管理员密码哈希生成器；**它的 PBKDF2 参数与 `src/auth.js` 的 `verifyAdminPassword`（base64url 与 `src/crypto.js` 保持一致）必须手工保持一致**，`test.mjs:666` 有一条跨进程测试兜底。

## 17. 设备互传（P2P：浏览器到浏览器 WebRTC 直传）

页面 `/transfer`（公开，未登录可用；`/transfer?c=<6位传输码>` 预填传输码；主页工具栏 `#transferBtn` 进入）。实现：`src/transfer.js`（服务端信令）+ `src/pages.js` 的 `showTransferView` / `transfer*` 客户端函数；D1 表 `transfer_rooms` / `transfer_signals` 在 `src/db.js` 的 `D1_SCHEMA`。**文件字节走 WebRTC DataChannel，不经过 Worker/R2**，服务端只转发 WebRTC 握手信令。

- **双信令 + DO 可选**：`transferSignalingMode(env)` = `env.TRANSFER_ROOM` 已绑定 ? `'do'` : `'d1'`。绑定存在时创建/加入接口返回 `signaling:'do'`，客户端连 `/api/transfer/ws?code=&role=&token=`，Worker 校验房间与令牌后把升级请求 `stub.fetch(request)` 转给 `env.TRANSFER_ROOM.idFromName('transfer-room:'+code)` 对应的 `TransferRoom` DO，DO 用 Hibernation API（`acceptWebSocket` + `webSocketMessage` / `webSocketClose` / `webSocketError`）把一端的 JSON 文本原样转给另一端；同角色重连先 `close(4001)` 旧连接。**未绑定 DO、或 WebSocket 建连失败时客户端自动退回 D1 轮询**（`POST .../signal` 写 `transfer_signals`，`GET .../poll?since=` 增量读），所以 DO 不是必选项，不要把它做成强制。开发仓库 `wrangler.jsonc` 有 `durable_objects.bindings`（`TRANSFER_ROOM` → `TransferRoom`）+ `migrations: [{tag:'v1', new_sqlite_classes:['TransferRoom']}]`；**公开仓库的 `wrangler.jsonc` 是占位符、保持不绑定 DO**（D1 信令照样能用）。DO 类必须从入口模块导出（`src/index.js` 的 `export { TransferRoom } from './transfer.js'`）。
- **公开路由**（排在登录闸之前、`/api/` 页面兜底之前，全部 `return await handle...`）：`POST /api/transfer/room`、`POST /api/transfer/room/<code>/join`、`POST /api/transfer/room/<code>/signal`、`GET /api/transfer/room/<code>/poll`、`GET /api/transfer/ws`、`POST /api/transfer/presence`、`POST /api/transfer/presence/invite`。鉴权靠房间码 + 房间令牌（`X-Transfer-Token` 头 / WS query `token`；`timingSafeEqualStr` 比较），不是 session cookie。
- **房间规则**：6 位码（字母表 `ABCDEFGHJKMNPQRSTUVWXYZ23456789`，不含 I/L/O/0/1；归一化会大写并去掉非字母数字，`/join` 里可以带 `-` 格式）；`TRANSFER_ROOM_TTL_MS` = 10 分钟（从创建起算）；host / guest 两个座位，`join` 用 `UPDATE ... WHERE guest_joined = 0 AND expires_at > ?` 原子占座，第三个加入返回 409 `ROOM_FULL`；带 `{token}` 的 join 可恢复原角色（刷新页面用）；加入失败按 IP 记 `_attempts/transfer-join-ip-<ip>`，20 次失败锁 10 分钟（429 `TOO_MANY_ATTEMPTS`，照抄 `checkLocked` / `recordFail`）；同时存在的房间上限 200，创建时顺手清理过期房间和它的信令；满 / 过期（`loadLiveTransferRoom`）会在访问时删掉该房间的信令与记录。
- **信令消息**：只接受 `{type:'offer'|'answer'|'ice', ...}`，单条 JSON ≤ 16KB，每房间最多 400 条（`TRANSFER_MAX_SIGNALS`），超了 429；poll 只返回 `id > since AND sender != 当前角色`，每页最多 100 条。房间码不是密码级强度，靠 10 分钟过期 + 加入限速 + 令牌保护；不要把完整 storage source / 文件元数据放进这些响应。
- **客户端（`pages.js`）**：guest 创建 `RTCPeerConnection`（STUN：Cloudflare + Google，**没有 TURN**）与 DataChannel `transfer` 并发出 offer；host 收到 offer 后 `setRemoteDescription` → answer → `ondatachannel` 接管；双方 trickle ICE。**ICE 候选可能早于 offer/answer 到达**：先放进 `session.remoteCandidates`，`transferNewPeer()` 里**不要清空它**，`setRemoteDescription` 后再 `transferFlushRemoteCandidates()` 补加。DataChannel 协议：JSON 文本 `{t:'meta',id,name,size,mime}` → 若干 16KB 二进制块（`TRANSFER_CHUNK_SIZE`，`bufferedAmount > 1MB` 时等 `bufferedamountlow` 背压）→ `{t:'file-end',id}` → 对端回 `{t:'ack',id}`；接收端按 `size` 校验后 `new Blob(chunks)`、生成 `URL.createObjectURL`、在 `transferAddReceived` 里先渲染单行文件列表，再用 `setTimeout(function(){ a.click(); }, 80)` **自动尝试保存**（`<a download>`；文件名必须用 `textContent`，不可拼 innerHTML），并保留可手动点的「保存文件」按钮（浏览器可能拦截无手势的自动下载/多文件下载）。单个文件上限 `TRANSFER_MAX_FILE` = 4GB；连接成功后会清掉 D1 轮询定时器（`pollTimer`）。
- **会话恢复与清理**：`sessionStorage['transferSession:' + code]` 存 `{token, role, expiresAt, viaNearby}`，刷新 `/transfer?c=<code>` 时用带 token 的 join 自动恢复（并带回 `viaNearby`）；离开房间（`transferLeaveRoom`）清掉该条；`handleHashChange` 在 hash 不再是 `#transfer` 时调用 `transferCleanup()`（关 ws/pc/dc、清轮询、revoke blob URL、resolve 等待中的 ack）。`showTransferView` 是公开页，`checkAuth` / `showApp` / `canDrop` 都识别 `#transfer`（避免未登录被踢回登录页、避免拖拽上传误触发）。二维码是 CDN 懒加载 qrcodejs 的可选增强，失败只是不显示二维码。
- **WebDAV 冲突**：`src/webdav.js` 的 `WEBDAV_INVALID_PATH_PREFIXES` 已加入 `transfer`，防止自定义 WebDAV 链接占用 `/transfer` 导致页面被截走。
- **附近设备自动发现（在场心跳 + 一键邀请）**：落地页渲染后 `transferStartPresence()` 每 2 秒 `POST /api/transfer/presence`（body `{id, label}`），返回同组在线设备 `peers[]` 与发给我的 `invite`；`transferRenderNearbyPeers()` 用 `createElement` + `textContent` 渲染设备名（不要拼 innerHTML），点「连接」→ `transferConnectNearby()` 先 `POST /api/transfer/room` 再 `POST /api/transfer/presence/invite {id, targetId, code}`，随后 `transferStartRoom(res.room, true)`（`viaNearby=true`）以 host 进房；被邀请方在心跳里发现 `invite` → `transferHandleNearbyInvite()`（按房间码去重，`transferInviteBusy` / 已有 `transferSession` 时忽略，避免双方同时点击互相邀请的死锁）→ `transferJoinRoom(code, "", false, true)` 自动以 guest 加入。设备标识 `transferPresenceId` 存 `sessionStorage`（同标签刷新复用，否则旧 ID 在 TTL 内会变成点了没反应的幽灵设备）；`transferStopPresence(notify)` 在进房 / 离开页面 / 关闭发现时带 `leave:true` 心跳主动注销并清掉相关邀请；`transferStartPresence()` 重新开始前只 `transferStopPresence(false)`，不要发 leave（避免删掉刚写入的新心跳）。「允许附近设备发现我」勾选状态存 `localStorage.transferDiscover`（默认开）。
- **在场 / 邀请表**（`D1_SCHEMA`）：`transfer_presence(id PK, group_key, label, last_seen)` + 索引 `(group_key, last_seen)`；`transfer_invites(code PK, group_key, target_id, from_id, from_label, created_at, expires_at)` + 索引 `(group_key, target_id)`。分组键 `transferNearbyKey(request)` = 客户端 IP：IPv4 完整地址（去掉 `::ffff:` 映射前缀），IPv6 展开 `::` 后取前 4 个 hextet（/64），缺失 / `unknown` 统一一组（本地 serve 无 CF-Connecting-IP 时两个标签页正好同组）。**这是同一公网出口的启发式分组，不是真正的局域网扫描**（浏览器无法枚举局域网设备），文档里不要写成「精确发现附近设备」；AP 隔离 / 对称 NAT 下仍要用传输码或二维码手动配对。
- **在场 API 规则**：`handleTransferPresence`：id 必须 `/^[a-f0-9]{16,64}$/`，label 去掉控制字符并截断 40 字；每次心跳顺手清 `last_seen < now - TRANSFER_PRESENCE_TTL_MS`（8 秒）与过期邀请；`leave:true` 删除该设备的在场行和 `target_id = 该设备` 的邀请并直接返回；**不要删 `from_id = 该设备` 的邀请**——发起方点「连接」投递邀请后立刻以 host 进房会触发 leave，若把刚发出的邀请删了，对方永远收不到邀请（线上踩过）。`handleTransferInvite`：邀请方与目标都必须在同组且 `last_seen` 未过期（否则 `NOT_ONLINE` 403 / `TARGET_GONE` 404），房间必须未过期且 `guest_joined = 0`（`ROOM_NOT_FOUND` 404 / `ROOM_FULL` 409），邀请 `TRANSFER_INVITE_TTL_MS` = 60 秒、以 `code` 为主键 UPSERT；心跳返回邀请前会再检查房间仍可用，不可用就删掉邀请。`handleTransferJoin` 成功占座后会 `DELETE FROM transfer_invites WHERE code = ?` 消费邀请。邀请接口是公开路由（排在登录闸前），只允许同组在线设备之间投递，响应不泄露 IP / 房间令牌。
- **UI 重构 / 共用顶部进度条 / 自动保存（BUILD 2027-01-01.4）**：按 apple-design skill 重排落地页与房间页（hero 图标+标题+说明；「附近设备」卡片内设备单行列表 + 发现开关；「或使用传输码」分组；房间页连接状态胶囊 `#transferStatus`、发送主按钮 `.transfer-pick`、单行收到文件列表 `.transfer-file-row`、脚注；移动端 40–46px 触达高度）。**状态文案只写在 `#transferStatus` 一处**——不要再给配对面板写「已连接」提示（旧 `#transferCodeHint` 曾与 `#transferStatus` 重复显示「已连接，可以开始互传文件」）。`transferRenderRoom` 里 `var showPair = s.role === "host" && !s.viaNearby;` 才渲染 `#transferPair`（传输码 / 链接 / 二维码），附近一键配对（两端 `viaNearby=true`）和被邀请方都不显示传输码；手动房间连接成功后 `transferSetConnectedUI(true)` 把 `#transferPair` 加 `hidden` 收起。**顶部进度条共用**：进度条函数区新增 `beginTransferBar()` / `setTransferPercent(pct)` / `endTransferBar()`（`barMode='transfer'`、`#storageBar.transferring`、`#storageText` 逐位滚动百分比）；发送在 `transferSendFiles` 开头 `beginTransferBar()`、`finally` 里 `endTransferBar()`；接收在 `meta` 时 `transferBeginReceiveBar(s)`、`file-end`/出错后 `transferEndReceiveBarSoon(s)`（1.6s 延迟，连续多文件不来回滚字）；结束时登录用户 `loadStorage(true)` 恢复「存储」用量，访客把文案恢复成中性「—」、填充归 0；卡片里不再有 `.transfer-progress` 第二条进度轨，`transferSetProgress` 只更新顶部条与 `#transferActivity` 里的 `#transferProgressText`。`showTransferView` 强制显示 `.storage-bar`（访客也能看到传输进度），`currentUser` 时先 `loadStorage()` 填好存储条。
- **本地测试**：`node test/serve.mjs` 的桥接不支持 WebSocket 升级，所以本地固定走 D1 信令（双标签页即可实测完整流程，已验证 1MB 文件按 16KB 分片双向互传 + 中文文件名）。`test/test.mjs` 的「设备互传」段覆盖创建/加入/占座/令牌恢复、信令权限与格式、增量 poll、过期清理、IP 限速、DO 绑定检测、WS 转发与 `TransferRoom` 类的中继行为；`test/extract.mjs` 有客户端 / 服务端静态断言。
