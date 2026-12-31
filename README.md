# Fireank Drive

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Storage: R2](https://img.shields.io/badge/Storage-R2-F38020?logo=cloudflare&logoColor=white)](https://www.cloudflare.com/developer-platform/r2/)
[![test](https://github.com/Fireank-ST/fireank-drive/actions/workflows/test.yml/badge.svg)](https://github.com/Fireank-ST/fireank-drive/actions/workflows/test.yml)

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Fireank-ST/fireank-drive)

> 一个 **多模块、无需构建**的自建网盘：Cloudflare Workers + R2 + D1。零运行时依赖；支持 Wrangler 部署或在 Dashboard 上传文件。

应用由 `src/` 下一组 ES modules 组成——后端路由、鉴权、D1 元数据、R2 / S3 存储、WebDAV，以及服务端拼出来的前端单页。Wrangler 部署时由内置 esbuild 打包，不需要额外构建步骤；也可以在 Dashboard 的 Worker 编辑器里上传 `src/` 下所有 `.js` 文件。多用户、文件夹、分享链接（带提取码）、文件请求、大文件分片上传、文档预览、通行密钥登录，以及浏览器到浏览器的设备互传（WebRTC P2P，信令支持可选的 Durable Object / D1 轮询），都在这套模块里。

```
┌────────────────────────────────────────────────────────────┐
│  src/   17 个 ES modules（入口 src/index.js）               │
│  ├─ 后端  路由 / 鉴权 / D1 / R2 与 S3 / WebDAV / handlers   │
│  └─ 前端  pages.js  buildHtml → CSS / DOM / 客户端 JS       │
└────────────────────────────────────────────────────────────┘
              ↓ wrangler deploy / 上传 src/ 下所有 .js
                Cloudflare Workers + R2 + D1
```

**它是什么**：放在 Cloudflare 上的私人文件站，数据存你自己的 R2 桶里。

**它不是什么**：不是 Dropbox 的替代品。没有客户端同步、没有协作编辑、没有版本历史、没有回收站。

---

## 目录

- [功能](#功能)
- [截图](#截图)
- [快速开始](#快速开始)
- [部署](#部署)
- [部署](#部署)
- [环境变量](#环境变量)
- [API](#api)
- [本地开发与测试](#本地开发与测试)
- [安全设计](#安全设计)
- [已知限制](#已知限制)
- [项目结构与维护](#项目结构与维护)
- [许可证](#许可证)

---

## 功能

**文件管理**
- 上传 / 下载 / 重命名 / 移动 / 删除，目录层级不限
- 大文件自动分片：单文件 ≥95MB 走 R2 原生 multipart（每片 50MB、串行上传），绕开 Workers 单请求体 ~100MB 的限制
  - **断点续传**：分片进度记在浏览器本地，传一半断了（断网 / 关页面 / 浏览器崩），重新选择同一个文件会问服务端「已收下哪几片」，从缺口继续
  - 单个分片失败自动重试 3 次（300ms → 900ms → 2.7s），弱网下不会因为一次抖动整单重来
- 拖拽上传（桌面端）、批量上传、存储用量条、按文件名搜索（多关键词 AND，结果按权限过滤）
- **多文件上传自动拆批**：除单文件 ≥95MB 走分片外，一次选择/拖入的多个小文件还会按**累计 80MB 一批**串行上传（每批一个请求，避开 Workers 约 100MB 的请求体上限——以前 20 个 20MB 的文件会在一个请求里整体失败）；80–95MB 的单文件也直接走分片；进度条按总字节跨批累计，结束后统一刷新一次列表与用量
- **文件夹上传**：点「上传文件夹」选择目录后进入选择页，按目录树勾选文件/文件夹；「全选」会把根文件夹和所有子文件夹一起选上。上传会保留相对路径；Chrome / Edge 走目录选择器，连空文件夹也能一并创建（普通账号只能上传带文件的目录，空文件夹需要管理员权限）。
- **首页多选 + 批量 ZIP 下载**：文件行前有复选框，工具栏「全选」切换当前列表，「打包下载」把勾选的文件在浏览器端用 JSZip（懒加载）打成一个 `.zip` 存盘；打包时进度条标签从「存储」滚成「合并」。
- 下载支持 HTTP Range（视频/音频拖动、断点续传）

**分享**
- 分享链接：1 小时 / 1 天 / 7 天 / 30 天 / 永久
- **自定义链接**：分享和文件请求都可以自己起名（`/s/my-report`、`/r/collect-2026`），3–64 位字母/数字/下划线/短横线，重名会返回 409
- 提取码：勾选即由**服务端**生成 4 位随机数字；只存 PBKDF2 哈希，`/info` 和 `/file` 两个出口都在服务端校验，直接拿 URL 绕不过去
- **「我的分享」管理**：登录后顶栏「我的分享」打开列表（普通用户看自己的，管理员看全部）：文件名、有效 / 已过期 / 需提取码标记、**浏览次数与下载次数**、创建时间、复制链接、删除（删除后链接立即 404）。浏览计数只在通过提取码校验、成功返回分享信息时 +1；下载计数只在文件成功返回（含 Range 206）时 +1，被提取码拦截 / 文件不存在的请求不计数；新库在 `shares` 表 `views` / `downloads` 列，老库自动补列；`GET /api/shares` 返回这些统计字段
- 文件请求（`/r/<id>`）：免登录上传入口，任何人可往指定目录提交文件，单链接累计上限 750MB（只增不减的计数器，删文件不返还额度）

**设备互传（P2P）**
- 主页工具栏「互传」进入 `/transfer`（公开页，无需登录）：一台设备点「创建传输房间」得到 6 位传输码 + 链接 + 二维码，另一台设备输入传输码或打开链接后，两边浏览器建立 **WebRTC DataChannel 直连**，可以**双向互传文件**；文件字节不经过 Worker，服务器只转发建立连接所需的 SDP / ICE 握手信令（信令是 DTLS 之外唯一的服务器可见数据）
- 同一 Wi-Fi / 局域网内通常直接连通；跨网络时通过公共 STUN（Cloudflare / Google）打洞。**没有 TURN 中继**，双方网络受限（对称 NAT）时可能连不上
- **信令双实现，Durable Object 可选**：`wrangler.jsonc` 绑定了 `TRANSFER_ROOM`（class `TransferRoom`）→ WebSocket 由房间 DO 实时转发；**没绑定（或 WS 建立失败）时自动退回 D1 轮询**（`transfer_rooms` / `transfer_signals` 表），功能不变，只是信令延迟略高
- 文件按 16KB 分片经 DataChannel 发送（带缓冲背压），接收端在浏览器内存里拼成 Blob 后**自动尝试保存**（触发 `<a download>`；浏览器拦截自动下载时仍可点右侧「保存文件」）；房间 10 分钟有效、只允许 host + guest 两台设备，传输码加入失败按 IP 限速；刷新页面可凭会话令牌自动恢复房间
- **传输进度共用顶部进度条**：传输开始时顶部存储条的标签从「存储」滚动为「传输」并显示百分比，传完滚回「存储」（登录用户恢复存储用量，访客回到中性「—」）；互联传页卡片里不再放第二条进度轨
- 落地页与房间页按 Apple HIG 原则重构（hero 标题、分组卡片、连接状态胶囊、单行文件列表、44px 触达高度与移动端适配）；附近一键配对的两端都不显示传输码 / 链接 / 二维码，只有手动创建房间的发起方在连接前显示配对面板（连接成功后自动收起）；同一句状态文案只显示一次
- **附近设备自动发现**：打开 `/transfer` 的页面每 2 秒向服务端上报在场心跳（D1 `transfer_presence` 表）；**同一公网出口**（通常是同一 Wi-Fi；IPv6 按 /64 前缀）下同样打开了互传页面的设备会自动出现在「附近设备」列表里，点「连接」→ 发起方自动建房间并投递一次性邀请（D1 `transfer_invites` 表，60 秒有效）→ 对方下一次心跳自动加入房间，**无需输入传输码**。浏览器本身没有扫描局域网 / mDNS 发现的 API，这是用服务端在场名单做的等价体验：跨网络、AP 隔离或对称 NAT 下仍用传输码 / 二维码手动配对。落地页可勾选关闭「允许附近设备发现我（同一网络）」，进入房间 / 离开页面 / 关闭发现时会立刻注销在场

**预览**
- 图片：点击放大灯箱 —— 滚轮缩放、双击 2×、同目录图片左右切换、旋转 90°、Esc 关闭
- 视频 / 音频：浏览器原生（服务端支持 Range，可拖进度）
- PDF：pdf.js 按页渲染 —— 上一页/下一页、页码直跳、缩放 50%–300%，**不限制页数**
- 文本 / 代码：≤1 MB，UTF-8 严格解码失败时自动回退 gb18030；≤200 KB 用 highlight.js 做语法高亮（按需加载，失败也不影响纯文本显示）
- **TXT 阅读器**：详情页点「阅读模式」进入全屏阅读 —— 字号 A−/A+（14–28px）、深色 / 护眼 / 浅色三种主题、自动识别「第 N 章 / Chapter N」等章节标题并可跳转、底部进度条、按文件记住阅读位置；Esc 或「关闭」退出（≤1 MB，与文本预览同一套解码规则）
- Markdown、docx：打开时才按需从 CDN 加载解析库，不影响首屏
- HTML：源码模式（转义展示、不执行）/ 运行模式（`sandbox="allow-scripts"` 的 iframe，**刻意不给 `allow-same-origin`**），默认进源码模式
- **详情页「存储源」标识**：在「类型 / 大小 / 时间」右侧显示文件所在的存储服务类别（Cloudflare R2 / Amazon S3 / Backblaze B2 / MinIO / S3 兼容存储，源已被删除时回退「云存储」）。**只显示服务类别**，不显示自定义源名、bucket、endpoint、region 或凭据；登录详情、公开文件页和分享链接都适用。

**登录与权限**
- 账号密码：PBKDF2-SHA256 / 10 万次迭代 / 每用户独立 16 字节随机盐
- 通行密钥（Passkey / WebAuthn）：支持免用户名登录；支持 **ES256 / ES384 / ES512 / EdDSA（Ed25519）/ RS256 / RS384 / RS512 / PS256 / PS384 / PS512**（注册时下发全部 `pubKeyCredParams`，由认证器选它支持且最偏好的算法；凭据列表显示实际算法名；老的 ES256 凭据不受影响）
- Turnstile 人机验证：不配置则自动跳过
- 失败限速：连续输错 10 次锁 24 小时，按「用户名」与「IP」两个维度各记一份
- 多用户：admin + 普通用户。管理员看全部文件；普通用户只看自己的 + 已公开的

**界面**
- 深色主题，图标全是内联 SVG（无 emoji 混排、无图标字体）
- 吸顶头部：面包屑 + 操作栏 + 用量条常驻
- **下载进度条**：点下载后顶栏用量条变成「下载 xx%」（数字滚动 + 填充动画，与上传同一套），完成后回到存储用量
  - 百分比数字按位滚动：先滚个位，滚完再滚十位、百位（延迟从右往左叠加）；进度条标签「存储」滚成「上传 / 下载 / 合并」等文字时走两行垂直滚动，并带上下边缘渐隐与轻微高斯模糊
  - **File System Access API**（Chrome / Edge）：弹「另存为」→ 边下边写盘，不占内存，**多大的文件都有进度**
  - 不支持 FSA 的浏览器：`fetch` 流式读取，按 `data-size` 算百分比，读完用 Blob 存盘；超过 256 MB 的交给浏览器原生下载
  - 用户取消「另存为」静默退出；Ctrl/⌘/Shift 点击、非左键不拦截，保持浏览器原生行为
- 桌面右键菜单 / 移动端 ⋯ 菜单，窄屏下弹窗与菜单自动适配

**设置面板**
- **WebDAV**：Windows 资源管理器 / macOS Finder / rclone 可以直接挂载成网络驱动器（见 [WebDAV](#webdav挂载成网络驱动器)）
- 右上角「设置」打开分栏面板：**用户 / 文件 / 存储 / WebDAV / 外观 / 安全 / 通行密钥** 七类（关闭按钮在标题栏右上角，`Esc` 也能关）
  - **WebDAV**：手动启用开关、选择「连接 WebDAV 时进入的存储源」（单选）、每个存储源各自自定义链接路径（带完整 URL 显示与「复制链接」）、自定义连接时的用户名和密码（密码存 PBKDF2 哈希，不回显）
- 用户：增删普通用户；文件：全站文件列表 + 公开/私有切换
- **存储源（多源）**：文件字节可以放在 **多个存储源**上——内置的 R2，加上任意多个 **S3 兼容存储**（AWS S3 / R2 的 S3 端点 / MinIO / B2…）
  - 「设置 → 存储」里是一张源列表：名字、类型、文件数 / 占用、编辑 / 删除；右侧有半透明的存储提供商 logo（内置 R2 及 R2 S3 端点为 Cloudflare，按 S3 endpoint 域名区分 AWS / Backblaze / MinIO / 通用 S3），S3 卡片不再展示 endpoint
  - **上传跟随主页当前显示的源**：进度条旁边的选择器切到哪个源，之后的新上传（普通 / 分片 / 新建文件夹 / 文件请求）就写到哪个源。**原来的「写入」多选复选框已取消**，不再在一次上传里同时写多个源
  - **跨源投递**：由服务器直接把一个存储源上的文件复制到另一个源（默认保留来源，也可取消勾选改成「移动」），不经过你的电脑。入口在文件右键菜单 / 移动端 ⋯ 菜单 / 详情页「跨源投递」（仅管理员）；目标源已有同名文件时不会覆盖（409），移动会同时把该文件的分享链接改指向新源
  - 已有文件按各自记录的源读取；**增删源、切换显示源都不会让旧文件失联**
  - **部署前已放进 R2 桶的对象会自动认领**：首次启动时扫描内置 R2 桶，把这些没有 D1 记录的文件登记为 admin 的私有文件（跳过 `_users/` 等内部文件），并计入本地用量统计；管理员可在「设置 → 文件」把它们设为公开，普通用户才可见。超过 1000 个对象会自动分批继续（游标存在 D1）
  - R2 是内置源（id 固定 `r2`）：不可编辑、不可删除
  - 进度条右边的选择器切的是**当前显示哪个源**（文件列表、搜索、详情、下载、上传都跟着它走）
- **「保存配置」和「切换当前源」是两件事**：保存一个 S3 源只落库（提示「已保存存储源…，要上传到这里，请在主页右上角切换到它」），
  要使用它请在主页右上角的选择器里切过去
  - S3 的 Secret 用 AES-GCM 加密后存进 D1，页面只回显打码后的 Access Key
  - 带「测试连接」，保存前就能验证 Endpoint / 桶名 / 密钥是否可用
  - 删除源**不会删除**该源上已有的文件（桶里的字节和 D1 记录都留着），只是界面不再列出；重新添加会得到新 id，无法自动认回旧记录
- **外观**：**显示模式（默认模式 / 毛玻璃模式）**、**玻璃厚度**、**通知样式（默认模式 / 岛型模式）**、主题色（6 个预设 + 任意 #RRGGBB）、站点标题、登录页副标题、**站点图标**（顶栏 + 浏览器标签 favicon，格式不限、上限 1 MB，可一键恢复默认）；主题色同时作用于登录页。显示模式 / 玻璃厚度 / 通知样式**点一下即时生效并自动保存**；主题色、标题、站点图标仍点「保存」后生效。
  - **显示模式**是外观里的分段控件：默认模式 = 原来的深色界面；毛玻璃模式给整套界面换上可透视的磨砂材质——顶栏、设置面板、弹窗、菜单、toast、文件列表行、卡片、输入框、按钮、登录卡、详情卡、PDF 工具条、灯箱、暗色 TXT 阅读器都会透出随主题色变化的深色光晕并做背景虚化。**文件表头下沿还有一层 30px 的纯虚化渐隐带**（scroll edge effect）：只有 blur、没有底色，纵向渐隐且左右两端各自淡出，不会露出自己的边角；文件行滚到表头下时先被模糊再渐隐。样式全部挂在 `html[data-display-mode="glass"]` 下，默认模式零改动；`html` 是 `#080b15` 实色底，多层背景光晕放在 `body::before` 的 fixed 伪元素里（只合成一次，滚动时不重绘，页面滚到底也不会露底）。手机端把虚化半径降到约 0.65×、隐藏表头下沿模糊带并关闭文件行入场动画，减少滚动时的 GPU 合成压力。登录成功后的「…登录成功」过渡层在毛玻璃模式下不再用实色卡片，而是直接复用同一张玻璃登录卡（隐藏表单区；揭示动画在 glass 下也不铺实色底）。系统 `prefers-reduced-transparency` 会去掉虚化并把主要表面换成实色底，`prefers-contrast` 压平背景提亮文字，`@supports not (backdrop-filter)` 也回退实色表面。设置存 D1 `appearance.displayMode`（`default` | `glass`，缺省 `default`），`POST /api/admin/appearance` 不带这个字段时保留当前值。
  - **通知样式**：外观里的分段控件，默认模式 = 原来的右上角通知卡片；岛型模式 = 屏幕最上方居中的**毛玻璃深色胶囊岛**：外圈 1px 透明白色细框 + 内侧顶部高光 + 轻柔投影，主体用 22px 背景虚化并提饱和，能透出下方界面的颜色与内容（无渐变亮面；深色填充约 70%，白字对比度仍足够）。左侧是 28×28 的透明底图标（上传 / 下载 / 删除 / 链接 / 文件夹 / 完成 / 提示 / 错误），**没有色块填充，直接以岛体为背景**，图标颜色按类型取主题橙 / 错误红 / 提示浅灰，右侧是通知内容。出现时先以约 66×32 的小胶囊落在顶部，再横向展开成完整胶囊、图标与文案渐显；3 秒后退场：内容先快速淡出，空下来的玻璃壳保持宽度、以顶边中点为锚轻轻收束并淡出（280ms，不回缩宽度、不做模糊动画、不反弹）。连续通知只保留一颗岛，原地换图标和文字、不堆叠；超长文案最多两行，悬停可看全文；使用安全区边距，兼容手机窄屏与毛玻璃显示模式；降低透明度 / 不支持 backdrop-filter 时回退实色，提高对比度会加强填充与边框，减少动效下压到即时。点「预览通知」可用当前样式显示一条「已上传」示例。
  - **事件通知统一进通知系统**：登录 / 设置保存 / 存储源测试连接 / 外观与站点图标 / WebDAV / 用户管理 / 分享提取码 / 移动与重命名校验等事件提示全部走 `showToast`——默认模式显示右上角通知卡片，岛型模式下同一套事件直接进岛；各面板内不再保留会留在页面上的 `form-msg` 文字。
  - **玻璃厚度**：只在毛玻璃模式显示的滑块，0–100%（默认 50，左「更通透」右「更厚实」），同时调三件事：底色不透明度倍率 `--glass-d`（0.35–1.65×，50 时为 1）、虚化半径倍率 `--glass-blur-k`（0.55–1.45×，乘到所有玻璃层的 blur 上）、以及 50 以上时压暗环境光晕的 `--glass-glow-k`（1→0.6）。50 保持默认观感，0 最通透，100 最厚实；描边、文字不缩放。拖动时即时预览，松手自动保存；点选显示模式同样立即生效并保存（`POST /api/admin/appearance/prefs`，只写 `displayMode` / `glassThickness`，不动主题色 / 标题；未保存的主题色预览也不会被覆盖）。次要文字提到 `#cbd4e0` 一档守住对比度；存 `appearance.glassThickness`。
- 安全：会话签名来源、密码哈希状态、Turnstile 状态，以及一键生成管理员密码哈希
- 通行密钥：注册 / 删除本机凭据（原来在顶栏单独开弹窗，现在并进设置里）
- 关闭后下次打开会回到上次停留的分栏

---

## 截图

![文件列表](screenshots/files.png)

| 图片预览 | 分享（提取码 + 有效期） |
|---|---|
| ![图片预览](screenshots/preview.png) | ![分享](screenshots/share.png) |

| 设置 · 外观（主题色 / 标题） | 手机端 |
|---|---|
| ![外观](screenshots/appearance.png) | <img src="screenshots/mobile.png" width="300" alt="手机端"> |

> 截图来自本地实例（`node test/serve.mjs`）灌的演示数据，不是渲染图。

---

## 快速开始

三步：

1. 在 Cloudflare 建一个 R2 桶和一个 D1 数据库
2. 用 Wrangler 部署（首次 `npm ci`，配置好 `wrangler.jsonc` 后 `npm run deploy`），或在 Dashboard 的 Worker 编辑器里上传 `src/` 下所有 `.js` 文件（保留目录结构，入口 `src/index.js`）
3. 绑定桶（变量名 `MY_BUCKET`）和 D1（变量名 `DB`），加环境变量 `ADMIN_PASSWORD`

完成后访问 Worker 的 `*.workers.dev` 域名，用 `admin` + 你设的密码登录。

---

## 部署

三种方式，选一种为准。**别混着用**：Dashboard 里改的代码会被下一次 `wrangler deploy` 覆盖，反之亦然。

### 方式 0：一键部署按钮

点上面那个 **Deploy to Cloudflare Workers** 按钮，会把本仓库接到你的 Cloudflare 账户，按仓库里的 `wrangler.jsonc` 构建并部署，之后每次 push 自动重新部署。

**它能做的**：建 Worker、跑构建、连自定义域名、后续自动部署。
**它做不到的**：**R2 桶和 D1 数据库不会被自动创建**，而 `wrangler.jsonc` 里写的是示例资源名与占位 ID——直接点会在首次构建时报「找不到资源」。

所以按钮的正确用法是**先备好资源、再改配置、最后点**：

1. **先在你自己的账户里建好两样东西**：

```bash
npx wrangler r2 bucket create my-drive-bucket
npx wrangler d1 create my-drive-db          # 输出里记下 database_id
```

2. **Fork 本仓库**，把 `wrangler.jsonc` 里这几处换成你自己的：

| 字段 | 改成 |
|---|---|
| `name` | 你的 Worker 名，如 `my-drive` |
| `r2_buckets[0].bucket_name` | 你的桶名，如 `my-drive-bucket` |
| `d1_databases[0].database_name` / `database_id` | 你的库名与上一步拿到的 ID |

3. 用**你 fork 的地址**拼按钮链接：`https://deploy.workers.cloudflare.com/?url=https://github.com/<你>/<仓库>`，点它。

   接着是 Cloudflare 的「Create application」页面，会按你仓库里的配置**自动预填**：

   | 表单字段 | 来自哪里 |
   |---|---|
   | R2 存储桶名 | `wrangler.jsonc` 的 `bucket_name` |
   | 部署命令 `npm run deploy` | `package.json` 的 `deploy` 脚本 |
   | **`ADMIN_PASSWORD`** | `.dev.vars.example` 里的变量模板（本仓库留空） |

4. **就在这个页面把 `ADMIN_PASSWORD` 填成你自己的密码**（≥12 位，务必记牢）。Cloudflare 会把它写成 Worker 的加密 Secret——**部署完不需要再 `wrangler secret put`**。

   > 密码框有可能被预填成旧值（浏览器密码管理器，或仓库旧快照里的示例值）。**看到有内容就全选删掉重填**，别直接点部署。

   > 这个密码同时承担三件事：`admin` 登录、会话签名（没单独设 `TOKEN_SECRET` 时由它派生）、存储设置里 S3 Secret 的 AES-GCM 密钥。所以**改密码 = 已登录会话全部失效 + 已保存的 S3 凭证要重填**。以后真要改：`npx wrangler secret put ADMIN_PASSWORD --name <你的 Worker 名>`。

> 从零开始的话，**方式 A 其实更省事**——它把建库、改配置、部署串成一条命令流，按钮的优势主要在「已经配好资源、只想要 push 即部署」。

### 方式 A：Wrangler（推荐，适合持续改动）

改完代码后走这条命令，线上几秒后就生效，不用手工上传：

```bash
npm ci                                   # 首次：只装 wrangler（devDependency）
npx wrangler login                       # 首次：浏览器授权
npx wrangler d1 create fireank-drive     # 首次：建 D1，记下输出的 database_id
# 把 wrangler.jsonc 里的 bucket_name 和 database_id 换成自己的
npx wrangler secret put ADMIN_PASSWORD   # 密钥走 secret，不写进配置文件
npm run deploy                           # = npx wrangler deploy
```

- `wrangler.jsonc` 的 `main` 指向 `src/index.js`，Wrangler 内置的 esbuild 会按 ES module 的相对 import 自动打包，无需构建脚本；`src/` 是唯一源码
- 本地调试：`npm run dev:cf`（读 `.dev.vars`，模板见 `.dev.vars.example`）
- 只验证打包、不真部署：`npm run deploy:dry`
- R2 桶与 D1 的绑定都在 `wrangler.jsonc` 里，不用去后台点

#### 可选：用 Durable Object 运设备互传信令

设备互传的 WebRTC 握手**默认走 D1 轮询**，不需要任何额外绑定。想让信令走延迟更低的 WebSocket 中继，给 `wrangler.jsonc` 加上：

```jsonc
"durable_objects": { "bindings": [{ "name": "TRANSFER_ROOM", "class_name": "TransferRoom" }] },
"migrations": [{ "tag": "v1", "new_sqlite_classes": ["TransferRoom"] }]
```

重新部署即可（`TransferRoom` 已从入口 `src/index.js` 导出）。如果配置里已经有其它 `migrations`，把 `tag` 换成新的唯一名字再追加这一条；**删掉这段绑定就会自动退回 D1 轮询**，无需改代码或迁移数据（房间与信令本来就存在 D1 的 `transfer_rooms` / `transfer_signals` 表中）。

### 方式 B：Dashboard 上传文件

不想碰命令行就在 Dashboard 的 Worker 代码编辑器里上传文件：把 `src/` 下所有 `.js` 上传（或拖整个 `src` 目录），保留目录结构和相对 import 路径，入口是 `src/index.js`。**单文件粘贴部署已经不可行**（源码是多个 ES modules）。代价是每次改代码都要重新上传改过的文件，而且**必须自己加两个绑定**：

| 类型 | 变量名 | 说明 |
|---|---|---|
| R2 存储桶 | `MY_BUCKET` | 文件字节 |
| D1 数据库 | `DB` | 元数据（用户/分享/文件索引）——**不绑就登录不了** |

> 从旧版升级（元数据还在 R2 的 JSON 里）不用手动迁移：第一次请求会自动把旧 JSON 导入 D1，导入完写 `settings.legacy_imported` 标记，只跑一次。


### 1. 创建 R2 桶

Dashboard → **R2 对象存储** → **创建存储桶**。名字随意（例如 `my-drive`）。

> 免费额度：10GB 存储、每月 100 万次 A 类 + 1000 万次 B 类操作。

### 2. 创建 Worker

**Workers 和 Pages** → **创建** → **创建 Worker**，起个名字（例如 `my-drive`），保存。

### 3. 上传代码

进入 Worker 的代码编辑器，清空模板后用上传文件或拖拽方式上传 `src/` 下所有 `.js`（也可拖整个 `src` 目录，保留目录结构），入口为 `src/index.js`，然后部署。

> 页面源码里有一行 `<!-- build: 2026-12-13.21 -->`，浏览器控制台还有 `R2 Drive build: ...`。**这是确认「线上跑的是哪一版」的唯一手段**，更新后对上版本号才算部署成功（注意浏览器/Cloudflare 可能缓存，硬刷新或等 isolate 轮换）。

### 4. 绑定 R2 / D1 + 设置管理员密码

**设置** → **绑定**：

| 类型 | 变量名 | 值 |
|---|---|---|
| R2 存储桶 | `MY_BUCKET` | 你创建的桶 |
| D1 数据库 | `DB` | 你创建的数据库 |

**设置** → **变量和机密**：

| 变量名 | 值 | 必填 |
|---|---|---|
| `ADMIN_PASSWORD` | 一个足够长的密码 | ✅ |

保存后重新部署一次，访问域名，用 `admin` 登录。

### 5. （可选）让管理员密码走哈希

默认 `ADMIN_PASSWORD` 是明文比对。想升级：

**方式 A —— 面板内生成并直接启用（推荐）**：登录后右上角 **设置** → **安全** → 「**管理员密码哈希**」卡片 → 点「**生成并启用**」。服务器读出 `ADMIN_PASSWORD` 的当前值算出哈希，**写进 D1 并立即生效**，不需要再手工填环境变量、也不用重新部署。同一张卡片上有「回退为明文校验」，一键清掉。

> 面板只能改自己数据库里的那份哈希——**Worker 没法在运行时修改自己的环境变量**（`env` 是只读快照，改密文只能靠带 `Workers Scripts:Edit` 权限的 API token 去调 Cloudflare API，那等于把"能改登录凭据"的能力塞进 Worker，不做）。
> 环境变量 `ADMIN_PASSWORD_HASH` 一旦设置就**优先于**面板里的那份，此时卡片会自动隐藏。

**方式 B —— 命令行生成，填环境变量**：

```bash
node tools/hash-admin-password.mjs '你的管理员密码'
# 或避免密码进 shell 历史：
printf %s '你的管理员密码' | node tools/hash-admin-password.mjs
```

输出形如 `pbkdf2-sha256$100000$<盐>$<哈希>`，填进 `ADMIN_PASSWORD_HASH` 后重新部署。

> ⚠️ 设了哈希后**登录密码仍以 `ADMIN_PASSWORD` 的值为准**（哈希是它的派生）。要换密码：改 `ADMIN_PASSWORD` → 重新生成哈希。
> ⚠️ 现阶段别删 `ADMIN_PASSWORD`——它同时是会话签名密钥的来源（除非你另配了 `TOKEN_SECRET`）。

### 6. （可选）Turnstile 人机验证

Dashboard → **Turnstile** → 添加站点，拿到两个密钥：

| 变量名 | 值 |
|---|---|
| `TURNSTILE_SITE_KEY` | 站点密钥 |
| `TURNSTILE_SECRET` | 密钥 |

不配置则自动跳过，老部署不受影响。Turnstile 只在**账号密码登录**时校验，通行密钥登录不走它。

### 7. （可选）绑定自定义域名

Worker → **设置** → **域和路由** → 添加自定义域（域名需已托管在 Cloudflare）。

好处：`.workers.dev` 在中国内地不可达；且 WebAuthn 在移动端要求 HTTPS。

### 部署后验证清单

- [ ] 打开域名能看到登录页，`view-source` 里版本号与仓库一致
- [ ] `admin` + `ADMIN_PASSWORD` 能登录，登录后有 2 秒「登录成功」过渡
- [ ] 上传一个小文件 → 列表出现 → 下载内容正确
- [ ] 新建文件夹，把文件移进去
- [ ] 生成分享链接，用**无痕窗口**打开可访问；勾选提取码后再试一次
- [ ] 生成文件请求链接，无痕窗口能提交文件
- [ ] （可选）通行密钥注册 + 免用户名登录
- [ ] （可选）Turnstile 在输入用户名后出现

---

## 环境变量

| 变量名 | 必填 | 说明 |
|---|---|---|
| `ADMIN_PASSWORD` | ✅ | 管理员密码；**同时是会话签名密钥的来源**（除非另配 `TOKEN_SECRET`） |
| `MY_BUCKET` | ✅ | R2 桶绑定（是「绑定」，不是环境变量） |
| `DB` | ✅ | D1 数据库绑定，存用户/分享/文件索引/计数/设置（不绑则所有登录与文件接口报错） |
| `ADMIN_PASSWORD_HASH` | | 管理员密码的 PBKDF2 哈希。设了则**哈希优先**；格式非法时**一律拒绝登录**（fail closed，绝不静默退回明文） |
| `TOKEN_SECRET` | | 会话 / 挑战令牌的独立签名密钥；不设则从 `ADMIN_PASSWORD` 派生。换它 = 所有已签发会话立即失效 |
| `TURNSTILE_SITE_KEY` | | Turnstile 站点密钥；不配则整块从页面移除 |
| `TURNSTILE_SECRET` | | Turnstile 服务端密钥 |
| `CF_ACCOUNT_ID` | | Cloudflare 账户 ID。和下面两个一起配齐，用量条才显示**真实桶用量** |
| `CF_API_TOKEN` | | 只读 API Token，权限 **Account Analytics: Read** |
| `R2_BUCKET_NAME` | | `MY_BUCKET` 绑定的那个桶的名字（如 `my-drive`）；有区域限制的桶写成 `eu_my-drive` |
| `STORAGE_LIMIT_BYTES` | | 进度条的分母，默认 `10737418240`（10 GiB，R2 免费额度）。按你的套餐改 |

> S3 存储源的 Endpoint / 桶名 / 密钥**不用环境变量**，在网盘里的「设置 → 存储」填写即可（密钥加密后存在 D1 的 `settings.storage`）。

### 用量条的数据从哪来

R2 **没有**「查桶大小」的 REST 接口，Dashboard 的 Metrics 页走的是 GraphQL Analytics（`r2StorageAdaptiveGroups`）。所以本项目也走这条路：

```
浏览器 → /api/storage → [配了 CF_ACCOUNT_ID + CF_API_TOKEN + R2_BUCKET_NAME]
                          ├─ 有：GraphQL 查 bucket 的 payloadSize（缓存 5 分钟）
                          └─ 无 / 失败 / 暂无数据：回退本地累计计数（_storage_meta.json）
```

怎么开（三步）：

1. Dashboard → **Manage Account → Account API Tokens → Create Token → Custom token**
   - 权限：**Account → Account Analytics → Read**（只需要这一条）
   - Account Resources：只勾你这个账户
2. 复制 Token，连同 **Account ID**（账户概览右侧）和桶名，加进 Worker 的变量/机密
3. 重新部署 → 刷新页面 → 鼠标悬停用量数字

需要注意的两点：

- **统计是按小时聚合的，有延迟**（新桶可能要几小时才出第一条数据），不是逐字节实时值。刚传完大文件就看到数字没变是正常的——悬停会显示「截至」时间。
- 没配齐三个变量时用量条用**本地计数**，它是「只增不减的历史累计」，删除/移动后不会减少；悬停提示会说明当前是哪种来源。

**推荐的生产配置**：`ADMIN_PASSWORD` 设一个长随机值（纯作密钥材料），登录密码走 `ADMIN_PASSWORD_HASH`，再单独设一个长随机 `TOKEN_SECRET`。

> `TOKEN_SECRET` 或 `ADMIN_PASSWORD` **至少要有一个**。两者都空时拒绝签发任何会话，而不是退化成可预测的固定密钥。

---

## WebDAV（挂载成网络驱动器）

**默认关闭**：先到「设置 → WebDAV」勾上「启用 WebDAV 服务」，再按页面里显示的链接连接。同一个页面还可以：

- **自定义每条链接的路径**：每个存储源一条链接（默认主源 `/dav`，其它源 `/dav-<源 id>`）。路径以 `/` 开头，只允许字母数字 `. _ ~ -` 和 `/`，不能以 `/api` `/s` `/r` `/favicon` 开头，长度 ≤ 64，也不能相同或互相包含。完整地址 = 站点域名 + 路径
- **选择「连接 WebDAV 时进入的存储源」（单选）**：选中的源用标着「主链接」的那条；**其它源也各有自己的链接**，连到哪个链接就进入哪个源（每个链接是一个独立的路径空间）。每个源那一行都有「复制链接」
- **自定义连接时的用户名和密码**：填了用户名后 WebDAV 只接受这一组凭据（管理员权限），网盘账号密码不再能过 Basic；用户名留空 = 沿用网盘账号密码（admin / 普通用户）；密码留空保存 = 沿用已保存的密码

| 平台 | 怎么连 |
|---|---|
| **Windows 资源管理器** | 「映射网络驱动器」→ `https://你的域名/dav`（按你设置的路径）→ 填账号密码（需要系统 `WebClient` 服务在跑；默认单文件上限 3 GB） |
| **macOS Finder** | 前往 → 连接服务器 → `https://你的域名/dav` |
| **rclone** | `rclone config` → WebDAV → url 填 `https://你的域名/dav`，vendor 选 `other` |
| **RaiDrive / 手机端文件管理器** | 同上，WebDAV 类型 + URL + 账号密码 |

支持的方法：`PROPFIND` / `GET`（含 Range，可拖视频进度条）/ `HEAD` / `PUT` / `DELETE` / `MKCOL` / `MOVE` / `COPY` / `LOCK` / `UNLOCK` / `PROPPATCH`。

- **权限和网页端一致**：管理员看全部；普通用户只看自己上传的和已公开的文件，看不到别人的私有文件（连存在性都不暴露）
- 文件夹的删除 / 重命名仍**仅管理员**（和网页端同一个策略）
- 上传的文件**立刻**出现在网页里，反过来也一样——元数据只有一套（D1）
- 鉴权是 HTTP Basic，**必须走 HTTPS**（Cloudflare 域名本身就有 TLS；本地 `http` 仅用于调试）

> **多存储源**：WebDAV 已改为「每条链接对应一个存储源」——该链接上的
> PROPFIND / GET / PUT / DELETE / MKCOL / MOVE / COPY 只作用于它对应的那个源（每条链接只写自己的源；网页端上传则写主页当前显示的源），
> 其它源的文件不会出现在这条链接里。网页列表用的 `viewSrc` / 进度条选择器现在**不再影响 WebDAV**。
> `MOVE` / `COPY` 仍然只在同一个源内搬动。

> Windows 自带客户端对大文件不友好（3 GB 上限、超时短）。传大文件建议用 rclone，它支持断点与并发。

## API

全部接口在 `src/` 的模块里（路由分发在 `src/index.js`，处理函数按领域分在 `files.js` / `shares.js` / `requests.js` / `admin.js` / `webdav.js` 等），没有单独的 API 文档。登录态靠 `r2_session` cookie（HttpOnly、SameSite=Lax、7 天）。

### 公开（无需登录）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/auth/login` | 登录，body `{username, password, turnstileToken?}` |
| POST | `/api/auth/logout` | 登出 |
| GET | `/api/auth/check` | 当前会话，返回 `{username, role, security?}`（`security` 仅管理员） |
| POST | `/api/passkey/login/begin` | 通行密钥登录第一步，body `{username?}`（可省，免用户名） |
| POST | `/api/passkey/login/finish` | 通行密钥登录第二步 |
| GET | `/api/share/<id>/info` | 分享元信息（含 `storageProvider` / `storageLabel` 存储源类别，不含 `src` / bucket / endpoint）；设了提取码且未校验返回 401 `needPasscode` |
| POST | `/api/share` | 创建分享，body `{key, expireHours, autoPasscode?, passcode?, customId?}`；`customId` 自定义链接名（非法 400，重名 409 `ID_TAKEN`） |
| POST | `/api/share/<id>/unlock` | 提交提取码，成功后种 12 小时通行证 cookie |
| GET | `/api/share/<id>/file` | 下载分享文件（支持 Range）；**同样受提取码保护** |
| GET | `/api/request/<id>/info` | 文件请求信息 + `usedBytes` / `limitBytes` |
| POST | `/api/request/<id>/upload` | 向文件请求提交文件（multipart） |
| GET | `/api/public/info?key=` | 已公开文件的元信息（含存储源类别 `storageProvider` / `storageLabel`，不回 `src` / bucket / endpoint） |
| GET | `/api/public/file/<key>` | 下载已公开文件（支持 Range） |
| POST | `/api/transfer/room` | 设备互传：创建房间，返回 `{code, role:'host', token, expiresAt, signaling:'do'\|'d1'}`（公开，10 分钟有效） |
| POST | `/api/transfer/room/<code>/join` | 加入房间领取 guest 令牌；body 可带 `{token}` 恢复原会话；房间不存在 / 过期 404，已满 409，失败按 IP 限速 429 |
| POST | `/api/transfer/room/<code>/signal` | D1 信令：写入一条 WebRTC 握手消息，body `{message}`（仅 `offer` / `answer` / `ice`，≤16KB），请求头 `X-Transfer-Token` |
| GET | `/api/transfer/room/<code>/poll?since=<id>` | D1 信令：增量读取对方新写入的消息（请求头 `X-Transfer-Token`，只返回 `id > since` 且非自己发的） |
| GET | `/api/transfer/ws?code=&role=&token=` | 绑定 Durable Object 时的 WebSocket 信令入口（校验房间令牌后转给该房间的 `TransferRoom`；未绑定返回 404 `DO_NOT_BOUND`） |
| POST | `/api/transfer/presence` | 附近设备自动发现的心跳：body `{id, label}`，返回同一网络组（同一公网出口）的在位设备 `peers[]` 与发给我的邀请 `invite`；body `{id, leave:true}` 主动注销在场并清掉发给它的邀请（它发出的邀请保留，等对方领取） |
| POST | `/api/transfer/presence/invite` | 点击附近设备「连接」时投递邀请：body `{id, targetId, code}`；只允许同组在线设备，60 秒有效，受邀方加入房间后自动消费 |

### 需登录

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/files?prefix=&limit=&src=` | 列出目录（`folders` + `files`）。`src` 省略时用设置里的 `viewSrc` |
| GET | `/api/info?key=&src=` | 单文件元信息（按 `src` 找，默认 `viewSrc`；含 `storageProvider` / `storageLabel` 存储源类别） |
| GET | `/api/storage?src=&fresh=` | 存储用量：一次只返回一个源（`current` 是源 id，`currentType` 为 `r2`/`s3`，`sources` 列出全部源） |
| GET | `/api/search?q=&src=` | 按文件名搜索（权限过滤，最多 200 条 / 扫 5000 个对象；只搜 `src` 这一个源） |
| POST | `/api/upload` | 普通上传（multipart，可多文件；可带 `src` 指定存储源，缺省用 `viewSrc`）——只写这一个源 |
| POST | `/api/upload/multipart/init` | 分片上传：初始化，body `{fileName, prefix, contentType, src?}`——只为当前源（或显式 `src`）建一个会话，返回 `targets:[{src,uploadId}]` |
| GET | `/api/upload/multipart/status?uploadId=` | 分片上传：查询已传分片（断点续传用，返回 `{key, src, parts[]}`；会话不存在返回 404 `MPU_GONE`） |
| POST | `/api/upload/multipart/part?key=&uploadId=&partNumber=` | 分片上传：传分片（body 为原始二进制） |
| POST | `/api/upload/multipart/complete` | 分片上传：完成 |
| POST | `/api/upload/multipart/abort` | 分片上传：中止 |
| GET | `/api/file/<key>` | 下载（`?inline=1` 改为内联预览） |
| DELETE | `/api/file/<key>` | 删除文件或文件夹（文件夹仅管理员）；带 `?src=` 只删该源副本，不带则删所有源副本 |
| POST | `/api/move` | 重命名 / 移动，body `{oldKey, newKey, cont?}`；文件夹分批，返回 `done:false` 时带 `cont:true` 续调 |
| POST | `/api/share` | 创建分享，body `{key, expireHours, autoPasscode?, passcode?}` |
| GET | `/api/shares` | 我创建的分享（管理员看全部），每项含 `expiresAt` / `expireHours` / `hasPasscode` / `views` / `downloads`（不回传提取码哈希、盐或存储源） |
| DELETE | `/api/share/<id>` | 删除分享 |
| POST | `/api/request` | 创建文件请求，body `{title, targetPrefix, expireHours, customId?, src?}`；`customId` 自定义链接名（同分享的规则）；`src` 省略时记下当前显示的存储源，之后提交都写到这个源 |
| GET | `/api/requests` | 我创建的文件请求 |
| DELETE | `/api/request/<id>` | 删除文件请求 |
| POST | `/api/passkey/register/begin` \| `finish` | 注册通行密钥 |
| GET | `/api/passkeys` | 我的通行密钥列表 |
| DELETE | `/api/passkey/<id>` | 删除通行密钥 |

### 仅管理员

| 方法 | 路径 | 说明 |
|---|---|---|
| GET / POST / DELETE | `/api/admin/users` | 用户列表 / 添加 / 删除（body 含 `username`） |
| GET | `/api/admin/files` | 全部文件元数据（所有者 / 公开状态） |
| POST | `/api/admin/files/publish` | 公开 / 取消公开，body `{key, published}` |
| POST | `/api/admin/hash-password` | 一键生成 `ADMIN_PASSWORD` 的哈希并写进 D1（已设环境变量哈希时拒绝；body `{clear:true}` 可回退） |
| GET | `/api/admin/settings` | 设置面板数据（`storage.sources[]` 含每源文件数/占用/是否当前显示源 `isView` + 外观 + 安全状态，**不含任何密钥**） |
| POST | `/api/admin/settings/storage` | 存储源管理，action 式（见下）；**不带 `action` 时按老语义处理** |
| POST | `/api/admin/settings/storage/test` | 用请求里的配置（或已保存的那个源，可带 `id`）试连一次 S3 |
| POST | `/api/admin/appearance` | 保存外观，body `{accent, title, subtitle, displayMode?, glassThickness?, notificationStyle?}`（accent 必须 #RRGGBB，title 1–40 字，subtitle 0–80 字，displayMode 为 `default` 或 `glass`，glassThickness 为 0–100 的整数，notificationStyle 为 `default` 或 `island`；缺省都保留当前值）；**不会清掉已上传的站点图标** |
| POST | `/api/admin/appearance/prefs` | 即时保存显示偏好：body `{displayMode?, glassThickness?, notificationStyle?}`（至少一个；只改这些偏好，其它外观原样保留）——外观里点选显示模式 / 通知样式、松开玻璃厚度滑块时自动调用，不用点「保存」 |
| POST | `/api/admin/appearance/icon` | 上传站点图标（body 为图片原始字节，`Content-Type: image/*`，≤1 MB；非图片 415、超限 413） |
| DELETE | `/api/admin/appearance/icon` | 恢复默认图标（删掉 R2 里的 `_settings/site-icon`） |
| GET | `/favicon` | 公开：有自定义图标则返回其字节（带 ETag / 304），否则返回跟随主题色的默认 SVG | |
| POST | `/api/mkdir` | 新建文件夹，body `{name, prefix, src?}`（目录占位对象只写到当前源或显式 `src`，缺省 `viewSrc`） |
| POST | `/api/file/deliver` | **跨源投递**（仅管理员）：body `{key, from, to, move?}`；服务端直接把文件从 `from` 源复制到 `to` 源（`move:true` 则复制成功后删除来源），不经过用户设备；目标已有同名文件 409 `TARGET_EXISTS`；仅单文件（文件夹 400）；移动会自动更新指向该文件的分享源 `shares.src` |

`POST /api/admin/settings/storage` 的 action：

| action | body | 作用 |
|---|---|---|
| `save-source` | `{action, id?, name, endpoint, region, bucket, accessKeyId, secretAccessKey?, pathStyle}` | 新增（无 `id`）或编辑一个 S3 源。**不改当前显示 / 上传源**。`Secret` 留空 = 沿用已保存的 |
| `delete-source` | `{action, id}` | 删一个 S3 源（R2 拒绝）。返回 `orphanFiles` = 该源上还剩多少条文件记录 |
| `set-targets` | `{action, uploadTo:[id...]}` | **已取消**：固定返回 400 `WRITE_TARGETS_REMOVED`（上传自动跟随当前显示源） |
| `set-view` | `{action, id}` | 改当前显示源，同时也是之后的**上传源**（文件列表、搜索、详情、下载、新上传都跟着它；WebDAV 的源在「设置 → WebDAV」单独选） |

老调用 `{source:'s3', endpoint, ...}` 仍然兼容：存/更新那个 S3 源并把当前显示 / 上传源切过去；`{source:'r2'}` 则切回 R2。旧数据里的 `uploadTo` 字段在读取时直接忽略并丢弃，不再用于上传。

> WebDAV 的路径可在「设置 → WebDAV」自定义、需先启用；用 Basic 认证（用户名密码可自定义），方法和语义见上面的 [WebDAV](#webdav挂载成网络驱动器)。

> 路径里的 `<...>` 是参数；文件名 / key 含特殊字符时必须 `encodeURIComponent`。
> 路由是一条手写 if 链，`/api/` 之外的 GET 一律返回前端页面。

**curl 示例**

```bash
# 登录（成功后 cookie 落 jar.txt）
curl -c jar.txt -X POST https://your-drive.example.com/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"your-password"}'

# 上传
curl -b jar.txt -F 'file=@photo.jpg' https://your-drive.example.com/api/upload

# 列目录 / 下载
curl -b jar.txt 'https://your-drive.example.com/api/files?prefix='
curl -b jar.txt -o photo.jpg 'https://your-drive.example.com/api/file/photo.jpg'

# 创建带提取码的分享
curl -b jar.txt -X POST https://your-drive.example.com/api/share \
  -H 'Content-Type: application/json' \
  -d '{"key":"photo.jpg","expireHours":24,"autoPasscode":true}'
```

---

## 本地开发与测试

需要 **Node.js 22.13+**（`test/d1.mjs` 使用内置 `node:sqlite`，`wrangler` 本身也要求 Node 22+；CI 使用 Node 22）。

```bash
node test/run.mjs      # 一把跑完：语法检查 + e2e + 前端静态断言
node test/serve.mjs    # 本地桥接服务器 → http://127.0.0.1:8788
node tools/hash-admin-password.mjs '密码'
```

也可以用 npm 别名（等价）：`npm test` / `npm run dev` / `npm run hash-password`。

`test/serve.mjs` 直接 import `src/index.js`，用一个内存版 R2 跑真实的多模块应用，可以在浏览器里操作 UI，不需要连 Cloudflare：

- 账号 `admin`，密码 `pw`
- 数据在进程内存里，**重启即清空**
- **不支持 multipart**（>95MB 的分片上传本地过不了），也**没有热重载**（改代码要重启）
- 本地桥接不支持 WebSocket 升级，所以设备互传在本地固定走 **D1 轮询**（`npm run dev:cf` / 线上绑定 DO 后才走 WebSocket）；D1 信令本身已覆盖完整流程，浏览器开两个标签页即可测互传
- 附近设备发现在本地同样走 D1 在场表（没有 `CF-Connecting-IP` 时都归到同一个 `unknown` 组），两个标签页打开 `/transfer` 就能互相出现在「附近设备」里，点「连接」即可自动配对

**测试组成**

| 文件 | 作用 |
|---|---|
| `test/run.mjs` | 入口：对 `src/` 各模块做 `node --check` → e2e → 静态断言 → 客户端 JS 语法检查；任一步失败即非零退出 |
| `test/test.mjs` | e2e：内存 mock R2 + 直调 import 自 `src/index.js` 的 `worker.fetch`，覆盖鉴权/权限/Range/分片外的上传/分享/提取码/限速/额度/Passkey 真签名 |
| `test/extract.mjs` | 前端静态断言：从生成的 HTML 里切出客户端 JS，检查 XSS 禁令、sandbox 属性、关键 UI 结构等；后端源码断言读取 `src/` 下所有 `.js` 的拼接文本 |
| `test/serve.mjs` | 浏览器手测用的桥接服务器 |

`test/client.js` 是跑测试时生成的中间产物，已忽略，不要提交。

**CI**：每次 push / PR 都会在 GitHub Actions 上跑 `npm ci && node test/run.mjs && npm run deploy:dry`（见 `.github/workflows/test.yml`）。

---

## 参与贡献

- 改动前先读 [`AGENTS.md`](AGENTS.md)——结构、三层转义约定、`BUILD` 版本号规则、测试与部署流程都在里面
- 提 PR 前本地跑一遍 `npm test`（CI 跑的是同一条命令）
- 一次提交一个主题，提交信息中文即可；改行为记得按 AGENTS.md 的规则升 `BUILD`
- 安全问题请不要开公开 issue，直接邮件联系

---

## 安全设计

已实现的措施：

- **密码存储**：PBKDF2-SHA256 / 100000 次 / 16 字节随机盐，每用户独立盐
- **会话令牌**：HMAC-SHA256 签名，密钥来自 `TOKEN_SECRET` 或 `ADMIN_PASSWORD`；两者都空时**拒绝签发**
- **失败限速**：登录与提取码按「主体 + IP」双维度计数，10 次锁 24 小时
- **提取码**：只存哈希、独立盐、**服务端校验**，`/info` 与 `/file` 两个出口都挡
- **路径穿越**：上传/请求的文件名经 `sanitizeSegment` 收敛为单段落盘
- **XSS**：用户数据进 DOM 前过 `escapeHtml`（文本）/ `escapeAttr`（属性）；事件全部走 `data-*` + 事件委托，不用内联 `onclick`
- **HTML 运行模式**：`<iframe sandbox="allow-scripts">`，不给 `allow-same-origin` → 空源，拿不到 cookie / localStorage / 父页面 DOM
- **内部 key 隔离**：`_users/`、`_shares/`、`_requests/`、`_attempts/`、`_settings/`、`_files_meta.json`、`_storage_meta.json` 不出现在列表、搜索或任何公开端点
- **S3 凭证加密**：Access Key / Secret 存 D1 前用 AES-GCM 加密，密钥由 `TOKEN_SECRET`（或 `ADMIN_PASSWORD`）派生；`/api/admin/settings` 只回显打码后的 Access Key，从不回传 Secret

**安全模型与边界**

- 管理员是**虚拟账号**（不在用户表里），凭据在环境变量——空桶时没有管理员就没人能创建第一个用户，环境变量是引导用的 root of trust
- 会话 cookie 目前**没有 `Secure`**（为兼容本地 HTTP 调试）；生产请绑 HTTPS 域名
- 没有 CSRF token；依赖 `SameSite=Lax` + 同源
- 元数据是 R2 上的读-改-写，**无锁无事务**；高并发下可能丢更新（个人/小团队场景可接受）

> 想了解这个版本里**尚未修复**的问题（含一处已实测的存储型 XSS 的修复记录、若干功能缺陷与测试缺口），见 [`docs/audit-2026-11-14.md`](docs/audit-2026-11-14.md)。
> 发现安全问题时请私下联系，不要公开披露。

---

## 已知限制

- **无回收站**：删除即永久删除
- **无版本历史**：覆盖即丢失
- **无客户端同步**：只有网页 + API
- **并发写竞态**：R2 上的元数据读-改-写不是原子的
- **文档预览依赖 CDN**：首次预览需联网加载 pdf.js / marked / mammoth / jszip / highlight.js（文本高亮）；设备互传房间页的二维码也通过 CDN 懒加载 qrcodejs（加载失败只是不显示二维码，复制链接仍可用）
- **设备互传没有 TURN 中继**：只用公共 STUN + 局域网直连候选，双方都处于对称 NAT / 严格企业网络时可能连不上（同一 Wi-Fi 下一般没问题）；接收端先在浏览器内存里拼好 Blob 再保存，超大文件受接收设备内存限制
- **「附近设备」按公网出口分组，不是真正的局域网扫描**：浏览器不能枚举局域网设备；同一 Wi-Fi 一般共享同一公网 IP 所以能互相看到，但 IPv6 /64、公司 / 校园网多设备共享出口、运营商 CGNAT 等情况下既可能看不到、也可能把同一出口下的其他人显示为「附近」——它只是便捷配对入口，真正的访问控制仍靠房间令牌；AP 隔离 / 对称 NAT 下即使看到了也可能直连不上
- **中国内地访问**：`.workers.dev` 域名不通，需绑自定义域名
- **单次请求体 ~100MB**：主页上传已按累计 80MB 自动拆批（单文件 80MB 以上走分片），不再受此限制；文件请求页（`/r/<id>`）的上传**仍不分片也不拆批**，一次提交的所有文件之和不能超，实际可用上限受此约束（额度标称 750MB）
- **跨源投递只支持单个文件**：文件夹需要逐个文件投递；复制默认保留来源，移动也是先复制成功再删来源，不会出现「来源已删、目标失败」；目标已有同名文件直接 409 不覆盖
- **WebDAV 每条链接一个源**：该链接只操作它对应的源（在「设置 → WebDAV」里选主源、改链接、自定义账号），详见上面 WebDAV 一节
- **用量条不做强制配额**：配了 CF 凭据就是真实桶用量（Analytics，有小时级延迟），没配则是本地累计计数；两种情况都只是显示，超了不会阻止上传
- **桶用量查询要走 GraphQL**：需要额外配 `CF_ACCOUNT_ID` / `CF_API_TOKEN` / `R2_BUCKET_NAME`，且数据最多保留 31 天、按小时聚合
- **S3 只搬文件字节**：用户、分享、文件索引这些控制面永远在 D1；换掉 `TOKEN_SECRET` 会导致已存的 S3 密钥解不开，需要去面板重新填一次 Secret
- **元数据在 D1**：R2 桶里只剩文件字节（和旧版遗留的 JSON，不再被读写）。删库 = 丢用户与分享，但不丢文件
- **S3 批量删除是逐条发的**：Workers 没有 MD5，S3 的 `DeleteObjects` 又要求 `Content-MD5`，所以删大目录会发 N 个子请求（每批 20 并发）

**路线图**：回收站、文本在线编辑、文件夹分享、IP 白名单。

---

## 项目结构与维护

```
.
├── src/                          # 唯一应用源码：17 个 ES modules（入口 index.js）
├── wrangler.jsonc                # Wrangler 部署配置：main=src/index.js + R2 + D1 绑定
├── tools/
│   └── hash-admin-password.mjs   # 管理员密码哈希生成器（与 src/auth.js 的 PBKDF2 参数手工保持一致）
├── test/
│   ├── run.mjs                   # 测试入口
│   ├── d1.mjs                    # D1 的本地等价实现（node:sqlite），测试与本地调试用
│   ├── test.mjs                  # e2e（mock R2 + 直调 src/index.js 的 worker.fetch）
│   ├── extract.mjs               # 前端静态断言（后端源码断言读取 src/ 下所有 .js）
│   └── serve.mjs                 # 本地桥接服务器
├── docs/
│   └── audit-2026-11-14.md       # 接手审计：已知缺陷、测试缺口、修复顺序（历史文档）
├── AGENTS.md                     # 维护手册：改代码前先读
├── package.json                  # 只有脚本别名和 wrangler devDependency，无运行时依赖
├── LICENSE                       # MIT
└── README.md
```

`src/` 模块一览（行数为约数）：

| 文件 | 行数 | 内容 |
|---|---:|---|
| `src/index.js` | 321 | 应用入口：`export default { fetch }` 与顺序敏感的路由分发，并重新导出 `TransferRoom`（DO 类） |
| `src/util.js` | 122 | BUILD、内部 key 过滤、HTTP 响应 / cookie、文件名清洗、链接 id 等通用工具 |
| `src/crypto.js` | 81 | Web Crypto：base64url / SHA-256 / HMAC / PBKDF2 密码哈希 |
| `src/storage-config.js` | 200 | 存储源配置：默认值、归一化、老形状迁移、选源、secret 加解密（纯函数） |
| `src/db.js` | 849 | D1 元数据层：建表与迁移、旧 R2 导入、users / files / shares / requests / attempts / passkeys / mpu / transfer 读写与持久化的存储设置 |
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
| `src/transfer.js` | 435 | 设备互传（P2P）信令：房间 / 令牌（D1）、D1 轮询信号、可选 Durable Object WebSocket 中继类 `TransferRoom` |
| `src/pages.js` | 8287 | 前端生成：`block` / `servePage` / `buildHtml` / `buildCss` / `buildBodyHtml` / `buildClientJs` |

依赖方向是单向的：`util` / `crypto` → `storage-config` → `db` → `auth` / `passkey` / `s3` → `storage` → `files` / `shares` / `requests` / `admin` / `webdav` → `pages` → `index`（实际 import 关系见各文件头部；`appearance` 只依赖 `util` 和 `db`）。Wrangler 用内置 esbuild 自动打包这些相对 import，**不需要构建步骤，也没有运行时 npm 依赖**。

**改代码前请先读 [`AGENTS.md`](AGENTS.md)**：里面写了 BUILD 版本号的规矩、三层转义约定、加功能要动哪几处、测试与部署流程。

---

## 许可证

MIT

---

## 致谢

基于 Cloudflare Workers 与 R2 构建。文档预览使用 [pdf.js](https://mozilla.github.io/pdf.js/)、[marked](https://marked.js.org/)、[mammoth.js](https://github.com/mwilliamson/mammoth.js) 与 [JSZip](https://stuk.github.io/jszip/)。
