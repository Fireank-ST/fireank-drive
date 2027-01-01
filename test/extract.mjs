import worker from '../src/index.js';
import { writeFileSync, readFileSync, readdirSync } from 'fs';

// 静态断言必须能真正让测试失败：此前所有 MISS/FAIL 都不影响退出码，
// 而 run.mjs 只看子进程退出码 → 「=== 全部通过 ===」可能是假绿。
// 这里拦截 console.log，按行首分类计数，脚本末尾统一 setExitCode。
// 注意 'WARN' 不计入失败（个别断言是「不该出现某物」，缺失时报 WARN 属正常）。
let missCount = 0;
let failCount = 0;
const rawLog = console.log.bind(console);
console.log = function (...args) {
  const head = String(args[0] === undefined ? '' : args[0]);
  if (head.startsWith('MISS')) missCount++;
  else if (head.startsWith('FAIL')) failCount++;
  rawLog(...args);
};

// 后端源码静态断言：读取 src/ 下所有模块并按文件名拼接（只做全文包含/切片检查）
const wsrc = readdirSync(new URL('../src', import.meta.url))
  .filter((f) => f.endsWith('.js')).sort()
  .map((f) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8'))
  .join('\n');

const env = { MY_BUCKET: { get: async () => null, list: async () => ({ objects: [], delimitedPrefixes: [] }) }, ADMIN_PASSWORD: 'x' };
const resp = await worker.fetch(new Request('https://drive.test/'), env);
const html = await resp.text();
console.log(((resp.headers.get('cache-control') || '').includes('no-cache') ? 'OK   ' : 'FAIL ') + 'HTML served with Cache-Control: no-cache (was max-age=3600)');
console.log((html.includes('<!-- build: ') && html.includes('R2 Drive build: ') ? 'OK   ' : 'MISS ') + 'build marker present in HTML + console.log');

const scriptStart = html.indexOf('<script>');
const scriptEnd = html.lastIndexOf('</script>');
if (scriptStart === -1 || scriptEnd === -1) { console.error('no script block found'); process.exit(1); }
const clientJs = html.slice(scriptStart + 8, scriptEnd);
writeFileSync('client.js', clientJs);
console.log('client JS extracted: ' + clientJs.length + ' chars');
console.log((html.includes('-webkit-touch-callout:none') && html.includes('user-select:none') ? 'OK   ' : 'MISS ') + 'css: no-select on interactive controls');

// sanity: new UI elements present in HTML
for (const marker of ['renameModal', 'renameInput', 'renameConfirmBtn']) {
  console.log((html.includes('id="' + marker + '"') ? 'OK   ' : 'MISS ') + 'html #' + marker);
}
// sanity: new functions present in client JS
for (const fn of ['function showRenameModal', 'function confirmRename', 'function callMove', 'function canModify', 'function canDelete', 'function findItem', '"/api/move"', 'm-only']) {
  console.log((clientJs.includes(fn) || html.includes(fn) ? 'OK   ' : 'MISS ') + fn);
}

// P0 XSS checks: no user-data inline handlers should remain in generated client JS
const escapeJsUses = (clientJs.match(/escapeJs\(/g) || []).length;
console.log((escapeJsUses === 1 ? 'OK   ' : 'FAIL ') + 'escapeJs only in its own definition (count=' + escapeJsUses + ')');
// 属性上下文禁止用 escapeHtml：它走 textContent→innerHTML，不转义双引号，会闭合 title="..."
// 源码里写作 title="\' + escapeHtml(  （反斜杠是外层 JS 字符串的转义）
const attrSink = /title="\\'\s*\+\s*(escapeHtml|escapeJs)\(/g;
const attrSinkHits = (wsrc.match(attrSink) || []).length;
console.log((attrSinkHits === 0 ? 'OK   ' : 'FAIL ') + 'no escapeHtml/escapeJs inside title="..." attribute (count=' + attrSinkHits + ')');
console.log((!clientJs.includes('oncontextmenu=') ? 'OK   ' : 'FAIL ') + 'no inline oncontextmenu anywhere');
for (const bad of ['onclick="deleteFile', 'onclick="showRenameModal', 'onclick="showDetailView', 'onclick="handleDeleteUser', 'onclick="togglePublish', 'onclick="createShareLink']) {
  console.log((!clientJs.includes(bad) ? 'OK   ' : 'FAIL ') + 'no ' + bad);
}
for (const marker of ['setupDelegatedActions', 'data-action="delete"', 'data-ctx="rename"', 'bc-link', 'js-open', 'data-pubkey', 'data-user', 'function menuIcon', 'mi-icon']) {
  console.log((clientJs.includes(marker) ? 'OK   ' : 'MISS ') + 'client has ' + marker);
}
// 音视频预览：自定义播放器（不用浏览器原生 controls），含进度条、倍速与音频可变调
for (const marker of ['var isAudio', 'buildMediaPlayerHtml', 'initMediaPlayers', 'preservesPitch', 'mp-progress', 'mp-speed-menu', 'mp-pitch-btn', 'previewUrl']) {
  console.log((clientJs.includes(marker) ? 'OK   ' : 'MISS ') + 'client has ' + marker);
}
console.log((!clientJs.includes('<video controls') && !clientJs.includes('<audio controls') ? 'OK   ' : 'FAIL ') + '★ 音视频预览不使用浏览器原生 controls 属性');

// 移动端 ⋯ 菜单聚合 / 右键菜单定位与下载接管
for (const marker of ['window.innerHeight) y = Math.max', 'setTimeout(hideContextMenu, 50)', 'function triggerDownload', 'dlFrame', 'a[download]', 'lastTouchTs', 'data-action="open"', 'menuIcon("preview")']) {
  console.log((clientJs.includes(marker) ? 'OK   ' : 'MISS ') + 'client has ' + marker);
}
// 已退役的手机长按菜单：相关遗留（定时器 / 震动 / 幽灵点击防护）必须彻底清除
for (const gone of ['lpTimer', 'navigator.vibrate', 'ctxOpenedAt', '幽灵点击防护', '长按菜单']) {
  console.log((!clientJs.includes(gone) ? 'OK   ' : 'FAIL ') + 'removed: ' + gone);
}
console.log((!clientJs.includes('window.location.href = a.href') ? 'OK   ' : 'FAIL ') + 'no location.href download (white-screen path removed)');

// 大文件分片上传
for (const marker of ['function uploadLargeFiles', 'function uploadFileMultipart', 'uploadFileMultipart(file', '/api/upload/multipart', 'THRESHOLD = 95', 'showRequestView', 'uploadRequestFiles', 'reqUploaderName', 'requestBtn', '/api/requests']) {
  console.log((clientJs.includes(marker) ? 'OK   ' : 'MISS ') + 'client has ' + marker);
}
for (const bad of ['\u{1f4c2} \u6253\u5f00', '\u{1f5d1} \u5220\u9664', '✎ 重命名', '⇄ 移动', '⬇ 下载']) {
  console.log((!clientJs.includes(bad) ? 'OK   ' : 'FAIL ') + 'no legacy glyph item: ' + bad);
}

// 搜索 + 吸顶
for (const marker of ['function runSearch', 'function onSearchInput', 'function clearSearch', 'function exitSearchMode', 'function renderSearchResults', 'renderFileList(items, headHtml)', 'id="searchInput"', 'id="searchClearBtn"', 'class="topstack"', 'row-parent']) {
  console.log((clientJs.includes(marker) || html.includes(marker) ? 'OK   ' : 'MISS ') + 'client has ' + marker);
}
console.log((html.includes('.topstack{position:sticky;top:48px') && html.includes('.header{background:#181818') ? 'OK   ' : 'FAIL ') + '吸顶：header 固定 + topstack 紧贴其下');
console.log((html.includes('class="storage-bar"') && html.includes('.storage-bar{padding') ? 'OK   ' : 'FAIL ') + '存储条并入吸顶区(.storage-bar)');
console.log((html.includes('.search-box:focus-within') ? 'OK   ' : 'FAIL ') + '搜索框聚焦高亮样式存在');
// 公开页（分享 / 文件请求）：隐藏仅登录后才有意义的控件 + 右上角按登录态给「登录」或「登出」
for (const marker of ['function setPublicPageChrome', 'id="headerLoginBtn"', 'headerLoginBtn").addEventListener']) {
  console.log((clientJs.includes(marker) || html.includes(marker) ? 'OK   ' : 'MISS ') + 'client has ' + marker);
}
// 分享页与文件请求页都走公开页逻辑；请求页额外隐藏存储条
console.log((clientJs.includes('setPublicPageChrome(true)') ? 'OK   ' : 'MISS ') + '分享页按登录态切换头部(setPublicPageChrome(true,false))');
console.log((clientJs.includes('setPublicPageChrome(true)') ? 'OK   ' : 'MISS ') + '文件请求页隐藏存储条(setPublicPageChrome(true,true))');
console.log((clientJs.includes('setPublicPageChrome(false)') ? 'OK   ' : 'MISS ') + '离开公开页恢复常规头部');
// 关键：访客（未登录）在公开页必须看到「登录」而不是「登出」
console.log((clientJs.includes('var loggedIn = !!currentUser') ? 'OK   ' : 'MISS ') + '公开页按 currentUser 判定登录态');
console.log((clientJs.includes('(on && !loggedIn) ? "inline-flex" : "none"') ? 'OK   ' : 'MISS ') + '访客才显示「登录」按钮');
console.log((clientJs.includes('(on && !loggedIn) ? "none" : (loggedIn ? "" : "none")') ? 'OK   ' : 'MISS ') + '访客隐藏「登出」按钮');
console.log((!clientJs.includes('setRequestPageChrome') ? 'OK   ' : 'FAIL ') + 'client has no 旧的 setRequestPageChrome');
// 移动端适配：弹窗不能溢出窄屏 + ⋯ 菜单支持向上展开
console.log((html.includes('@media (max-width:600px){.modal-overlay{padding:16px') && html.includes('.modal{min-width:0;width:100%') ? 'OK   ' : 'MISS ') + '★ 移动端弹窗自适应宽度（不贴边）');
console.log((html.includes('.action-menu.drop-up{top:auto;bottom:100%') ? 'OK   ' : 'MISS ') + '★ ⋯ 菜单支持向上展开（CSS）');
for (const m of ['spaceBelow = window.innerHeight - rect.bottom', 'menu.classList.add("drop-up")', 'menu.classList.add("open")', 'menu.classList.remove("drop-up")']) {
  console.log((clientJs.includes(m) ? 'OK   ' : 'MISS ') + 'client has ' + m);
}
// 收起时也要清掉 drop-up，否则下次展开会残留上次的方向
// 收起时必须延迟摘 drop-up：同一帧摘掉会让锚点跳回 top:100%，闪出反向动画
console.log((/closeActionMenu[\s\S]{0,400}setTimeout[\s\S]{0,120}classList.remove\(.drop-up/.test(clientJs) ? 'OK   ' : 'MISS ') + '★ 收起时延迟移除 drop-up（防反向闪烁）');
console.log((clientJs.includes('function closeActionMenu') && clientJs.includes('function closeAllActionMenus') ? 'OK   ' : 'MISS ') + '★ 菜单关闭统一走 closeActionMenu/closeAllActionMenus');
for (const m of ['function upgradeSelect', 'function openNsel', 'function closeNsel', 'function syncNsel', 'function pickNsel', '.nsel-list', 'aria-expanded']) {
  console.log((clientJs.includes(m) || html.includes(m) ? 'OK   ' : 'MISS ') + 'client has ' + m);
}
console.log((!clientJs.includes('toggleExpiryDropdown') && !html.includes('.expiry-dropdown') ? 'OK   ' : 'FAIL ') + '★ 原生 select 与旧有效期下拉都已移除');
// 动画方向语义：向下展开起始 -8px（从上往下），向上展开起始 +8px（从下往上）
console.log((html.includes('.action-menu{') && /\.action-menu\{[^}]*translateY\(-8px\)/.test(html) ? 'OK   ' : 'MISS ') + '★ 向下展开：起始 -8px（从上到下）');
console.log((/\.action-menu\.drop-up\{[^}]*translateY\(8px\)/.test(html) ? 'OK   ' : 'MISS ') + '★ 向上展开：起始 +8px（从下到上）');
console.log((/\.nsel-list\{[^}]*transform:translateY\(-6px\)/.test(html) && /\.nsel-list\.drop-up\{[^}]*translateY\(6px\)/.test(html) ? 'OK   ' : 'MISS ') + '★ 自定义下拉用同一套动画方向');
// transform-origin 必须贴住靠近按钮的那条边，动画才是"从选择框长出来"
// （默认 50% 50% 是从元素中心位移，视觉上像整块浮起而非展开）
console.log((/\.file-actions \.action-menu\{[^}]*transform-origin:top center/.test(html) ? 'OK   ' : 'MISS ') + '★ 向下展开：origin=top（从上边缘长出）');
console.log((/\.file-actions \.action-menu\.drop-up\{[^}]*transform-origin:bottom center/.test(html) ? 'OK   ' : 'MISS ') + '★ 向上展开：origin=bottom（从下边缘长出）');
console.log((/\.nsel-list\{[^}]*transform-origin:top center/.test(html) && /\.nsel-list\.drop-up\{[^}]*transform-origin:bottom center/.test(html) ? 'OK   ' : 'MISS ') + '★ 自定义下拉同样设置 transform-origin');
// 顺序：.drop-up 必须在 .open 之前，否则盖掉归位值
const di = html.indexOf('.action-menu.drop-up{'), oi = html.indexOf('.action-menu.open{transform');
console.log((di > 0 && oi > di ? 'OK   ' : 'FAIL ') + '★ CSS 顺序：.drop-up 在 .open 之前（避免特异性覆盖）');
// 先 add(open) 再 offsetHeight 再决定 drop-up：收起态量高度不可靠，会导致"偶尔才翻转"
const mfn = clientJs.slice(clientJs.indexOf('function toggleActionMenu'), clientJs.indexOf('function closeActionMenu'));
const addOpenAt = mfn.indexOf('classList.add("open")'), measureAt = mfn.indexOf('offsetHeight'), dropUpAt = mfn.indexOf('classList.add("drop-up")');
console.log((addOpenAt > 0 && measureAt > addOpenAt && dropUpAt > measureAt ? 'OK   ' : 'FAIL ') + '★ ⋯ 菜单：先展开 → 再量高度 → 才决定翻转（避免偶发不翻转）');
const efn = clientJs.slice(clientJs.indexOf('function openNsel'), clientJs.indexOf('function closeNsel'));
const eAdd = efn.indexOf('classList.add("open")'), eMea = efn.indexOf('offsetHeight'), eUp = efn.indexOf('classList.add("drop-up")');
console.log((eAdd > 0 && eMea > eAdd && eUp > eMea ? 'OK   ' : 'FAIL ') + '★ 自定义下拉：同样的顺序');
for (const m of ['select"', 'upgradeSelect(sel)', 'sel.dispatchEvent(new Event("change"', 'e.key === "Escape"', 'e.key === "ArrowDown"', 'e.target.closest(".nsel")']) {
  console.log((clientJs.includes(m) ? 'OK   ' : 'MISS ') + '自定义下拉支持 ' + m);
}
// HTML 预览：源码模式（转义展示、不执行） + 运行模式（沙箱 iframe 内执行）
console.log((clientJs.includes('function renderHtmlPreview') ? 'OK   ' : 'MISS ') + '★ HTML 预览渲染函数');
for (const m of ['id="pvModeSource"', 'id="pvModeRun"', 'name="htmlPreviewMode"', 'id="htmlPreview"', 'renderHtmlPreview(hp, previewUrl, fileName, mode)']) {
  console.log((clientJs.includes(m) ? 'OK   ' : 'MISS ') + 'client has ' + m);
}
// 源码模式必须用 textContent（不能用 innerHTML，否则等于执行了页面）
const hfn = clientJs.slice(clientJs.indexOf('function renderHtmlPreview'), clientJs.indexOf('function renderDocxPreview'));
console.log((hfn.includes('pre.textContent = src') ? 'OK   ' : 'FAIL ') + '★ 源码模式用 textContent（绝不解析标签）');
// 运行模式必须带 sandbox="allow-scripts" 且不含 allow-same-origin（否则等于把站点交给用户脚本）
console.log((hfn.includes('sandbox", "allow-scripts"') ? 'OK   ' : 'FAIL ') + '★ 运行模式用 sandbox 隔离');
console.log((!hfn.includes('allow-same-origin') && !hfn.includes('allow-scripts allow-same-origin') ? 'OK   ' : 'FAIL ') + '★ sandbox 不含 allow-same-origin（关键：否则可读取站点 cookie）');
console.log((hfn.includes('frame.srcdoc = src') ? 'OK   ' : 'MISS ') + 'client has iframe srcdoc 注入');
console.log((hfn.includes('srcRadio.checked = true') || clientJs.includes('srcRadio.checked = true') ? 'OK   ' : 'MISS ') + '★ 默认源码模式（不执行脚本）');
// 旧的直接内联写法不该存在
console.log((!clientJs.includes('dd.style.opacity = "0"') ? 'OK   ' : 'FAIL ') + 'client has no 有效期下拉的内联 opacity 写法');
// 登录成功过渡：对勾 + 「X 登录成功」+ 倒计时，2 秒后进首页
console.log((clientJs.includes('function showLoginSuccess') ? 'OK   ' : 'MISS ') + '★ 登录成功过渡函数');
for (const m of ['showLoginSuccess("密码")', 'showLoginSuccess("通行密钥")']) {
  console.log((clientJs.includes(m) ? 'OK   ' : 'MISS ') + 'client has ' + m);
}
for (const m of ['id="loginSuccess"', 'id="loginSuccessText"', 'id="loginCountdown"']) {
  console.log((html.includes(m) ? 'OK   ' : 'MISS ') + 'html has ' + m);
}
// 关键：登录成功不能再直接 showApp()，否则没有过渡
console.log((!/loginPassword"\)\.value = "";\s*\\n';\s*js \+= '        showApp\(\)/.test(clientJs) ? 'OK   ' : 'FAIL ') + '★ 密码登录不再直接跳首页');
// 倒计时要真的跳转，且必须有"结构异常也进首页"的兜底（否则会把人卡在登录页）
const sfn = clientJs.slice(clientJs.indexOf('function showLoginSuccess'), clientJs.indexOf('function showApp'));
console.log((sfn.includes('showApp()') ? 'OK   ' : 'FAIL ') + '★ 倒计时结束调用 showApp');
console.log((sfn.includes('if (!box) { showApp(); return; }') ? 'OK   ' : 'FAIL ') + '★ 兜底：结构异常时直接进首页');
console.log((/\.login-success\{[^}]*position:absolute/.test(html) ? 'OK   ' : 'MISS ') + '★ 成功层覆盖登录卡片（绝对定位）');
console.log((html.includes('@keyframes lsPop') ? 'OK   ' : 'MISS ') + '★ 对勾图标有弹出动画');
// 玻璃材质（高斯模糊，2026-12）：保留并扩大；有 @supports 回退与 reduced-transparency 降级
console.log((html.includes('backdrop-filter:blur(18px) saturate(120%)') && html.includes('backdrop-filter:blur(16px) saturate(140%)') ? 'OK   ' : 'MISS ') + '★ 玻璃材质：遮罩 overlay blur(18px) + 顶栏 blur(16px)');
console.log((html.includes('.modal,.settings-panel{background:rgba(30,30,30,.86);backdrop-filter:blur(24px)') ? 'OK   ' : 'MISS ') + '★ 弹窗/设置面板本身也是玻璃');
console.log((html.includes('.toast{background:rgba(40,40,40,.82);backdrop-filter:blur(16px)') && html.includes('.pdf-bar{background:rgba(19,19,19,.78);backdrop-filter:blur(14px)') ? 'OK   ' : 'MISS ') + '★ toast 与 PDF 工具条也有模糊');
console.log((html.includes('@supports not ((backdrop-filter:blur(1px))') && html.includes('prefers-reduced-transparency:reduce') ? 'OK   ' : 'MISS ') + '★ 模糊有不支持回退 + reduced-transparency 降级');
console.log((!html.includes('modal-overlay.resizing') && !clientJs.includes('classList.add("resizing")') ? 'OK   ' : 'FAIL ') + '★ 切换设置项时不关闭模糊（无 .resizing 去模糊）');
// 登出必须清掉成功层 + 取消倒计时，否则会一直显示「登录成功」/ 被踢回首页
const lfn = clientJs.slice(clientJs.indexOf('function showLogin()'), clientJs.indexOf('function showLoginSuccess'));
console.log((lfn.includes('classList.remove("show")') ? 'OK   ' : 'FAIL ') + '★ showLogin 清掉成功层的 show 类');
console.log((lfn.includes('clearTimeout(loginSuccessTimer)') ? 'OK   ' : 'FAIL ') + '★ showLogin 取消登录倒计时');
console.log((clientJs.includes('var loginSuccessTimer = null') ? 'OK   ' : 'MISS ') + 'client has var loginSuccessTimer');
console.log((clientJs.includes('loginSuccessTimer = setTimeout(tick, 1000)') ? 'OK   ' : 'MISS ') + '★ 倒计时句柄被记录下来（可取消）');
// 右键菜单必须能被"点别处"关闭：之前只在菜单自身点击时关闭，点文件区不会消失
console.log((clientJs.includes('function setupContextMenuDismiss') ? 'OK   ' : 'MISS ') + '★ 右键菜单有全局关闭监听');
for (const m of ['setupContextMenuDismiss()', 'e.target.closest("#contextMenu")', 'e.key === "Escape"']) {
  console.log((clientJs.includes(m) ? 'OK   ' : 'MISS ') + 'client has ' + m);
}
// 关菜单的 click 监听要用捕获阶段，否则会被 mainContent 上的委托处理器抢先
const dm = clientJs.slice(clientJs.indexOf('function setupContextMenuDismiss'), clientJs.indexOf('function setupContextMenuDismiss') + 700);
console.log((/addEventListener\("click"[\s\S]{0,260}\}, true\)/.test(dm) ? 'OK   ' : 'FAIL ') + '★ 点击关闭用捕获阶段（先于文件区委托处理器）');

// 分享提取码：生成端复选框 + 访客端提取码表单（这些确实在客户端）
for (const m of ['id="sharePasscodeChk"', 'autoPasscode', '需提取码', 'data.passcode',
  'function renderPasscodeForm', 'id="sharePasscodeInput"',
  'id="shareUnlockBtn"', '/unlock', 'needPasscode', 'data.hasPasscode', 'loadShareInfo']) {
  console.log((clientJs.includes(m) || html.includes(m) ? 'OK   ' : 'MISS ') + 'client has ' + m);
}
// 生成端不该再有让用户手输提取码的输入框（已改为复选框 + 服务端随机生成）
console.log((!clientJs.includes('id="sharePasscode"') ? 'OK   ' : 'FAIL ') + 'client has no 手输提取码输入框');
// 随机提取码必须用 crypto（不能用 Math.random，否则可预测）
console.log((wsrc.includes('function generateNumericPasscode') && wsrc.includes('crypto.getRandomValues(new Uint32Array(1))') ? 'OK   ' : 'MISS ') + '★ 随机提取码用 crypto 生成（非 Math.random）');
console.log((!wsrc.includes('generateNumericPasscode') || !wsrc.includes('Math.random() % 10000') ? 'OK   ' : 'FAIL ') + '★ 随机提取码未用 Math.random');
// 服务端侧：提取码必须在服务端校验，且通行证带 HttpOnly（这些不在客户端 JS 里）
for (const m of ['function handleShareUnlock', 'function requireSharePass', 'function signSharePass',
  'function verifySharePass', 'function hasSharePass', 'function readCookie',
  "request.headers.get('X-Share-Passcode')", 'SHARE_PASS_TTL_MS', 'r2_share_pass=', 'HttpOnly',
  'passcodeHash', 'passcodeSalt']) {
  console.log((wsrc.includes(m) ? 'OK   ' : 'MISS ') + 'worker has ' + m);
}
// 关键安全属性：/file 也必须过提取码（不能只保护 /info）
const fileBlock = wsrc.slice(wsrc.indexOf('async function handleShareDownload'));
const fileFnEnd = fileBlock.indexOf('\n}');
console.log((fileBlock.slice(0, fileFnEnd > 0 ? fileFnEnd : 2000).includes('requireSharePass') ? 'OK   ' : 'MISS ') + '★ /file 同样受提取码保护（非仅 /info）');
// 分享记录只存哈希，绝不存明文提取码字段
console.log((!wsrc.includes('passcode: rawPasscode') && wsrc.includes('passcodeHash: pcHashed') ? 'OK   ' : 'FAIL ') + '★ 分享记录只存哈希（无明文 passcode 字段）');

// 上传进度：数字滚动，百分号固定（不能跟着一起滚）
console.log((html.includes('id="storagePct"') ? 'OK   ' : 'MISS ') + 'client has id="storagePct"');
// 请求链接必须写进独立的 #reqResult：写进 #reqList 会被随后的 loadRequestList() 重绘冲掉（闪一下就消失）
console.log((clientJs.includes('getElementById("reqResult").innerHTML') ? 'OK   ' : 'MISS ') + '★ 请求链接写入 #reqResult（不被列表重绘冲掉）');
console.log((!/getElementById\("reqList"\)\.insertAdjacentHTML\("afterbegin"/.test(clientJs) ? 'OK   ' : 'FAIL ') + '★ 没有再把请求链接插进 #reqList');
console.log((!/rollText\(document\.getElementById\("storageText"\), Math\.round\(pct\) \+ "%"\)/.test(clientJs) ? 'OK   ' : 'FAIL ') + '★ 上传百分比不再把 % 拼进滚动文案');

// 外观设置：主题色 + 标题（登录页也要显示）
for (const m of ['data-pane="appearance"', 'id="paneAppearance"', 'id="accentSwatches"', 'id="siteTitle"', 'id="siteSubtitle"',
                 '/api/admin/appearance', 'function applyAppearance', 'function saveAppearanceSettings',
                 '--accent:#f5923e', '<title>Fireank Drive</title>', 'powered by Fireank']) {
  console.log((clientJs.includes(m) || html.includes(m) ? 'OK   ' : 'MISS ') + 'client has ' + m);
}
console.log((html.includes('background:var(--accent)') && html.includes(':root{--accent:#f5923e') ? 'OK   ' : 'FAIL ') + '★ 主色统一走 var(--accent)，由服务端注入');

// 内嵌管理员密码哈希生成器（一键：后端算、前端只展示）
for (const marker of ['id="hashGenSection"', 'function renderHashGenerator', 'function onGenerateAdminHash', 'function revertAdminHash', 'adminHashSource', '/api/admin/hash-password', 'hashGenBtn").addEventListener', 'hashRevertBtn").addEventListener', 'hashGenCopyBtn").addEventListener']) {
  console.log((clientJs.includes(marker) || html.includes(marker) ? 'OK   ' : 'MISS ') + 'client has ' + marker);
}
// 前端不得再含哈希算法（只保留 worker 里那一份，避免两处实现漂移）
for (const bad of ['hashGenB64Url', 'function generateAdminHash', 'iterations: 100000, hash: "SHA-256"']) {
  console.log((!clientJs.includes(bad) ? 'OK   ' : 'FAIL ') + 'client has no ' + bad);
}
console.log((!clientJs.includes('hashGenPassword') ? 'OK   ' : 'FAIL ') + 'client has no 密码输入框（已改一键）');

// 设置面板（用户 / 文件 / 存储 / 安全 四分栏）
for (const marker of ['settings-panel', 'switchSettingsPane', 'paneUsers', 'paneFiles', 'paneStorage', 'paneSecurity', 'panePasskeys',
  'id="storageSourceList"', 'id="s3Name"', 'id="s3Endpoint"', 'id="s3Bucket"', 'id="s3SecretKey"', 'id="storageSaveBtn"',
  'id="storageTestBtn"', 'id="storageCancelBtn"', 'id="s3FormTitle"',
  'function saveStorageSettings', 'function testStorageConnection', 'function loadSettings', 'function renderSecurityStatus',
  'function renderStorageSourceList', 'function editStorageSource', 'function deleteStorageSource',
  'function resetS3Form', 'function switchStorageSource', 'function withSrc',
  '/api/admin/settings']) {
  console.log((clientJs.includes(marker) || html.includes(marker) ? 'OK   ' : 'MISS ') + 'settings panel has ' + marker);
}
console.log((!clientJs.includes('switchAdminTab') ? 'OK   ' : 'FAIL ') + '旧 switchAdminTab 已移除');
// 多存储源前端的关键语义：保存 / 删除 / 切换显示源；「写入」开关已取消，上传跟随当前显示的源
for (const marker of ['action: "save-source"', 'action: "delete-source"', 'action: "set-view"',
  'formData.append("src", storageSrc)', 'src: storageSrc']) {
  console.log((clientJs.includes(marker) ? 'OK   ' : 'MISS ') + 'client has ' + marker);
}
console.log((!clientJs.includes('set-targets') && !clientJs.includes('src-target-cb') && !clientJs.includes('toggleStorageTarget')
  ? 'OK   ' : 'FAIL ') + '★ 「写入」复选框与 set-targets 旧逻辑已从客户端移除');
console.log((html.includes('上传只会写入<b>主页当前显示的那个源</b>') ? 'OK   ' : 'FAIL ') + '★ 存储面板文案说明上传跟随当前显示的源');
// 切源要联动文件列表：switchStorageSource 里必须重新 loadFiles(currentPrefix)
console.log((/function switchStorageSource[\s\S]{0,400}loadFiles\(currentPrefix\)/.test(clientJs)
  ? 'OK   ' : 'FAIL ') + '★ 切换存储源会重新加载文件列表');
// 列表/下载请求都要带当前源
console.log((clientJs.includes('params.set("src", storageSrc)') ? 'OK   ' : 'FAIL ') + '★ /api/files 带 src');
console.log((clientJs.includes('function withSrc') && /withSrc\("\/api\/file\//.test(clientJs)
  ? 'OK   ' : 'FAIL ') + '★ 下载链接带 src');
// 跨源投递（管理员）：服务端直接搬运，不经过用户设备（文件列表右键 / ⋯ 菜单 / 详情页入口）
for (const marker of ['id="deliverModal"', 'id="deliverTargetSlot"', 'id="deliverKeep"', 'id="deliverCancelBtn"',
  'id="deliverConfirmBtn"', 'data-action="deliver"', 'data-ctx="deliver"', 'detailDeliverBtn', '.deliver-route{display:flex;',
  'function openDeliverDialog', 'function confirmDeliverFile', '/api/file/deliver', 'move: !keep']) {
  console.log((clientJs.includes(marker) || html.includes(marker) ? 'OK   ' : 'MISS ') + 'deliver has ' + marker);
}
for (const marker of ['export async function handleDeliverFile', '/api/file/deliver', 'reassignSharesSource']) {
  console.log((wsrc.includes(marker) ? 'OK   ' : 'MISS ') + 'worker has ' + marker);
}
// 所有事件通知统一走 showToast（岛型模式下进入岛），面板内不再保留 transient 内联提示元素
for (const id of ['storageMsg', 'appearanceMsg', 'webdavMsg', 'siteIconMsg', 'loginError', 'adminError',
  'hashGenError', 'passkeyError', 'reqError', 'moveError', 'sharePasscodeErr']) {
  console.log((!html.includes('id="' + id + '"') && !clientJs.includes('getElementById("' + id + '")')
    ? 'OK   ' : 'FAIL ') + '★ 已移除内联事件提示 #' + id + '（统一走通知）');
}
console.log((/function settingsMsg\(text, cls\)\s*\{\s*if \(!text\) return;\s*showToast\(String\(text\), cls === "bad" \? "error" : \(cls === "ok" \? "success" : "info"\)\);/.test(clientJs)
  ? 'OK   ' : 'FAIL ') + '★ settingsMsg 统一包装 showToast');
console.log((clientJs.includes('showToast(data.error || "登录失败", "error")') &&
  clientJs.includes('showToast("WebDAV 设置已保存", "success")')
  ? 'OK   ' : 'FAIL ') + '★ 登录错误 / WebDAV 保存也走全局通知');
// 移动端样式有两个必要的媒体块：基础响应式布局 + 毛玻璃块末尾的手机降级（必须排在 glass 规则之后才能覆盖）
const media768 = (html.match(/@media\s*\(max-width:768px\)/g) || []).length;
console.log((media768 === 2 ? 'OK   ' : 'FAIL ') + '移动端基础布局 + 毛玻璃降级两个 @media(max-width:768px) 块（实际 ' + media768 + ' 个）');
// 前端块里不能出现反引号 / ${（会被外层 String.raw 吞掉）
console.log((!/\$\{/.test(clientJs) ? 'OK   ' : 'FAIL ') + 'client JS 里没有模板插值 ${');
// S3 相关实现细节（后端源码断言）
for (const marker of ['function s3Send', 'AWS4-HMAC-SHA256', 'function sealSecret', 'function openSecret',
  'function listData', 'async function uploadTarget', 'function bucketForKey']) {
  console.log((wsrc.includes(marker) ? 'OK   ' : 'MISS ') + 'worker has ' + marker);
}
console.log((!wsrc.includes("'MD5'") && !wsrc.includes('"MD5"') ? 'OK   ' : 'FAIL ') + 'S3 批量删除不依赖 MD5（Workers 没有 MD5，改用单条 DELETE）');

// D1 元数据层
for (const marker of ['const D1_SCHEMA', 'async function db(env)', 'CREATE TABLE IF NOT EXISTS files',
  'async function importLegacyR2', 'ON CONFLICT(key) DO UPDATE', 'async function upsertFileMeta',
  'async function deleteFileMeta', 'async function renameFileMeta']) {
  console.log((wsrc.includes(marker) ? 'OK   ' : 'MISS ') + 'worker has ' + marker);
}
console.log((wsrc.includes('async function adoptExistingR2Objects') && wsrc.includes("r2_objects_adopted") && wsrc.includes("r2_objects_adopt_cursor") && wsrc.includes("bind(key, 'admin', 0, uploaded, R2_SOURCE_ID, Number(o.size) || 0)") ? 'OK   ' : 'MISS ') + '★ 首次启动认领部署前已有的内置 R2 对象（admin 私有 + 计入用量，分页游标）');
console.log((!wsrc.includes("put('_files_meta.json'") && !wsrc.includes("put('_storage_meta.json'")
  ? 'OK   ' : 'FAIL ') + '元数据不再写回 R2（_files_meta / _storage_meta）');
console.log((!wsrc.includes('return handle') ? 'OK   ' : 'FAIL ') + '路由 handler 全部 await（异常才会走外层 catch）');
// 文档预览（PDF / Markdown / docx）：懒加载 CDN 库 + 内容消毒
for (const marker of ['PREVIEW_LIBS', 'function loadScriptOnce', 'function prefetchPreviewLib', 'function renderDocPreview',
  'function renderPdfPreview', 'function renderMarkdownPreview', 'function renderDocxPreview', 'function renderPreviewFallback',
  'function fetchPreviewBytes', 'doc-preview', 'renderer.html', 'mammoth.convertToHtml', 'pdf.min.js', 'pdf.worker.min.js',
  'id="docPreview"']) {
  console.log((clientJs.includes(marker) || html.includes(marker) ? 'OK   ' : 'MISS ') + 'client has ' + marker);
}
// 用 3.11.174 的 UMD 版：4.x 在 cdnjs 上只有 .mjs（ESM），用 <script> 加载不会挂到 window 上
for (const bad of ['pdf.min.mjs', '4.0.379']) {
  console.log((!clientJs.includes(bad) ? 'OK   ' : 'FAIL ') + 'client has no ' + bad);
}
// 不引入第三方静态 <script>（只在打开预览时才懒加载）
console.log((!html.includes('cdnjs.cloudflare.com/ajax/libs/pdf.js') ? 'OK   ' : 'WARN ') + 'no eager pdf.js <script> in HTML');

for (const marker of ['var reqQuota', 'function renderReqQuota', 'id="reqQuota"', '超出剩余额度', 'reqQuota.limit', 'data.limitBytes']) {
  console.log((clientJs.includes(marker) || html.includes(marker) ? 'OK   ' : 'MISS ') + 'client has ' + marker);
}

// 文件类型图标统一为内联 SVG（禁止 emoji 混排）
for (const marker of ['FILE_ICON_PATHS', 'FILE_EXT_ICONS', 'function fileIconSvg', 'function getFolderIcon', 'stroke-width="2" stroke-linecap="round"', 'getFileIcon(item.name, 18)', 'getFolderIcon(18)']) {
  console.log((clientJs.includes(marker) ? 'OK   ' : 'MISS ') + 'client has ' + marker);
}
for (const emojiMark of ['1f4c1', '1f4e6', '1f5bc', '1f3ac', '1f3b5', '1f4bb', '1f4ce', '1f4c4', '1f4dd', '1f4ca']) {
  console.log((!clientJs.includes(emojiMark) ? 'OK   ' : 'FAIL ') + 'no emoji file icon: ' + emojiMark);
}
for (const iconName of ['folder', 'fileText', 'sheet', 'slides', 'image', 'video', 'audio', 'archive', 'code']) {
  console.log((clientJs.includes(iconName + ': "<') ? 'OK   ' : 'MISS ') + 'icon path defined: ' + iconName);
}

// 通行密钥 + Turnstile（未配置时 Turnstile 块应被剥离；配置后应注入站点密钥）
const envTS = Object.assign({}, env, { TURNSTILE_SITE_KEY: 'TEST_SITE_KEY_123' });
const htmlTS = await (await worker.fetch(new Request('https://drive.test/'), envTS)).text();
for (const marker of ['function passkeyLogin', 'function registerPasskey', 'function b64urlToBuf', 'function getTurnstileToken', 'function resetTurnstile', 'function revealTurnstile', 'function onUsernameInput', 'passkeyLoginBtn', 'panePasskeys', 'id="passkeyList"', 'body: JSON.stringify({})']) {
  console.log((clientJs.includes(marker) || html.includes(marker) || htmlTS.includes(marker) ? 'OK   ' : 'MISS ') + 'client has ' + marker);
}
console.log((!clientJs.includes('请先填写用户名') ? 'OK   ' : 'FAIL ') + '通行密钥登录不再要求用户名');
console.log((!clientJs.includes('\uD83D\uDD10') && !html.includes('\uD83D\uDD10') && !htmlTS.includes('\uD83D\uDD10') ? 'OK   ' : 'FAIL ') + '通行密钥按钮无 emoji');
console.log((html.includes('\u901a\u884c\u5bc6\u94a5\u767b\u5f55') ? 'OK   ' : 'MISS ') + '登录页按钮文案 = 通行密钥登录');
console.log((clientJs.includes('detailPageTitle') && clientJs.includes('请先填写你的姓名') === false ? 'OK   ' : 'FAIL ') + '文件请求页隐藏"文件预览页"标题 + 上传不强制姓名');
console.log((htmlTS.includes('id="turnstileWrap"') && htmlTS.includes('display:none') ? 'OK   ' : 'FAIL ') + 'Turnstile 容器初始隐藏（输入用户名后才显示）');
console.log((!html.includes('id="turnstileWrap"') && !html.includes('__TURNSTILE_SITE_KEY__') ? 'OK   ' : 'FAIL ') + '未配置 TURNSTILE_SITE_KEY → Turnstile 块被剥离');
console.log((htmlTS.includes('data-sitekey="TEST_SITE_KEY_123"') && htmlTS.includes('id="turnstileWrap"') ? 'OK   ' : 'FAIL ') + '配置后站点密钥正确注入 widget');
console.log((htmlTS.includes('challenges.cloudflare.com/turnstile/v0/api.js') ? 'OK   ' : 'FAIL ') + 'Turnstile 脚本已引入');
for (const marker of ['function derToP1363', 'function cborDecode', 'function coseToJwk', 'function verifyTurnstile', 'function verifyChallengeToken', 'function handlePasskeyLoginFinish']) {
  console.log((wsrc.includes(marker) ? 'OK   ' : 'MISS ') + 'worker has ' + marker);
}
for (const algName of ['ES256', 'ES384', 'ES512', 'EdDSA', 'RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512']) {
  console.log((wsrc.includes("name: '" + algName + "'") ? 'OK   ' : 'MISS ') + 'Passkey 算法表含 ' + algName);
}
console.log((wsrc.includes('pubKeyCredParams: PASSKEY_PUBKEY_CRED_PARAMS') ? 'OK   ' : 'MISS ') + '注册 begin 下发全部支持的算法');
console.log((wsrc.includes("curve: 'P-384'") && wsrc.includes("curve: 'P-521'") && wsrc.includes("curve: 'Ed25519'") && wsrc.includes('function verifyPasskeySignature') ? 'OK   ' : 'MISS ') + 'Passkey 验签支持 P-384 / P-521 / Ed25519 / RSA');

// 预览增强：文本/代码、图片灯箱、PDF 翻页缩放
for (const marker of ['function renderTextPreview', 'function isTextLikeFile', 'id="textPreview"', 'highlightElement', 'var TEXT_PREVIEW_MAX', 'var TEXT_EXTS', 'function openLightbox', 'function closeLightbox', 'function lightboxStep', 'lightboxRotate', 'lightboxZoom', 'pdf-bar', 'pdfPageInput', 'pdfZoomLabel', 'data-pdf="next"', 'id="detailImage"']) {
  console.log((clientJs.includes(marker) || html.includes(marker) ? 'OK   ' : 'MISS ') + 'preview: ' + marker);
}
console.log((!clientJs.includes('仅预览前 ') && !clientJs.includes('maxPages = 40') ? 'OK   ' : 'FAIL ') + 'PDF 预览不再限制前 40 页');
console.log((clientJs.includes('getDocument({ url: url, withCredentials: true })') && clientJs.includes('st.page') ? 'OK   ' : 'MISS ') + 'PDF 查看器按页渲染');
console.log((clientJs.includes('TextDecoder("gb18030")') ? 'OK   ' : 'MISS ') + '文本预览对非 UTF-8 有 gb18030 兜底');

// 下载进度条
for (const marker of ['function downloadWithProgress', 'function beginDownloadBar', 'function setDownloadPercent', 'function endDownloadBar', 'DOWNLOAD_STREAM_MAX', 'a[download]', 'downloading', 'data-size="', 'saveDownloadBlob']) {
  console.log((clientJs.includes(marker) ? 'OK   ' : 'MISS ') + 'download-bar: ' + marker);
}
console.log((clientJs.includes('barMode !== "storage"') ? 'OK   ' : 'MISS ') + '下载/上传期间不被用量刷新覆盖');
for (const marker of ['function downloadViaFilePicker', 'showSaveFilePicker', 'createWritable', 'writable.close()', 'writable.abort()']) {
  console.log((clientJs.includes(marker) ? 'OK   ' : 'MISS ') + 'file-system-access: ' + marker);
}

// TXT 阅读器
for (const marker of ['function openTxtReader', 'function closeTxtReader', 'function ensureTxtReaderDom', 'function splitTxtChapters', 'txtReaderPrefs', 'txtReaderPosKey', 'txtReaderFontInc', 'txtReaderChapter', 'openTxtReaderBtn', 'data-reader-theme', 'txt-reader-content', 'function decodeTxtBytes']) {
  console.log((clientJs.includes(marker) ? 'OK   ' : 'MISS ') + 'txt-reader: ' + marker);
}
console.log((clientJs.includes('TXT_CHAPTER_RE') && clientJs.includes('第') ? 'OK   ' : 'MISS ') + 'TXT 章节正则');
console.log((html.includes('.txt-reader{position:fixed') ? 'OK   ' : 'MISS ') + 'TXT 阅读器全屏样式');

// WebDAV 设置
for (const marker of ['paneWebdav', 'webdavEnabled', 'webdavMainSrc', 'webdavPathList', 'webdavUsername', 'webdavPassword', 'function renderWebdavPane', 'function saveWebdavSettings', 'webdavSaveBtn', '/api/admin/settings/webdav']) {
  console.log((clientJs.includes(marker) || html.includes(marker) ? 'OK   ' : 'MISS ') + 'webdav-settings: ' + marker);
}
console.log((html.includes("switchSettingsPane('webdav')") ? 'OK   ' : 'MISS ') + 'WebDAV 设置入口');
console.log((wsrc.includes('function loadWebdavSettings') && wsrc.includes('function resolveWebdavRoute') && wsrc.includes('function handleSaveWebdav') ? 'OK   ' : 'MISS ') + 'WebDAV 设置后端函数');
console.log((wsrc.includes('WEBDAV_INVALID_PATH_PREFIXES') ? 'OK   ' : 'MISS ') + 'WebDAV 路径校验');
console.log((html.includes('.card.nsel-host-open') && clientJs.includes('nsel-host-open') ? 'OK   ' : 'MISS ') + '自定义下拉展开时抬高宿主卡片（不被下一张卡盖住）');

// 自绘开关（全局）
for (const marker of ['-webkit-appearance:none;appearance:none;', 'width:38px;height:22px;box-sizing:border-box;', 'input[type="checkbox"]::after{content:"";position:absolute;left:2px;top:2px;width:18px;height:18px;border-radius:50%;', 'input[type="checkbox"]:checked::after{transform:translateX(16px);}', 'input[type="checkbox"]:checked{background:var(--accent);}', 'input[type="checkbox"]::before{content:"";position:absolute;inset:-4px;}', '.check-row input[type="checkbox"]{flex:none;margin:0 0 0 auto;padding:0;order:2;}']) {
  console.log((html.includes(marker) ? 'OK   ' : 'MISS ') + 'switch: ' + marker);
}
console.log((!html.includes('input[type="checkbox"]:checked::after{content:""') && !html.includes(':indeterminate::after') ? 'OK   ' : 'FAIL ') + '旧的方框复选框勾号样式已移除（换成开关）');
console.log((!clientJs.includes('width:14px;height:14px;accent-color') && !clientJs.includes('.src-check input{width:15px;height:15px') ? 'OK   ' : 'FAIL ') + '旧的原生 checkbox 尺寸覆盖已移除');

// 图片灯箱：放大后可拖动平移；拖图片不再被全局 drop 当成上传
for (const marker of ['function lightboxClampPan', 'img.draggable = false', 'img.setPointerCapture(e.pointerId)', 'img.addEventListener("pointermove"', 'img.classList.toggle("zoomed", lightboxState.scale > 1.001)', 'translate(" + lightboxState.x + "px, " + lightboxState.y + "px) scale("']) {
  console.log((clientJs.includes(marker) ? 'OK   ' : 'MISS ') + 'lightbox-pan: ' + marker);
}
console.log((html.includes('#lightboxImg.zoomed{cursor:grab;}') && html.includes('#lightboxImg.dragging{cursor:grabbing;transition:none;}') ? 'OK   ' : 'MISS ') + 'lightbox-pan CSS: cursor grab / grabbing');
console.log((clientJs.includes('if (dv && !dv.classList.contains("hidden")) return false;') && clientJs.includes('if (mc && mc.classList.contains("hidden")) return false;') ? 'OK   ' : 'MISS ') + 'canDrop 看 detailView/mainContent 的真实可见性（不只 hash）');
console.log((clientJs.includes('id="detailImage" draggable="false"') ? 'OK   ' : 'MISS ') + '详情页预览图不可原生拖拽');
console.log((clientJs.includes("html += '<div class=\"detail-facts\">'") && clientJs.includes("html += '<div class=\"detail-storage\" title=") && clientJs.includes('detailStorageLogo(info.storageProvider)') && clientJs.includes('escapeHtml(info.storageLabel)') && clientJs.includes('function detailStorageLogo(key)') && html.includes('.detail-facts{display:flex;align-items:flex-start;justify-content:space-between;') && html.includes('.detail-storage{display:inline-flex;flex-direction:column;gap:6px;') && html.includes('html[data-display-mode="glass"] .detail-storage{') ? 'OK   ' : 'MISS ') + '★ 详情页右侧补「存储源」标识（提供商 logo + 类别名），仅消费 storageProvider / storageLabel，不读取 src / bucket / endpoint');
const storageLabelSends = (wsrc.match(/storageLabel: provider\.name/g) || []).length;
console.log((wsrc.includes('export function storageProviderInfo(source)') && wsrc.includes("if (!source) return { key: '', name: '云存储' };") && wsrc.includes("return { key: 's3', name: 'S3 兼容存储' };") && storageLabelSends === 3 ? 'OK   ' : 'MISS ') + '★ 登录详情 / 分享 / 公开文件三个 info 接口都只附 storageProvider + storageLabel（3 处），未知源回退云存储');

// 显示模式：默认 / 毛玻璃（全局玻璃材质）
console.log((html.includes('data-display-mode="default"') && html.includes('id="displayModeSeg"') ? 'OK   ' : 'MISS ') + '页面根元素带 data-display-mode，外观面板有显示模式分段控件');
console.log((html.includes('value="default"') && html.includes('value="glass"') && html.includes('默认模式') && html.includes('毛玻璃模式') ? 'OK   ' : 'MISS ') + '显示模式两个选项：默认模式 / 毛玻璃模式');
for (const marker of ['html[data-display-mode="glass"] body{', 'html[data-display-mode="glass"] .header{', 'html[data-display-mode="glass"] .modal,', 'html[data-display-mode="glass"] .file-row{', 'html[data-display-mode="glass"] .card{', 'html[data-display-mode="glass"] .search-box{', 'html[data-display-mode="glass"] .btn-primary{', 'html[data-display-mode="glass"] .login-card{', 'html[data-display-mode="glass"] .toast{', 'html[data-display-mode="glass"] .txt-reader[data-theme="dark"]{', 'prefers-reduced-transparency:reduce', 'prefers-contrast:more', '@supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px)))']) {
  console.log((html.includes(marker) ? 'OK   ' : 'MISS ') + 'glass-mode CSS: ' + marker.slice(0, 60));
}
console.log((html.includes('.display-mode-seg input:checked + span{') && html.includes('.display-mode-seg input:focus-visible + span{') ? 'OK   ' : 'MISS ') + '分段控件选中态 + 键盘焦点环');
console.log((clientJs.includes('root.setAttribute("data-display-mode"') && clientJs.includes('querySelector("#displayModeSeg input[name=\'displayMode\']:checked")') ? 'OK   ' : 'MISS ') + 'applyAppearance / readAppearanceInputs 接通 displayMode');
console.log((clientJs.includes('a.displayMode === "glass" ? "glass" : "default"') && clientJs.includes('displayMode: modeEl') ? 'OK   ' : 'MISS ') + '前端显示模式默认回退 default');

// 通知样式：默认右上角 Toast / 岛型顶部居中胶囊（小米超级岛摘要态 + HIG 功能层）
console.log((html.includes('data-notification-style="default"') && html.includes('id="notificationStyleSeg"') && html.includes('name="notificationStyle"') && html.includes('value="island"') && html.includes('id="notifyPreviewBtn"') && html.includes('<h4>通知样式</h4>') ? 'OK   ' : 'MISS ') + '页面根元素带 data-notification-style，外观面板有「通知样式」分段控件与「预览通知」按钮');
console.log((clientJs.includes('root.setAttribute("data-notification-style"') && clientJs.includes('document.documentElement.getAttribute("data-notification-style") === "island"') && clientJs.includes('function showIslandToast') && clientJs.includes('function toastIconKind') && clientJs.includes('notificationStyle: nsEl && nsEl.value === "island" ? "island" : "default"') && clientJs.includes('notificationStyleSeg").addEventListener("change"') && clientJs.includes('notifyPreviewBtn").addEventListener("click"') && clientJs.includes('showToast("已上传", "success")') ? 'OK   ' : 'MISS ') + '★ 通知样式接通：root 属性、即时偏好保存、真实 Toast 分支、预览「已上传」与图标映射');
for (const marker of ['html[data-notification-style="island"] .toast-container{', 'html[data-notification-style="island"] .toast.island-toast,', 'html[data-notification-style="island"] .toast.island-toast.island-open{', 'html[data-notification-style="island"] .toast.island-toast.island-closing{', 'display:inline-grid;', 'grid-template-columns:28px minmax(0,0fr);', 'grid-template-columns:28px minmax(0,1fr);', 'border:1px solid rgba(255,255,255,.26);', 'backdrop-filter:blur(28px) saturate(185%) brightness(1.04);', 'width:max-content;', 'border-radius:8px;', '> .toast-icon{', '> .toast-msg{', '-webkit-line-clamp:2;', '@keyframes islandExit{']) {
  console.log((html.includes(marker) ? 'OK   ' : 'MISS ') + 'island-mode CSS: ' + marker.slice(0, 60));
}
const islandIconNoFill = html.includes('html[data-notification-style="island"] .toast.island-toast > .toast-icon{') &&
  html.includes('  background:transparent;\n  color:var(--accent);\n  box-shadow:none;\n  opacity:0;') &&
  html.includes('html[data-notification-style="island"] .toast.island-toast.error > .toast-icon,\nhtml[data-notification-style="island"] .toast.island-toast.bad > .toast-icon{\n  background:transparent;\n  color:#ff6b6b;') &&
  html.includes('html[data-notification-style="island"] .toast.island-toast.info > .toast-icon{\n  background:transparent;\n  color:#c9d1d9;') &&
  !html.includes('background:#e5484d;\n  color:#fff;') && !html.includes('background:#2b2e36;\n  color:#f1f3f5;');
console.log((islandIconNoFill ? 'OK   ' : 'FAIL ') + '★ 岛型通知图标无填充背景（transparent，直接以岛体为背景），保留类型色');
const oldIslandVisualsGone = !html.includes('background:linear-gradient(180deg,#1d1f26 0%,#090a0e 100%);') && !html.includes('box-shadow:0 14px 34px rgba(0,0,0,.48)') && !html.includes('background:linear-gradient(150deg,var(--accent-2) 0%,var(--accent) 72%);') && !html.includes('box-shadow:inset 0 1px 0 rgba(255,255,255,.35)') && !html.includes('@keyframes islandIn{') && !html.includes('@keyframes islandOut{') && !html.includes('@keyframes islandCollapse{');
const solidFallbacks = html.split('background:#111318;\n    border-color:rgba(255,255,255,.26);\n    -webkit-backdrop-filter:none;\n    backdrop-filter:none;').length - 1;
console.log((html.includes('border:1px solid rgba(255,255,255,.26);') && html.includes('background:rgba(20,24,34,.48);') && html.includes('-webkit-backdrop-filter:blur(28px) saturate(185%) brightness(1.04);') && html.includes('backdrop-filter:blur(28px) saturate(185%) brightness(1.04);') && html.includes('.toast.island-toast::before{') && html.includes('inset 0 1px 0 rgba(255,255,255,.34)') && html.includes('background:var(--accent);') && solidFallbacks >= 2 && (html.match(/\.toast\.island-toast::before\{display:none;\}/g) || []).length >= 3 && html.includes('border-color:rgba(255,255,255,.5);') && oldIslandVisualsGone ? 'OK   ' : 'MISS ') + '★ 岛型主体为通透液态玻璃（blur 28px / saturate 185% / 深色填充 .48 / 镜面高光反射层）；降低透明度、不支持 backdrop-filter 与高对比度均正确回退');
console.log((html.includes('grid-template-columns 440ms cubic-bezier(.22,1.14,.32,1)') && html.includes('transform 460ms cubic-bezier(.20,1.22,.32,1)') && html.includes('grid-template-columns:28px minmax(0,1fr);\n  column-gap:8px;\n  padding:7px 15px 7px 8px;') && html.includes('.toast.island-toast.island-closing{') && html.includes('@keyframes islandExit{') && html.includes('animation:islandExit 200ms cubic-bezier(.4,0,1,1) both;') && html.includes('transform:translateY(-10px) scale(.58,.72);') && html.includes('backdrop-filter 全程是常量、不参与动画') && html.includes('@keyframes islandIconSwap{') && html.includes('@keyframes islandMsgSwap{') ? 'OK   ' : 'MISS ') + '★ 小米超级岛流体展开与逆向收束：顶部小玻璃珠弹性落位舒展，收起先隐内容、缩回小胶囊再上提淡出，blur 不参与动画');
console.log((clientJs.includes('function clearToastForStyleSwitch') && clientJs.includes('var TOAST_ICON_PATHS = {') && clientJs.includes('var isNew = !toast;') && clientJs.includes('toast.className = "toast " + type + " island-toast island-open island-swap"') && clientJs.includes('toast.classList.remove("island-closing");') && clientJs.includes('toast.classList.add("island-open");') && clientJs.includes('toast.classList.add("island-closing");') && clientJs.includes('toast.classList.add("island-out");') && clientJs.includes('if (toast.parentNode) toast.remove();') && clientJs.includes('}, 220);') && clientJs.includes('}, 260);') && clientJs.includes('}, 3000);') ? 'OK   ' : 'MISS ') + '★ 岛型只保留一颗岛（原地更新不堆叠）、收起途中可中断拉回、3 秒后两阶段流体收束并在 480ms 内移除');
console.log((wsrc.includes('通知样式无效') && wsrc.includes('notificationStyle: notificationStyle') && wsrc.includes('notificationStyle: cur.notificationStyle') && wsrc.includes("notificationStyle: raw.notificationStyle === 'island' ? 'island' : 'default'") && wsrc.includes('body.notificationStyle === undefined') && wsrc.includes('site.notificationStyle === \'island\' ? \'island\' : \'default\'') ? 'OK   ' : 'MISS ') + '后端 notificationStyle：默认值 / 合法值校验 / 即时偏好 / 图标上传删除保留 / HTML 注入');

// 玻璃厚度滑块 + 即时生效 + 滚动到底不再露出纯色底
console.log((html.includes('id="glassThickness"') && html.includes('id="glassThicknessRow"') && html.includes('type="range"') && html.includes('玻璃厚度') ? 'OK   ' : 'MISS ') + '外观面板有玻璃厚度滑块（仅毛玻璃模式显示）');
console.log((html.includes('--glass-t:50;') && html.includes('--glass-d:calc(.35 + var(--glass-t,50) * .013)') && html.includes('--glass-blur-k:calc(.55 + var(--glass-t,50) * .009)') && html.includes('--glass-glow-k:calc(1 - max(0, var(--glass-t,50) - 50) * .008)') && html.includes('rgba(18,20,30,calc(.34 * var(--glass-d)))') && html.includes('rgba(255,255,255,calc(.035 * var(--glass-d)))') ? 'OK   ' : 'MISS ') + '玻璃厚度 → --glass-d / --glass-blur-k / --glass-glow-k 同时接通');
console.log((html.includes('backdrop-filter:blur(calc(34px * var(--glass-blur-k))) saturate(180%);') && html.includes('backdrop-filter:blur(calc(16px * var(--glass-blur-k))) saturate(150%);') ? 'OK   ' : 'MISS ') + '毛玻璃各层 blur 半径随厚度缩放（calc * --glass-blur-k）');
console.log((html.includes('html[data-display-mode="glass"] body{background:transparent;color:#f1f4f9;position:relative;z-index:0;}') && html.includes('html[data-display-mode="glass"] body::before{') && html.includes('position:fixed;') && html.includes('z-index:-1;') && !html.includes('background-attachment:fixed') ? 'OK   ' : 'MISS ') + '★ 玻璃背景光晕改为 fixed 伪元素（只合成一次；滚动到底不再露纯色底）');
console.log((html.includes('html[data-display-mode="glass"]{background:#0c0e15;}') && html.includes('.glass-range::-webkit-slider-thumb') && html.includes('.glass-thickness[hidden]{display:none;}') && !html.includes('.glass-range:focus-visible') && html.includes('.glass-thickness-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:10px;}') ? 'OK   ' : 'MISS ') + '厚度滑块：标签与滑块间距加大 / 无 focus 高亮框 + 回退时 html 背景实色');
console.log(((html.match(/html\[data-display-mode="glass"\] body::before\{display:none;\}/g) || []).length >= 3 ? 'OK   ' : 'MISS ') + '无障碍回退（降低透明度 / 不支持 backdrop-filter / 高对比）同时隐藏固定光晕层');
console.log((html.includes('@media (max-width:768px){\n  /* 缩小虚化半径') && html.includes('html[data-display-mode="glass"] .file-list-edge{display:none;}') && html.includes('html[data-display-mode="glass"] .file-row{animation:none;}') ? 'OK   ' : 'MISS ') + '★ 手机端毛玻璃降级：缩小虚化、隐藏表头边缘带、关闭行动画');
for (const marker of ['function queueGlassPrefsSave', '/api/admin/appearance/prefs', 'function syncGlassThicknessUI', '--glass-t', 'glassThickness: Math.max(0, Math.min(100, gt))', 'displayModeSeg").addEventListener("change"', 'glassThickness").addEventListener("change"']) {
  console.log((clientJs.includes(marker) ? 'OK   ' : 'MISS ') + 'instant-prefs JS: ' + marker.slice(0, 60));
}
console.log((wsrc.includes('function handleSaveAppearancePrefs') && wsrc.includes('function normalizeGlassThickness') && wsrc.includes("path === '/api/admin/appearance/prefs'") ? 'OK   ' : 'MISS ') + '即时偏好接口 + 玻璃厚度校验');

// 文件表头与文件行的接触面模糊（glass 模式的 scroll edge effect）
console.log((html.includes('.file-list-head{position:sticky;') && html.includes('.file-list-edge{display:none;}') ? 'OK   ' : 'MISS ') + '文件表头吸顶外层容器 + 默认模式隐藏边缘模糊带');
console.log((html.includes('html[data-display-mode="glass"] .file-list-edge{') && html.includes('mask-image:linear-gradient(to bottom,#000 0,rgba(0,0,0,.88) 32%') && html.includes('mask-composite:intersect') && html.includes('backdrop-filter:blur(calc(16px * var(--glass-blur-k))) saturate(150%);') ? 'OK   ' : 'MISS ') + '★ 毛玻璃模式表头下沿的纯虚化渐隐带（纵向×横向两端淡出）');
console.log((!html.includes('html[data-display-mode="glass"] .file-list-edge{\n  display:block;\n  position:absolute;\n  left:0;right:0;top:100%') && html.includes('top:calc(100% - 2px);\n  height:30px;') ? 'OK   ' : 'MISS ') + '模糊带去掉底色与圆角（不再露出自己的边角）');
console.log((clientJs.includes('file-list-head') && clientJs.includes('file-list-edge') && clientJs.includes('aria-hidden="true"') ? 'OK   ' : 'MISS ') + '表头与模糊带为同级节点（避免落在表头 backdrop root 内）');

// 登录成功过渡层也要是玻璃（用户截图里的「通行密钥登录成功」）
console.log((html.includes('html[data-display-mode="glass"] .login-card.login-success-on > :not(.login-success){visibility:hidden;}') && html.includes('html[data-display-mode="glass"] .login-success{background:transparent;border-radius:inherit;}') ? 'OK   ' : 'MISS ') + '★ 玻璃模式下 .login-success 不再用实色 #1c1c1c 盖住玻璃卡');
console.log((clientJs.includes('classList.add("login-success-on")') && clientJs.includes('classList.remove("login-success-on")') && clientJs.includes('getAttribute("data-display-mode") === "glass" ? "transparent" : "#131313"') ? 'OK   ' : 'MISS ') + '登录成功过渡 & 揭示动画：glass 下复用玻璃卡 / 不铺实色底');

// 存储源卡片：半透明 provider logo，S3 卡片不再显示 endpoint
console.log((clientJs.includes('var SRC_LOGO_PATHS') && clientJs.includes('function storageProviderInfo') && clientJs.includes('function storageProviderLogoSvg') && clientJs.includes('src-logo logo-') && clientJs.includes('cloudflarestorage.com') && clientJs.includes('amazonaws.com') && clientJs.includes('backblazeb2.com') && clientJs.includes('minio') ? 'OK   ' : 'MISS ') + '★ 存储源卡片按 endpoint 域名判定 Cloudflare/AWS/Backblaze/MinIO/通用 S3 并内联半透明 logo');
console.log((html.includes('.src-logo{position:absolute;right:12px;top:50%;') && html.includes('opacity:.2;pointer-events:none;') && html.includes('.src-item{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 62px 10px 12px;') ? 'OK   ' : 'MISS ') + '存储源卡片右侧留出 logo 位（编辑/删除左移，不撞 logo）');
console.log((!clientJs.includes('if (s.endpoint) bits.push(s.endpoint);') && clientJs.includes('if (s.bucket) bits.push(s.bucket);') ? 'OK   ' : 'MISS ') + '★ S3 存储源卡片不再显示 endpoint');

// 进度条：文案换字恢复两行垂直滚动 + 滚动边缘渐隐与 2px 运动模糊（无硬切边） + 数字逐位（个位先滚）
console.log((html.includes('.rolltext .rt-cur,.rolltext .rt-next{display:block;white-space:nowrap;transition:transform 260ms var(--ease-out);}') && html.includes('#storageLabel.rolling{') && html.includes('mask-image:linear-gradient(to bottom,transparent 0,#000 12%,#000 88%,transparent 100%);') && html.includes('@keyframes rollTextBlur{') && html.includes('45%{filter:blur(2px);}') && html.includes('#storageLabel.rolling .rt-cur,#storageLabel.rolling .rt-next{animation:rollTextBlur 260ms linear;will-change:transform;}') && !html.includes('.rolltext.rolling{overflow:visible;}') && !html.includes('.rolltext.rolling .rt-next{top:0;}') && clientJs.includes('if (el.id === "storageLabel") el.classList.add("rolling");') && clientJs.includes('next.style.transform = "translateY(-100%)";') && clientJs.includes('cur.style.transform = "translateY(-100%)";') && !clientJs.includes('var soft = el.id === "storageLabel";') && !clientJs.includes('scale(.88)') ? 'OK   ' : 'MISS ') + '★ 进度条标签换字恢复两行垂直滚动（旧字上移、新字下方顶入），滚动时容器上下渐隐 + 0→2px→0 运动模糊关键帧，不切硬边');
console.log((html.includes('.rolltext .d-col{') && html.includes('.rolltext .d-old,.rolltext .d-new{') && clientJs.includes('function rollDigits') && clientJs.includes('var DIGIT_ROLL_MS = 150') && clientJs.includes('var delay = fromRight * (DIGIT_ROLL_MS + DIGIT_ROLL_GAP)') && clientJs.includes('transition-delay:') ? 'OK   ' : 'MISS ') + '★ 百分比数字逐位滚动：个位先滚，十位再滚（延迟从右往左叠加）');
console.log((clientJs.includes('function beginMergeBar') && clientJs.includes('bar.classList.add("merging")') && clientJs.includes('rollText(document.getElementById("storageLabel"), "合并")') && clientJs.includes('function setMergePercent') && clientJs.includes('function endMergeBar') && html.includes('.storage-bar.merging #storageBarFill{background:var(--accent-2);}') ? 'OK   ' : 'MISS ') + '★ 打包时进度条标签「存储」滚为「合并」，完成后滚回存储');

// 首页多选 + ZIP 打包
console.log((clientJs.includes('class="file-select-cb"') && clientJs.includes('function syncFileSelectionUI') && clientJs.includes('function toggleSelectAllFiles') && html.includes('id="zipDownloadBtn"') && html.includes('id="selectAllFilesBtn"') && clientJs.includes('function zipSelectedFilesDownload') ? 'OK   ' : 'MISS ') + '★ 首页多选文件（行内复选框 + 全选）与批量 ZIP 打包下载');
console.log((clientJs.includes('window.JSZip') && clientJs.includes('loadScriptOnce(PREVIEW_LIBS.docx[0])') && clientJs.includes('zip.generateAsync({ type: "blob", compression: "STORE" }') && clientJs.includes('saveDownloadBlob(blob,') ? 'OK   ' : 'MISS ') + 'ZIP 打包复用 JSZip 懒加载并按文件逐个读取后生成 Blob 下载');
console.log((clientJs.includes('if (zipBusy) return;') && clientJs.includes('zipBusy = false;') && clientJs.includes('if (barMode === "merge")') ? 'OK   ' : 'MISS ') + '打包期间防重复 / 与上传下载互斥');
console.log((html.includes('input[type="checkbox"].file-select-cb,input[type="checkbox"].fu-cb{') && html.includes('input[type="checkbox"].file-select-cb::before,input[type="checkbox"].fu-cb::before{content:none;display:none;}') && html.includes('input[type="checkbox"].file-select-cb:checked,input[type="checkbox"].fu-cb:checked{background:var(--accent);') ? 'OK   ' : 'MISS ') + '新的文件选择框覆写全局 iOS 开关样式（保持方框勾选）');
console.log((html.includes('border-radius:50%;border:1.5px solid #737d8a') && html.includes('.file-select{display:inline-flex;align-items:center;justify-content:center;flex:none;width:18px;height:24px;margin:0;') && !html.includes('.file-select{display:inline-flex;align-items:center;justify-content:center;flex:none;width:22px;height:24px;margin:-2px 0 -2px -4px;') && html.includes('@media (min-width:769px){\n.file-actions .action-menu,\nhtml[data-display-mode="glass"] .file-actions .action-menu{\n  background:transparent;\n  border:0;') && html.includes('backdrop-filter:none;\n  padding:0;\n  margin:0;\n  gap:6px;') && html.includes('html[data-display-mode="glass"] .file-actions .action-menu > .btn-outline{\n  background:transparent;\n  border:0;') && !clientJs.includes('border-color:#4a3030') ? 'OK   ' : 'MISS ') + '★ 多选框改为圆形细描边并移出裁切区；桌面端下载/删除按 plain button 重做（去掉按钮框与外层菜单容器，≥769px 才生效、保留手机 ⋯ 菜单）');

// 文件夹上传：先进入勾选页，全选包括文件夹，保持相对路径
console.log((html.includes('id="folderUploadBtn"') && html.includes('id="folderInput" webkitdirectory multiple') && html.includes('id="folderUploadModal"') && html.includes('id="folderSelectAllBtn"') && html.includes('id="folderUploadList"') && html.includes('id="folderUploadConfirmBtn"') ? 'OK   ' : 'MISS ') + '★ 工具栏「上传文件夹」+ 文件夹内文件勾选页 + 全选按钮');
console.log((clientJs.includes('function chooseFolderUpload') && clientJs.includes('window.showDirectoryPicker') && clientJs.includes('function walkDirectoryHandle') && clientJs.includes('function openFolderUploadPicker') && clientJs.includes('function renderFolderUploadPicker') && clientJs.includes('function syncFolderUploadUI') && clientJs.includes('function onFolderUploadCheckChange') && clientJs.includes('function toggleFolderUploadSelectAll') && clientJs.includes('function confirmFolderUpload') && clientJs.includes('f.webkitRelativePath') && clientJs.includes('selDirs') ? 'OK   ' : 'MISS ') + '★ 文件夹上传目录树：Chrome/Edge 目录句柄可遍历空文件夹，勾选文件自动带上祖先文件夹，全选包括所有文件夹节点');
console.log((clientJs.includes('new File([f], chosenFiles[i].rel,') && clientJs.includes('formData.append("prefix", prefix)') && clientJs.includes('uploadFileMultipart(file, prefix)') && clientJs.includes('function uploadFiles(fileList, uploadPrefix)') && clientJs.includes('apiFetch("/api/mkdir"') && clientJs.includes('name: dp, prefix: dest') ? 'OK   ' : 'MISS ') + '★ 文件夹上传保留相对路径（克隆 File 名带目录），管理员先递归 mkdir 建出所选文件夹（含空文件夹）');

// 设备互传（WebRTC P2P 直传 + 可选 DO / D1 双信令）
for (const marker of ['id="transferBtn"', '.transfer-card{', '.transfer-code{', '.transfer-join input{', '.transfer-qr{', '.transfer-file-row{', '.transfer-status::before{', '.transfer-pick{', '.transfer-pair{', '.storage-bar.transferring #storageBarFill{', '@keyframes transferPulse{', 'html[data-display-mode="glass"] .transfer-join input,']) {
  console.log((html.includes(marker) ? 'OK   ' : 'MISS ') + 'transfer: html ' + marker.slice(0, 60));
}
for (const marker of ['function showTransferView', 'function transferCreateRoom', 'function transferJoinRoom', 'function transferStartRoom', 'function transferOpenWs', 'function transferStartPolling', 'function transferSignalSend', 'function transferNewPeer', 'function transferHandleSignal', 'function transferSetupChannel', 'function transferSendOne', 'function transferSendFiles', 'function transferOnChannelMessage', 'function transferCleanup', '"/api/transfer/room"', '"/api/transfer/ws?code="', 'X-Transfer-Token', 'new RTCPeerConnection', 'createDataChannel("transfer"', 'new RTCIceCandidate', 'bufferedAmountLowThreshold', 'bufferedamountlow', 'TRANSFER_CHUNK_SIZE = 16 * 1024', 'TRANSFER_MAX_FILE', 'getElementById("transferBtn").addEventListener', 'window.location.pathname === "/transfer"']) {
  console.log((clientJs.includes(marker) ? 'OK   ' : 'MISS ') + 'transfer: ' + marker.slice(0, 60));
}
console.log((clientJs.includes('window.location.hash.startsWith("#transfer")') && clientJs.includes('h.indexOf("#transfer") === 0') && clientJs.includes('!hash.startsWith("#file/") && !hash.startsWith("#share/") && !hash.startsWith("#request/") && !hash.startsWith("#transfer")') ? 'OK   ' : 'MISS ') + '★ 互传页是公开页（未登录可进）：checkAuth / showApp / 拖拽上传均正确识别 #transfer');
for (const marker of ['export class TransferRoom', 'acceptWebSocket', 'webSocketMessage', 'webSocketClose', 'export async function handleTransferCreate', 'export async function handleTransferJoin', 'export async function handleTransferSignal', 'export async function handleTransferPoll', 'export async function handleTransferWs', 'export function transferSignalingMode', 'export function normalizeTransferCode', "? 'do' : 'd1'", 'X-Transfer-Token', 'CREATE TABLE IF NOT EXISTS transfer_rooms', 'CREATE TABLE IF NOT EXISTS transfer_signals', 'TRANSFER_JOIN_MAX_FAILS', 'recordFail(env, [lockKey]', 'timingSafeEqualStr']) {
  console.log((wsrc.includes(marker) ? 'OK   ' : 'MISS ') + 'transfer: worker has ' + marker);
}
console.log((wsrc.includes('handleTransferCreate, handleTransferJoin, handleTransferSignal, handleTransferPoll, handleTransferWs, handleTransferPresence, handleTransferInvite') && wsrc.includes("from './transfer.js'") && wsrc.includes("export { TransferRoom } from './transfer.js'") && wsrc.includes('return await handleTransferCreate(request, env)') && wsrc.includes('return await handleTransferJoin(request, env, path)') && wsrc.includes('return await handleTransferPoll(request, env, path)') && wsrc.includes('return await handleTransferWs(request, env)') && wsrc.includes('return await handleTransferPresence(request, env)') && wsrc.includes('return await handleTransferInvite(request, env)') ? 'OK   ' : 'MISS ') + '★ 入口导出 TransferRoom（DO 类）并接入全部公开路由（全部 await）');

// 设备互传：附近设备自动发现（在场心跳 + 一键邀请）
for (const marker of ['id="transferNearby"', 'id="transferNearbyList"', 'id="transferDiscoverChk"', '.transfer-nearby{', '.transfer-or{', 'html[data-display-mode="glass"] .transfer-nearby{']) {
  console.log((html.includes(marker) ? 'OK   ' : 'MISS ') + 'transfer-nearby: html ' + marker.slice(0, 60));
}
for (const marker of ['function transferStartPresence', 'function transferStopPresence', 'function transferRenderNearbyPeers', 'function transferConnectNearby', 'function transferHandleNearbyInvite', 'function transferRandomId', 'function transferDeviceLabel', '"/api/transfer/presence"', '"/api/transfer/presence/invite"', 'transferStopPresence(true)', 'transferStopPresence(false)']) {
  console.log((clientJs.includes(marker) ? 'OK   ' : 'MISS ') + 'transfer-nearby: ' + marker.slice(0, 60));
}
for (const marker of ['export async function handleTransferPresence', 'export async function handleTransferInvite', 'export function transferNearbyKey', 'export function normalizeTransferPresenceId', 'CREATE TABLE IF NOT EXISTS transfer_presence', 'CREATE TABLE IF NOT EXISTS transfer_invites', 'DELETE FROM transfer_invites WHERE code = ?', 'TRANSFER_PRESENCE_TTL_MS', 'TRANSFER_INVITE_TTL_MS', 'return await handleTransferPresence(request, env)', 'return await handleTransferInvite(request, env)']) {
  console.log((wsrc.includes(marker) ? 'OK   ' : 'MISS ') + 'transfer-nearby: worker has ' + marker);
}

// 设备互传：UI 重构 / 附近配对隐藏传输码 / 自动保存 / 共用顶部进度条
console.log((clientJs.includes('var showPair = s.role === "host" && !s.viaNearby;') && clientJs.includes('transferStartRoom(res.room, true)') && clientJs.includes('transferJoinRoom(code, "", false, true)') && clientJs.includes('transferStartRoom(res.data, viaNearby)') && !clientJs.includes('transferCodeHint') ? 'OK   ' : 'MISS ') + '★ 附近一键连接（发起方/被邀请方）不显示传输码/链接/二维码；手动创建才显示配对面板；旧重复提示元素已移除');
console.log((clientJs.includes('function beginTransferBar') && clientJs.includes('function setTransferPercent') && clientJs.includes('function endTransferBar') && clientJs.includes('rollText(document.getElementById("storageLabel"), "传输")') && clientJs.includes('rollText(document.getElementById("storageLabel"), "存储")') && clientJs.includes('beginTransferBar()') && clientJs.includes('endTransferBar()') && clientJs.includes('transferBeginReceiveBar') && !html.includes('id="transferProgressFill"') ? 'OK   ' : 'MISS ') + '★ 互传进度共用顶部存储条：开始时「存储→传输」滚动、结束滚回「存储」；卡片内不再有第二条进度轨');
console.log((clientJs.includes('function transferHeroIcon') && clientJs.includes('function transferDeviceSvg') && clientJs.includes('function transferFileSvg') && clientJs.includes('function transferShieldSvg') && clientJs.includes('transfer-nearby-status') && clientJs.includes('transfer-activity') && clientJs.includes('transfer-received-note') ? 'OK   ' : 'MISS ') + '互传页重构：hero 图标 / 设备图标 / 文件图标 / 盾牌脚注 / 连接状态胶囊 / 活动文本');
console.log((clientJs.includes('try { a.click(); } catch (e) {}') && clientJs.includes('接收完成后会自动尝试保存') && clientJs.includes('a.setAttribute("download", name)') ? 'OK   ' : 'MISS ') + '★ 文件接收完成后自动尝试保存（download 链接点击），并保留「保存文件」按钮兜底');

// 批量小文件上传按大小拆批（避开 Workers 100MB 请求体上限）
for (const marker of ['function uploadSmallBatches', 'SMALL_BATCH_BYTES = 80 * 1024 * 1024', 'curBytes + size > SMALL_BATCH_BYTES', 'uploadSmallBatches(batches, dest)', 'if (cur.length === 0 && size > SMALL_BATCH_BYTES) { large.push(f); continue; }', '(uploadedBytes + e.loaded) / totalBytes * 100']) {
  console.log((clientJs.includes(marker) ? 'OK   ' : 'MISS ') + 'upload-batch: ' + marker.slice(0, 70));
}
console.log((!clientJs.includes('function uploadSmallFiles(') && clientJs.includes('THRESHOLD = 95') ? 'OK   ' : 'MISS ') + '★ 小文件不再一次性塞进单个 FormData：旧的 uploadSmallFiles 已由 uploadSmallBatches 取代');
// 我的分享弹窗 + 浏览 / 下载统计
for (const marker of ['id="mySharesBtn"', 'id="mySharesModal"', 'id="mySharesList"', 'id="mySharesCloseBtn"', '.share-manage-modal{', '.share-badge.active{', '.share-badge.expired{']) {
  console.log((html.includes(marker) ? 'OK   ' : 'MISS ') + 'my-shares: html ' + marker.slice(0, 50));
}
for (const marker of ['function showMySharesModal', 'function hideMySharesModal', 'function loadMyShares', 'function renderMyShares', 'function copyShareUrl', 'function deleteMyShare', 'data-sharecopy', 'data-sharedelete', 'mySharesBtn.style.display = "inline-flex"', '/api/shares', 'share-manage-table']) {
  console.log((clientJs.includes(marker) ? 'OK   ' : 'MISS ') + 'my-shares: ' + marker.slice(0, 60));
}
for (const marker of ['bumpShareStat', 'views INTEGER NOT NULL DEFAULT 0', 'downloads INTEGER NOT NULL DEFAULT 0', "d1EnsureColumn(database, 'shares', 'views'", "d1EnsureColumn(database, 'shares', 'downloads'", 'hasPasscode: !!r.passcode_hash', 'views: Number(r.views) || 0', 'downloads: Number(r.downloads) || 0', "bumpShareStat(env, shareId, 'views')", "bumpShareStat(env, shareId, 'downloads')"]) {
  console.log((wsrc.includes(marker) ? 'OK   ' : 'MISS ') + 'my-shares: worker has ' + marker.slice(0, 60));
}

// ---------- 汇总 ----------
console.log = rawLog;
if (missCount || failCount) {
  rawLog('\n!!! 前端静态断言存在失败项：' + missCount + ' MISS / ' + failCount + ' FAIL');
  process.exitCode = 1;
} else {
  rawLog('\n=== 前端静态断言全部通过 ===');
}
