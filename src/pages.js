// Fireank Drive — 前端页面生成：block / servePage / buildHtml / buildCss / buildBodyHtml / buildClientJs
// 模块约定见 AGENTS.md；入口是 src/index.js。

import { BUILD } from './util.js';
import { DEFAULT_LOGO_SVG, escapeHtmlServer, lightenHex, darkenHex, accentRgb, loadAppearance } from './appearance.js';

// ============ 前端页面 ============

// 生成前端代码时用的模板包装器。前端源码不再写成一行行 'js += \'...\'，
// 而是一整块 String.raw：
//
//   js += block(String.raw`
// function foo() {
//   bar();
// }
// `);
//
// 约定：**块内代码从第 0 列开始写**（不要缩进），这样源码里看到的就是生成出来的东西；
// block 只做两件事——去掉紧跟开引号的换行、去掉闭引号前的换行+缩进，再补一个尾换行。
// 只有「连续 ≥4 行纯字面量」才折成块；带变量插值的行和 1–3 行的短片段继续用 js += '...'，
// 免得为了 1 行内容包 3 行壳。
// 为什么不用 dedent 按最小缩进裁剪：块内代码本身可能整段有基准缩进（例如 HTML 片段），
// 按最小缩进裁会把那层基准缩进也吃掉，生成结果就不一致了。
// 约束：块内不能出现反引号和 ${（模板字面量语法），这类片段继续用普通拼接。
export function block(text) {
  const s = String(text).replace(/^\r?\n/, '').replace(/\r?\n[ \t]*$/, '');
  return s + '\n';
}

export let cachedPage = { key: '', html: '' };

export async function servePage(env) {
  const site = await loadAppearance(env);
  const iconUrl = '/favicon' + (site.icon ? '?v=' + encodeURIComponent(site.icon) : '');
  const logoHtml = site.icon
    ? '<img class="site-icon" src="' + iconUrl + '" alt="">'
    : DEFAULT_LOGO_SVG;
  const key = [site.accent, site.title, site.subtitle, site.icon, site.displayMode, site.glassThickness, site.notificationStyle].join('\u0000');
  if (!cachedPage.html || cachedPage.key !== key) {
    cachedPage = { key: key, html: buildHtml() };
  }
  // 外观变量在响应时注入（和 Turnstile 同一个套路），这样 HTML 本身仍可缓存
  let html = cachedPage.html
    .split('__SITE_ACCENT_2__').join(lightenHex(site.accent, 0.18))
    .split('__SITE_ACCENT_DARK__').join(darkenHex(site.accent, 0.14))
    .split('__SITE_ACCENT_RGB__').join(accentRgb(site.accent))
    .split('__SITE_ACCENT__').join(site.accent)
    .split('__SITE_ICON_URL__').join(iconUrl)
    .split('__SITE_LOGO__').join(logoHtml)
    .split('__SITE_TITLE__').join(escapeHtmlServer(site.title))
    .split('__SITE_SUBTITLE__').join(escapeHtmlServer(site.subtitle))
    .split('__DISPLAY_MODE__').join(site.displayMode === 'glass' ? 'glass' : 'default')
    .split('__GLASS_T__').join(String(site.glassThickness == null ? 50 : site.glassThickness))
    .split('__NOTIFICATION_STYLE__').join(site.notificationStyle === 'island' ? 'island' : 'default');
  const siteKey = (env && env.TURNSTILE_SITE_KEY) || '';
  if (siteKey) {
    html = html.split('__TURNSTILE_SITE_KEY__').join(siteKey);
  } else {
    html = html.replace(/<!--TSBEGIN-->[\s\S]*?<!--TSEND-->/, '');
  }
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      // no-cache：浏览器每次都向服务器确认，部署新版后立即生效（此前 max-age=3600 导致手机端最长 1 小时跑旧前端）
      'Cache-Control': 'no-cache'
    }
  });
}

export function buildHtml() {
  let h = '';
  h += '<!DOCTYPE html>\n';
  h += '<!-- build: ' + BUILD + ' -->\n';
  h += '<html lang="zh-CN" data-display-mode="__DISPLAY_MODE__" data-notification-style="__NOTIFICATION_STYLE__">\n';
  h += '<head>\n';
  h += '<meta charset="UTF-8">\n';
  h += '<meta name="viewport" content="width=device-width, initial-scale=1.0">\n';
  h += '<title>__SITE_TITLE__</title>\n';
  h += '<link rel="icon" href="__SITE_ICON_URL__">\n';
  h += '<style>\n';
  h += buildCss();
  h += '</style>\n';
  h += '</head>\n';
  h += '<body>\n';
  h += buildBodyHtml();
  h += '<script>\n';
  h += buildClientJs();
  h += '</script>\n';
  h += '</body>\n';
  h += '</html>';
  return h;
}

export function buildCss() {
  let c = '';

  // Reset & Base — Dark + Orange
  c += block(String.raw`
*{margin:0;padding:0;box-sizing:border-box;-webkit-tap-highlight-color:transparent;}
body{font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#131313;color:#e6e6e6;min-height:100vh;}
a{color:var(--accent);text-decoration:none;}
a:hover{color:var(--accent-2);text-decoration:underline;}
  `);
  // 交互控件禁用文本选中与系统长按菜单（-webkit-touch-callout），保证长按不选中文字
  c += '.file-row,.context-menu,.action-menu,.breadcrumb,.btn,.admin-tab{-webkit-user-select:none;-moz-user-select:none;user-select:none;-webkit-touch-callout:none;}\n';

  // Login page
  c += '.login-page{display:flex;align-items:center;justify-content:center;min-height:100vh;background:#131313;}\n';
  c += '.login-card{background:#1c1c1c;border:1px solid #2a2a2a;border-radius:8px;padding:48px 44px;width:400px;text-align:center;box-shadow:0 2px 6px rgba(0,0,0,.4),0 8px 32px rgba(0,0,0,.3);position:relative;}\n';
  // 登录成功态：铺满卡片、盖住表单，淡入 + 图标弹一下
  c += block(String.raw`
.login-success{position:absolute;inset:0;display:none;flex-direction:column;align-items:center;justify-content:center;background:#1c1c1c;border-radius:8px;gap:14px;padding:24px;}
.login-success.show{display:flex;animation:lsFade .22s ease-out;}
.login-success .ls-icon{color:#3fb950;animation:lsPop .35s cubic-bezier(.2,.9,.3,1.4);}
.login-success .ls-icon svg{display:block;}
.login-success .ls-text{font-size:16px;font-weight:600;color:#e6e6e6;}
.login-success .ls-countdown{font-size:13px;color:#8c8c8c;}
@keyframes lsFade{from{opacity:0;}to{opacity:1;}}
@keyframes lsPop{0%{transform:scale(.5);opacity:0;}60%{transform:scale(1.08);}100%{transform:scale(1);opacity:1;}}
.login-card .logo{font-size:22px;font-weight:600;color:#e6e6e6;margin-bottom:6px;display:flex;align-items:center;justify-content:center;gap:10px;}
.login-card .logo svg{width:28px;height:28px;fill:var(--accent);}
.login-card .logo .site-icon{width:28px;height:28px;border-radius:6px;object-fit:cover;flex:none;}
.login-card .subtitle{color:#8c8c8c;font-size:14px;margin-bottom:32px;}
.login-card input{width:100%;padding:10px 12px;background:#1c1c1c;border:1px solid #4a4a4a;border-radius:4px;color:#e6e6e6;font-size:14px;margin-bottom:16px;outline:none;transition:border-color .1s,box-shadow .1s;}
.login-card input::placeholder{color:#666;}
.login-card input:focus{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent);}
.login-card .btn{width:100%;padding:10px;font-size:15px;margin-top:8px;border-radius:4px;justify-content:center;}
.login-error{color:#f85149;font-size:13px;margin-top:14px;min-height:20px;}
  `);

  // Header
  c += block(String.raw`
.header{background:#181818;border-bottom:1px solid #2a2a2a;padding:0 24px;height:48px;display:flex;align-items:center;justify-content:space-between;position:sticky;top:0;z-index:100;box-shadow:0 1px 2px rgba(0,0,0,.2);}
.header-logo{font-size:16px;font-weight:600;color:#e6e6e6;display:flex;align-items:center;gap:10px;}
.header-logo svg{width:22px;height:22px;fill:var(--accent);}
.header-logo .site-icon{width:22px;height:22px;border-radius:5px;object-fit:cover;flex:none;}
.header-actions{display:flex;align-items:center;gap:12px;}
.header-user{font-size:13px;color:#8c8c8c;display:flex;align-items:center;gap:6px;}
.header-user .badge{display:inline-block;padding:1px 8px;border-radius:10px;font-size:11px;font-weight:600;white-space:nowrap;}
.badge-admin{background:var(--accent);color:#fff;}
.badge-user{background:#2a2a2a;color:#8c8c8c;}
  `);

  // Breadcrumb
  c += block(String.raw`
.breadcrumb{display:flex;align-items:center;gap:4px;flex-wrap:wrap;font-size:14px;}
.breadcrumb a{display:inline-flex;align-items:center;gap:5px;}
.breadcrumb a{color:var(--accent);padding:2px 6px;border-radius:4px;transition:all .1s;}
.breadcrumb a:hover{color:var(--accent-2);background:#252525;text-decoration:none;}
.breadcrumb .sep{color:#555;user-select:none;}
.breadcrumb .current{color:#e6e6e6;font-weight:600;}
  `);

  // Toolbar
  c += '.toolbar{display:flex;align-items:center;gap:10px;padding:12px 24px;border-bottom:1px solid #2a2a2a;flex-wrap:wrap;background:#181818;}\n';
  c += '.toolbar-left{display:flex;align-items:center;gap:10px;flex:1;}\n';
  c += '.toolbar-right{display:flex;align-items:center;gap:10px;}\n';
  // 吸顶区：header(48px) 之下的面包屑 + 操作栏一起固定
  c += block(String.raw`
.topstack{position:sticky;top:48px;z-index:90;background:#181818;border-bottom:1px solid #2a2a2a;box-shadow:0 1px 2px rgba(0,0,0,.2);}
.topstack .toolbar{border-bottom:none;}
.storage-bar{padding:8px 24px 10px;background:#181818;border-top:1px solid #2a2a2a;}
.storage-row{display:flex;align-items:center;gap:10px;font-size:12px;color:#8c8c8c;}
.storage-track{flex:1;min-width:0;background:#2a2a2a;border-radius:3px;height:6px;overflow:hidden;}
#storageBarFill{background:var(--accent);height:100%;width:0;border-radius:3px;transition:width 420ms var(--ease-out),background-color var(--dur-2);}
.storage-bar.uploading #storageBarFill{background:var(--accent-2);}
.storage-bar.downloading #storageBarFill{background:var(--accent-2);}
.storage-bar.merging #storageBarFill{background:var(--accent-2);}
.storage-bar.transferring #storageBarFill{background:var(--accent-2);}
/* 存储源选择器（只有接了 S3 才出现） */
.storage-src-wrap{flex:none;display:inline-flex;align-items:center;}
.storage-src-wrap .nsel{min-width:0;}
.storage-src-wrap .nsel-btn{padding:1px 7px;font-size:11px;line-height:1.6;border-radius:5px;gap:6px;background:#141414;}
.storage-src-wrap .nsel-chev{width:10px;height:10px;}
.storage-src-wrap .nsel-list{left:auto;right:0;min-width:110px;font-size:12px;}
.rolltext{display:inline-block;position:relative;overflow:hidden;height:1.5em;line-height:1.5em;vertical-align:middle;white-space:nowrap;}
/* 上传百分比：数字滚动，百分号固定在外面不参与动画 */
/* 数字和 % 包在同一个 flex 容器里，否则父级的 gap:10px 会在两者之间留一道缝 */
.storage-value{display:inline-flex;align-items:baseline;flex:none;}
.pct-sign{display:inline-block;margin-left:1px;vertical-align:middle;font-variant-numeric:tabular-nums;}
.rolltext .rt-cur,.rolltext .rt-next{display:block;white-space:nowrap;transition:transform 260ms var(--ease-out);}
.rolltext .rt-next{position:absolute;left:0;top:100%;}
/* 进度条标签换字：恢复最初的两行垂直滚动（旧字上移出、新字从下方顶入，容器 overflow:hidden 裁切）。
   滚动期间加两项优化：容器上下边缘做渐隐遮罩避免字形被硬切；模糊用 0→2px→0 的关键帧
   做运动柔化（旧版恒定 4px，2px 更克制、起落平滑，滚动结束即清晰）。遮罩和模糊只挂在
   滚动中的 #storageLabel，静止时完全移除。 */
#storageLabel.rolling{
  -webkit-mask-image:linear-gradient(to bottom,transparent 0,#000 12%,#000 88%,transparent 100%);
  mask-image:linear-gradient(to bottom,transparent 0,#000 12%,#000 88%,transparent 100%);
}
@keyframes rollTextBlur{
  0%{filter:blur(0);}
  45%{filter:blur(2px);}
  100%{filter:blur(0);}
}
#storageLabel.rolling .rt-cur,#storageLabel.rolling .rt-next{animation:rollTextBlur 260ms linear;will-change:transform;}
/* 百分比的逐位滚动：个位先滚，十位、百位依次延迟 */
.rolltext .d-col{display:inline-block;vertical-align:top;position:relative;overflow:hidden;height:1.5em;line-height:1.5em;font-variant-numeric:tabular-nums;}
.rolltext .d-old,.rolltext .d-new{display:block;height:1.5em;line-height:1.5em;transition:transform 150ms var(--ease-out);}
.rolltext .d-new{position:absolute;left:0;top:100%;}
.search-box{display:flex;align-items:center;gap:6px;background:#131313;border:1px solid #3a3a3a;border-radius:6px;padding:5px 8px;width:210px;transition:border-color .15s;}
.search-box:focus-within{border-color:var(--accent);}
.search-box>svg{flex-shrink:0;color:#8c8c8c;}
.search-box input{flex:1;min-width:0;background:transparent;border:none;outline:none;color:#e6e6e6;font-size:13px;padding:0;}
.search-box input::placeholder{color:#5f5f5f;}
.search-clear{background:none;border:none;color:#8c8c8c;cursor:pointer;font-size:16px;line-height:1;padding:0 1px;}
.search-clear:hover{color:#e6e6e6;}
.search-head{display:flex;align-items:center;gap:8px;padding:10px 12px;font-size:13px;color:#8c8c8c;border-bottom:1px solid #1e1e1e;}
.search-head strong{color:#e6e6e6;font-weight:600;}
.search-head .btn{margin-left:auto;}
.row-parent{font-size:11px;color:#5a6169;margin-left:6px;}
  `);

  // Buttons
  c += block(String.raw`
.btn{display:inline-flex;align-items:center;gap:6px;padding:6px 14px;border-radius:4px;font-size:14px;font-weight:400;cursor:pointer;border:1px solid transparent;transition:all .1s;white-space:nowrap;line-height:1.5;}
.btn:disabled{opacity:.5;cursor:not-allowed;}
.btn-primary{background:var(--accent);color:#fff;border-color:var(--accent);}
.btn-primary:hover:not(:disabled){background:var(--accent-dark);border-color:var(--accent-dark);}
.btn-danger{background:#da3633;color:#fff;border-color:#da3633;}
.btn-danger:hover:not(:disabled){background:#c53030;}
.btn-outline{background:transparent;color:#c9c9c9;border-color:#4a4a4a;}
.btn-outline:hover:not(:disabled){background:#252525;color:#e6e6e6;border-color:#666;}
.btn-sm{padding:3px 10px;font-size:12px;}
.btn-icon{padding:4px;min-width:28px;justify-content:center;}
  `);

  // File input wrapper
  c += '.upload-label{cursor:pointer;}\n';
  c += '.upload-label input[type=file]{display:none;}\n';

  // Drag & drop zone
  c += block(String.raw`
.drop-zone{border:2px dashed #4a4a4a;border-radius:8px;padding:32px;text-align:center;margin:0 24px 16px;transition:all .2s;display:none;background:#1c1c1c;position:relative;z-index:95;}
.drop-zone.active{border-color:var(--accent);background:rgba(var(--accent-rgb),.04);display:block;}
.drop-zone.dragover{border-color:var(--accent-2);background:rgba(var(--accent-rgb),.08);}
.drop-zone-text{color:#8c8c8c;font-size:14px;}
.drop-zone-text strong{color:var(--accent);}
  `);

  // Progress bar
  c += '.progress-bar{background:#2a2a2a;border-radius:2px;height:4px;margin-top:8px;overflow:hidden;}\n';
  c += '.progress-bar-fill{background:var(--accent);height:100%;width:0;transition:width .3s;border-radius:2px;}\n';
  c += '.upload-status{padding:12px 24px;font-size:13px;color:#8c8c8c;}\n';

  // File list
  c += block(String.raw`
.file-list{padding:0 24px 24px;}
.file-list-head{position:sticky;top:calc(48px + var(--topstack-h,120px));z-index:80;}
.file-list-header{display:grid;grid-template-columns:1fr 120px 90px 150px 110px;gap:12px;padding:8px 12px;font-size:11px;font-weight:600;color:#8c8c8c;border-bottom:1px solid #2a2a2a;background:#131313;}
.file-list-edge{display:none;}
.file-list-header>div:last-child{text-align:right;}
.file-list-header .file-size{font-size:inherit;}
.file-list-header .file-type{font-size:inherit;}
.file-row{display:grid;grid-template-columns:1fr 120px 90px 150px 110px;gap:12px;padding:8px 12px;align-items:center;border-bottom:1px solid #1e1e1e;transition:background .08s;border-radius:4px;}
.file-row:hover{background:#1c1c1c;}
.file-row.selected{background:#1f1a14;}
.file-name{display:flex;align-items:center;gap:10px;font-size:14px;overflow:hidden;}
.file-name .icon{flex-shrink:0;width:20px;height:20px;display:flex;align-items:center;justify-content:center;color:#7d8590;transition:color .1s;}
.file-row:hover .file-name .icon{color:#c9d1d9;}
.file-name .name-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.file-name a.name-text{color:#e6e6e6;cursor:pointer;}
.file-name a.name-text:hover{color:var(--accent);text-decoration:none;}
.file-size{font-size:13px;color:#8c8c8c;text-align:right;}
.file-type{font-size:12px;color:#8c8c8c;}
.file-date{font-size:13px;color:#8c8c8c;}
.file-actions{display:flex;gap:4px;justify-content:flex-end;position:relative;}
.file-actions .action-toggle{display:none;}
.file-actions .action-menu{display:flex;gap:4px;}
.file-actions .action-menu .m-only{display:none;}
  `);

  // Empty state
  c += block(String.raw`
.empty-state{text-align:center;padding:60px 20px;color:#555;}
.empty-state .empty-icon{margin-bottom:16px;color:#30363d;line-height:0;}
.empty-state p{font-size:16px;color:#e6e6e6;margin-bottom:8px;}
.empty-state .sub{font-size:13px;color:#555;}
  `);

  // Loading
  c += '.loading{text-align:center;padding:60px 20px;color:#8c8c8c;}\n';
  c += '.spinner{display:inline-block;width:28px;height:28px;border:2px solid #2a2a2a;border-top-color:var(--accent);border-radius:50%;animation:spin .7s linear infinite;}\n';
  c += '@keyframes spin{to{transform:rotate(360deg);}}\n';

  // Toast
  c += block(String.raw`
.toast-container{position:fixed;top:20px;right:20px;z-index:9999;display:flex;flex-direction:column;gap:8px;}
.toast{padding:12px 20px;border-radius:4px;font-size:14px;color:#fff;animation:slideIn .3s ease;box-shadow:0 4px 12px rgba(0,0,0,.3);max-width:380px;word-break:break-word;}
.toast.success{background:#2ea043;}
.toast.error{background:#da3633;}
.toast.info{background:var(--accent);}
@keyframes slideIn{from{transform:translateX(100%);opacity:0;}to{transform:translateX(0);opacity:1;}}
  `);

  // ===== 自定义下拉（统一替掉原生 select，见 buildClientJs 里的 upgradeSelect） =====
  c += block(String.raw`
.nsel{position:relative;display:inline-block;min-width:120px;max-width:100%;vertical-align:middle;}
.nsel-btn{width:100%;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;background:#131313;border:1px solid #4a4a4a;border-radius:6px;color:#e6e6e6;font-size:13px;font-family:inherit;line-height:1.4;cursor:pointer;text-align:left;transition:border-color var(--dur-2) var(--ease-out),background var(--dur-1),box-shadow var(--dur-2);}
.nsel-btn:hover{border-color:#5d5d5d;background:#161616;}
.nsel.open .nsel-btn{border-color:var(--accent);box-shadow:0 0 0 2px rgba(var(--accent-rgb),.16);}
.nsel-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nsel-chev{width:13px;height:13px;flex:none;color:#8b949e;transition:transform var(--dur-2) var(--ease-out);}
.nsel.open .nsel-chev{transform:rotate(180deg);}
.nsel-list{position:absolute;z-index:950;left:0;right:0;top:calc(100% + 6px);margin:0;padding:4px;list-style:none;background:#1c1c1c;border:1px solid #30363d;border-radius:8px;box-shadow:0 14px 34px rgba(0,0,0,.55);max-height:240px;overflow-y:auto;opacity:0;visibility:hidden;transform:translateY(-6px) scale(.985);transform-origin:top center;transition:opacity .14s var(--ease-out),transform .14s var(--ease-out),visibility .14s;}
.nsel.open .nsel-list{opacity:1;visibility:visible;transform:none;}
.nsel-list.drop-up{top:auto;bottom:calc(100% + 6px);transform-origin:bottom center;transform:translateY(6px) scale(.985);}
.nsel.open .nsel-list.drop-up{transform:none;}
.nsel-item{display:flex;align-items:center;gap:8px;padding:7px 9px;border-radius:6px;font-size:13px;color:#c9c9c9;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.nsel-item:hover,.nsel-item.hl{background:#262626;color:#e6e6e6;}
.nsel-item[aria-selected="true"]{color:#e6e6e6;font-weight:500;}
.nsel-item[aria-selected="true"]::after{content:"✓";margin-left:auto;color:var(--accent);font-size:12px;flex:none;}
.field .nsel{width:100%;}
.nsel-native{position:absolute !important;width:1px !important;height:1px !important;opacity:0 !important;pointer-events:none !important;margin:0 !important;}
  `);

  // Modal
  c += '.modal-overlay{position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:500;display:flex;align-items:center;justify-content:center;}\n';
  c += '.modal{background:#1c1c1c;border:1px solid #2a2a2a;border-radius:8px;padding:24px;min-width:360px;max-width:520px;box-shadow:0 8px 24px rgba(0,0,0,.4),0 2px 6px rgba(0,0,0,.3);max-height:80vh;overflow-y:auto;font-family:inherit;}\n';
  // 移动端：min-width:360px 会把弹窗撑出窄屏（表现为两侧贴边、内容被裁）。
  // 用 width:100% + max-width 让它在窄屏自适应，并给 overlay 留出边距。
  c += block(String.raw`
@media (max-width:600px){.modal-overlay{padding:16px;align-items:flex-start;}.modal{min-width:0;width:100%;max-width:100%;padding:18px;margin:auto 0;max-height:calc(100vh - 32px);box-sizing:border-box;}}
.modal h3{font-size:18px;font-weight:600;margin-bottom:12px;color:#e6e6e6;}
.modal p{font-size:14px;color:#8c8c8c;margin-bottom:20px;}
.modal-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:20px;}
.modal input{width:100%;padding:8px 10px;background:#131313;border:1px solid #4a4a4a;border-radius:4px;color:#e6e6e6;font-size:14px;outline:none;}
.modal input::placeholder{color:#555;}
.modal input:focus{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent);}
  `);

  // Admin user table
  c += block(String.raw`
.user-table{width:100%;border-collapse:collapse;margin-bottom:16px;}
.user-table th,.user-table td{padding:8px 10px;text-align:left;font-size:13px;border-bottom:1px solid #2a2a2a;white-space:nowrap;}
.user-table th{color:#8c8c8c;font-weight:600;font-size:12px;text-transform:uppercase;}
.user-table td{color:#e6e6e6;}
.user-table .empty-row{text-align:center;color:#555;padding:24px;}
  `);

// 我的分享弹窗
  c += block(String.raw`
.share-manage-modal{max-width:820px !important;}
.share-manage-list{max-height:58vh;overflow:auto;-webkit-overflow-scrolling:touch;}
.share-manage-table{margin-bottom:0;}
.share-manage-table td{vertical-align:middle;}
.share-manage-file{max-width:280px;}
.share-manage-name{font-size:13px;color:#e6e6e6;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:280px;}
.share-manage-sub{font-size:12px;color:#8b949e;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:280px;}
.share-manage-ops{white-space:nowrap;}
.share-badge{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11px;line-height:1.7;border:1px solid transparent;margin-right:4px;}
.share-badge.active{color:#3fb950;background:rgba(63,185,80,.12);border-color:rgba(63,185,80,.35);}
.share-badge.expired{color:#8b949e;background:rgba(139,148,158,.12);border-color:rgba(139,148,158,.3);}
.share-badge.pass{color:#d29922;background:rgba(210,153,34,.12);border-color:rgba(210,153,34,.35);}
.share-manage-empty{font-size:13px;color:#8c8c8c;text-align:center;padding:24px 12px;}
@media (max-width:600px){
  .share-manage-modal{padding:16px !important;}
  .share-manage-name,.share-manage-sub{max-width:180px;}
}
  `);

  // Responsive
  c += block(String.raw`
@media(max-width:768px){
.file-list-header,.file-row{grid-template-columns:1fr 70px 55px 36px;gap:6px;}
.file-date-header,.file-date{display:none;}
.header{padding:0 12px;}
.header-logo{font-size:13px;gap:4px;white-space:nowrap;overflow:hidden;}
.header-actions{gap:6px;}
.header-user{font-size:12px;}
.pk-btn-text{display:none;}
.toolbar{padding:10px 12px;gap:6px;}
.toolbar-right{flex-wrap:wrap;justify-content:flex-end;}
.search-box{width:auto;flex:1;min-width:104px;}
.storage-bar{padding:6px 12px 8px;}
.toolbar-left{gap:6px;flex-wrap:wrap;}
.fu-modal{width:100%;}
.fu-list{max-height:42vh;}
.file-list{padding:0 12px 12px;}
.login-card{width:90%;padding:32px 24px;}
.btn{padding:5px 10px;font-size:13px;}
.btn-icon{padding:7px;min-width:36px;}
.btn-icon svg{width:18px !important;height:18px !important;}
.file-actions .action-toggle{display:inline-flex;}
.file-actions .action-menu{display:flex;position:absolute;right:0;top:100%;margin-top:4px;background:#1c1c1c;border:1px solid #2a2a2a;border-radius:6px;padding:4px;z-index:100;box-shadow:0 4px 12px rgba(0,0,0,.4);flex-direction:column;gap:2px;min-width:90px;opacity:0;pointer-events:none;transform:translateY(-8px);transform-origin:top center;transition:opacity .15s,transform .15s;}
.file-actions .action-menu.open{opacity:1;pointer-events:auto;transform:translateY(0);}
  `);
  // 展开方向决定动画方向：
  //   向下展开 → 从上往下滑入（起始 -8px，即偏上）
  //   向上展开 → 从下往上滑入（起始 +8px，即偏下）
  // 收起时回到同一侧的起始值，动画方向与展开一致，不会闪出反向
  c += block(String.raw`
.file-actions .action-menu.drop-up{top:auto;bottom:100%;margin-top:0;margin-bottom:4px;transform:translateY(8px);transform-origin:bottom center;}
.file-actions .action-menu.open{transform:translateY(0);}
.file-actions .action-menu.drop-up.open{transform:translateY(0);}
.file-actions .action-menu .btn{justify-content:flex-start;width:100%;white-space:nowrap;gap:8px;}
.file-actions .action-menu .m-only{display:inline-flex;}
}
  `);

  // Context menu
  c += '.context-menu{position:fixed;background:#1c1c1c;border:1px solid #2a2a2a;border-radius:6px;padding:4px;z-index:1000;min-width:160px;box-shadow:0 4px 12px rgba(0,0,0,.4);display:none;}\n';
  c += '.context-menu .menu-item{padding:8px 12px;font-size:13px;color:#c9c9c9;cursor:pointer;border-radius:4px;display:flex;align-items:center;gap:8px;}\n';
  // 菜单项也可能是 <button>（预览用按钮以免开新标签），必须重置浏览器默认外观，
  // 否则会带上浅色底 + 立体边框 + 系统字体，在深色菜单上就是一块白影
  c += block(String.raw`
.context-menu button.menu-item{background:none;border:none;font-family:inherit;text-align:left;width:100%;}
.mi-icon{width:16px;height:16px;flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;}
.mi-icon svg{width:15px;height:15px;display:block;}
.context-menu .menu-item:hover{background:#252525;color:#e6e6e6;}
.context-menu .menu-item.danger:hover{background:#3a1c1c;color:#f85149;}
.context-menu .divider{height:1px;background:#2a2a2a;margin:4px 0;}
  `);

  // Admin tabs
  c += '.admin-tab{background:transparent;border:none;color:#8c8c8c;padding:8px 16px;font-size:14px;cursor:pointer;border-bottom:2px solid transparent;transition:all .1s;font-weight:400;}\n';
  c += '.admin-tab:hover{color:#e6e6e6;}\n';
  c += '.admin-tab.active{color:var(--accent);border-bottom-color:var(--accent);font-weight:600;}\n';

  // 设置面板（左分栏 + 卡片）
  c += block(String.raw`
.settings-panel{max-width:860px;width:94vw;max-height:88vh;padding:0;overflow:hidden;display:flex;flex-direction:column;}
.settings-head{display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid #21262d;flex:none;}
.settings-head h3{margin:0;font-size:15px;}
.settings-head-right{display:flex;align-items:center;gap:10px;}
.settings-close{width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;background:none;border:none;border-radius:6px;color:#8b949e;font-size:15px;line-height:1;cursor:pointer;font-family:inherit;transition:background var(--dur-1) var(--ease-out),color var(--dur-1);}
.settings-close:hover{background:#262626;color:#e6e6e6;}
.settings-body{display:flex;flex:1;min-height:0;}
.settings-nav{width:122px;flex:none;border-right:1px solid #21262d;background:#141414;padding:10px 8px;display:flex;flex-direction:column;gap:2px;}
.settings-nav-btn{text-align:left;background:none;border:none;color:#9d9d9d;font-size:13px;padding:8px 10px;border-radius:6px;cursor:pointer;font-family:inherit;transition:background .1s,color .1s;}
.settings-nav-btn:hover{background:#1e1e1e;color:#e6e6e6;}
.settings-nav-btn.active{background:#262626;color:#e6e6e6;font-weight:500;}
.settings-content{flex:1;overflow-y:auto;padding:16px 18px;}
.card{border:1px solid #21262d;border-radius:8px;background:#161616;padding:14px 16px;margin-bottom:12px;}
.card:last-child{margin-bottom:0;}
.card h4{margin:0 0 6px;font-size:13px;color:#e6e6e6;}
.card .hint{font-size:12px;color:#8b949e;line-height:1.7;margin:0 0 12px;}
.field{display:flex;flex-direction:column;gap:4px;margin-bottom:10px;flex:1;min-width:0;}
.field label{font-size:12px;color:#8b949e;}
.field-row{display:flex;gap:10px;}
.check-row{display:flex;align-items:center;gap:6px;font-size:12px;color:#9d9d9d;margin:4px 0 12px;cursor:pointer;}
.check-row input[type="checkbox"]{flex:none;margin:0 0 0 auto;padding:0;order:2;}
.field select{width:100%;padding:8px 10px;background:#131313;border:1px solid #4a4a4a;border-radius:4px;color:#e6e6e6;font-size:14px;outline:none;box-sizing:border-box;}
.btn-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.form-msg{font-size:12px;color:#8b949e;line-height:1.6;}
.form-msg.ok{color:#3fb950;}
.form-msg.bad{color:#f85149;}
.form-error{color:#f85149;font-size:12px;margin-left:8px;}
.kv-row{font-size:12px;color:#9d9d9d;line-height:1.9;}
.kv-row b{color:#e6e6e6;font-weight:500;}
.settings-scroll{max-height:420px;overflow-y:auto;}
@media (max-width:600px){.settings-body{flex-direction:column;}.settings-nav{width:auto;flex-direction:row;border-right:none;border-bottom:1px solid #21262d;overflow-x:auto;padding:8px;}.settings-nav-btn{white-space:nowrap;padding:6px 12px;}.field-row{flex-direction:column;gap:0;}.settings-content{padding:14px;}}
  `);

  // hidden utility
  c += '.hidden{display:none !important;}\n';
  c += '\n';
  // Detail view
  c += block(String.raw`
.detail-card{background:#1c1c1c;border:1px solid #2a2a2a;border-radius:8px;padding:24px;}
.detail-preview{text-align:center;margin-bottom:20px;max-height:400px;overflow:hidden;border-radius:6px;}
.detail-preview img,.detail-preview video{max-width:100%;max-height:400px;border-radius:6px;}
.doc-preview{max-height:520px;overflow-y:auto;background:#131313;border:1px solid #2a2a2a;border-radius:6px;}
.doc-preview h1,.doc-preview h2,.doc-preview h3,.doc-preview h4{color:#e6e6e6;margin:14px 0 8px;line-height:1.35;}
.doc-preview h1{font-size:20px;border-bottom:1px solid #2a2a2a;padding-bottom:6px;}
.doc-preview h2{font-size:17px;}
.doc-preview h3{font-size:15px;}
.doc-preview p{color:#c9d1d9;line-height:1.75;margin:8px 0;}
.doc-preview ul,.doc-preview ol{color:#c9d1d9;line-height:1.75;margin:8px 0 8px 22px;padding:0;}
.doc-preview li{margin:3px 0;}
.doc-preview code{background:#21262d;color:#e6e6e6;padding:1px 5px;border-radius:3px;font-family:ui-monospace,Consolas,monospace;font-size:12px;}
.doc-preview pre{background:#0d1117;border:1px solid #2a2a2a;border-radius:4px;padding:10px;overflow-x:auto;}
.doc-preview pre code{background:none;padding:0;}
.doc-preview blockquote{border-left:3px solid #30363d;margin:8px 0;padding:2px 12px;color:#8b949e;}
.doc-preview table{border-collapse:collapse;margin:10px 0;width:100%;font-size:13px;}
.doc-preview th,.doc-preview td{border:1px solid #30363d;padding:5px 9px;color:#c9d1d9;text-align:left;}
.doc-preview th{background:#1c2128;color:#e6e6e6;}
.doc-preview a{color:#58a6ff;text-decoration:none;}
.doc-preview a:hover{text-decoration:underline;}
.doc-preview hr{border:none;border-top:1px solid #2a2a2a;margin:14px 0;}
.doc-preview img{max-width:100%;border-radius:4px;}
  `);
  // HTML 预览：模式单选 + 源码块 + 运行沙箱
  c += block(String.raw`
.html-preview-modes{display:flex;gap:16px;margin-bottom:10px;font-size:13px;color:#c9c9c9;}
.html-preview-modes .pv-opt{display:inline-flex;align-items:center;gap:6px;cursor:pointer;user-select:none;}
.html-preview-modes input[type=radio]{accent-color:var(--accent);cursor:pointer;margin:0;}
.html-src{margin:0;padding:12px 14px;background:#0d1117;color:#c9d1d9;font-family:ui-monospace,Consolas,monospace;font-size:12.5px;line-height:1.6;white-space:pre;overflow:auto;border-radius:4px;}
.html-run-frame{width:100%;height:480px;border:0;background:#fff;border-radius:4px;}
.pdf-bar{display:flex;align-items:center;gap:8px;padding:6px 2px 10px;position:sticky;top:0;background:#131313;z-index:2;}
.pdf-btn{background:#21262d;border:1px solid #30363d;color:#e6e6e6;border-radius:4px;cursor:pointer;font-size:15px;line-height:1;padding:5px 10px;}
.pdf-btn:hover:not(:disabled){border-color:var(--accent);color:var(--accent);}
.pdf-btn:disabled{opacity:.35;cursor:default;}
.pdf-info{font-size:13px;color:#c9d1d9;display:inline-flex;align-items:center;gap:6px;}
.pdf-page-input{width:56px;padding:4px 6px;background:#0d1117;border:1px solid #30363d;border-radius:4px;color:#e6e6e6;font-size:13px;text-align:center;}
.pdf-spacer{flex:1;}
.pdf-zoom{font-size:12px;color:#8c8c8c;min-width:42px;text-align:center;}
.pdf-stage{display:flex;justify-content:center;padding:2px 0 6px;}
.pdf-canvas{display:block;border-radius:4px;background:#fff;max-width:none;}
.text-preview{max-height:520px;overflow:auto;background:#131313;border:1px solid #2a2a2a;border-radius:6px;padding:0;}
.text-src{margin:0;padding:12px 14px;background:#0d1117;color:#c9d1d9;font-family:ui-monospace,Consolas,monospace;font-size:12.5px;line-height:1.6;white-space:pre;overflow:auto;max-height:520px;tab-size:4;}
.text-src code{background:none;padding:0;color:inherit;font-family:inherit;font-size:inherit;}

/* ===== TXT 阅读器（全屏阅读模式）===== */
.txt-reader{position:fixed;inset:0;z-index:10000;display:flex;flex-direction:column;background:#131313;color:#c9c9c9;font-family:inherit;}
.txt-reader.hidden{display:none;}
.txt-reader[data-theme="light"]{background:#f7f5ef;color:#2b2a26;}
.txt-reader[data-theme="sepia"]{background:#f1e7cf;color:#3d3526;}
.txt-reader-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:8px 14px;border-bottom:1px solid #2a2a2a;background:#181818;flex:none;}
.txt-reader[data-theme="light"] .txt-reader-bar{background:#ebe8e0;border-color:#d5d0c4;}
.txt-reader[data-theme="sepia"] .txt-reader-bar{background:#e7dab8;border-color:#d5c79f;}
.txt-reader-title{font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:32vw;}
.txt-reader-spacer{flex:1 1 auto;}
.txt-reader-chapter{max-width:220px;padding:4px 6px;background:#131313;border:1px solid #4a4a4a;border-radius:4px;color:#e6e6e6;font-size:12px;font-family:inherit;outline:none;}
.txt-reader[data-theme="light"] .txt-reader-chapter{background:#fff;color:#2b2a26;border-color:#c9c3b4;}
.txt-reader[data-theme="sepia"] .txt-reader-chapter{background:#fbf3de;color:#3d3526;border-color:#c5b48b;}
.txt-reader-fontlabel{font-size:11px;color:#8b949e;min-width:30px;text-align:center;}
.txt-reader-btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;padding:4px 10px;border:1px solid #3a3a3a;border-radius:5px;background:transparent;color:inherit;font-size:12px;cursor:pointer;font-family:inherit;line-height:1.5;}
.txt-reader-btn:hover{background:rgba(255,255,255,.08);}
.txt-reader-btn:active{transform:scale(.96);}
.txt-reader-btn.on{border-color:var(--accent);color:var(--accent);}
.txt-reader[data-theme="light"] .txt-reader-btn{border-color:#c9c3b4;}
.txt-reader[data-theme="sepia"] .txt-reader-btn{border-color:#c5b48b;}
.txt-reader-scroll{flex:1 1 auto;overflow-y:auto;overscroll-behavior:contain;outline:none;}
.txt-reader-page{max-width:760px;margin:0 auto;padding:34px 24px 80px;box-sizing:border-box;}
.txt-reader-content{font-size:18px;line-height:1.9;letter-spacing:.01em;white-space:pre-wrap;word-wrap:break-word;}
.txt-reader-content .txt-chapter-title{font-size:1.06em;font-weight:600;margin:1.6em 0 .6em;line-height:1.5;}
.txt-reader-content .txt-chapter:first-child .txt-chapter-title{margin-top:0;}
.txt-reader-foot{flex:none;display:flex;align-items:center;gap:10px;padding:6px 16px;border-top:1px solid #2a2a2a;font-size:12px;color:#8b949e;}
.txt-reader[data-theme="light"] .txt-reader-foot{background:#ebe8e0;border-color:#d5d0c4;color:#6b6659;}
.txt-reader[data-theme="sepia"] .txt-reader-foot{background:#e7dab8;border-color:#d5c79f;color:#6e6249;}
.txt-reader-progress{flex:1 1 auto;height:3px;background:rgba(128,128,128,.25);border-radius:2px;overflow:hidden;}
.txt-reader-progress i{display:block;height:100%;width:0;background:var(--accent);transition:width .12s linear;}
@media (max-width:600px){
  .txt-reader-title{max-width:100%;flex-basis:100%;}
  .txt-reader-page{padding:22px 16px 60px;}
}
.lightbox{position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.94);display:flex;align-items:center;justify-content:center;flex-direction:column;overflow:hidden;}
.lightbox.hidden{display:none;}
.lightbox-top{position:absolute;top:0;left:0;right:0;display:flex;align-items:center;justify-content:space-between;padding:12px 16px;color:#e6e6e6;font-size:14px;z-index:2;pointer-events:none;}
.lightbox-top .lightbox-btn{pointer-events:auto;}
.lightbox-bar{position:absolute;bottom:16px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:10px;background:rgba(20,20,20,.85);padding:8px 14px;border-radius:24px;z-index:2;color:#e6e6e6;font-size:13px;white-space:nowrap;}
.lightbox-btn{background:none;border:none;color:#e6e6e6;font-size:16px;cursor:pointer;padding:4px 10px;border-radius:6px;}
.lightbox-btn:hover{background:rgba(255,255,255,.12);}
.lightbox-nav{position:absolute;top:50%;transform:translateY(-50%);background:none;border:none;color:#fff;font-size:42px;cursor:pointer;padding:10px 18px;z-index:2;opacity:.75;line-height:1;}
.lightbox-nav:hover{opacity:1;}
.lightbox-prev{left:8px;}
.lightbox-next{right:8px;}
#lightboxImg{max-width:86vw;max-height:78vh;transition:transform .15s ease;cursor:zoom-in;border-radius:4px;user-select:none;touch-action:none;-webkit-user-drag:none;}
#lightboxImg.zoomed{cursor:grab;}
#lightboxImg.dragging{cursor:grabbing;transition:none;}
.detail-info{display:grid;grid-template-columns:auto 1fr;gap:8px 20px;font-size:14px;margin-bottom:20px;}
.detail-info .label{color:#8c8c8c;}
.detail-info .value{color:#e6e6e6;word-break:break-all;}
/* 详情页元信息右侧的存储源标识：只显示服务类别（如 Cloudflare R2），不显示源名 / 桶 / endpoint */
.detail-facts{display:flex;align-items:flex-start;justify-content:space-between;gap:12px 20px;flex-wrap:wrap;margin-bottom:20px;}
.detail-facts .detail-info{margin-bottom:0;min-width:0;}
.detail-storage{display:inline-flex;flex-direction:column;gap:6px;flex:none;padding:10px 14px;border:1px solid #2a2a2a;border-radius:8px;background:rgba(255,255,255,.035);}
.detail-storage-label{font-size:12px;line-height:1.2;color:#8c8c8c;}
.detail-storage-value{display:inline-flex;align-items:center;gap:8px;font-size:14px;line-height:1.25;color:#e6e6e6;font-weight:500;white-space:nowrap;}
.detail-storage-logo{display:inline-flex;align-items:center;justify-content:center;flex:none;width:20px;height:20px;color:#c9c9c9;}
.detail-storage-logo svg{display:block;width:100%;height:100%;}
.share-section{border-top:1px solid #2a2a2a;padding-top:16px;margin-top:8px;}
.share-link-box{display:flex;gap:8px;align-items:center;margin-top:8px;}
.share-link-box input{flex:1;padding:8px 10px;background:#131313;border:1px solid #4a4a4a;border-radius:4px;color:#e6e6e6;font-size:13px;outline:none;}
.share-link-box input:focus{border-color:var(--accent);}
  `);

  // 移动文件：文件夹选择器
  c += block(String.raw`
.move-modal{max-width:520px;width:92vw;}
.move-path{display:flex;align-items:center;flex-wrap:wrap;gap:2px;font-size:12px;color:#8b949e;background:#131313;border:1px solid #2a2a2a;border-radius:6px;padding:7px 10px;margin-bottom:10px;max-height:76px;overflow-y:auto;}
.move-path a{color:var(--accent);text-decoration:none;padding:1px 3px;border-radius:3px;cursor:pointer;}
.move-path a:hover{background:#242424;}
.move-path a.current{color:#e6e6e6;pointer-events:none;}
.move-path .sep{color:#4a4a4a;}
.move-list{max-height:300px;min-height:120px;overflow-y:auto;border:1px solid #2a2a2a;border-radius:6px;background:#131313;}
.move-folder{display:flex;align-items:center;gap:8px;width:100%;padding:9px 12px;background:none;border:none;border-bottom:1px solid #1e1e1e;color:#c9c9c9;font-size:13px;font-family:inherit;text-align:left;cursor:pointer;transition:background var(--dur-1);}
.move-folder:last-child{border-bottom:none;}
.move-folder:hover{background:#1c1c1c;color:#e6e6e6;}
.move-folder:disabled{opacity:.4;cursor:not-allowed;}
.move-folder .icon{width:18px;height:18px;flex:none;color:#7d8590;display:inline-flex;align-items:center;justify-content:center;}
.move-folder .icon svg{width:18px;height:18px;}
.move-empty{padding:28px 12px;text-align:center;font-size:12px;color:#6e7681;}
.move-error{font-size:12px;color:#f85149;min-height:18px;margin-top:8px;}
/* 跨源投递弹窗：左边来源、右边选目标，说明由服务器直接搬运 */
.deliver-modal{max-width:520px;width:92vw;}
.deliver-file{margin:6px 0 14px;font-size:13px;color:#c9c9c9;word-break:break-all;}
.deliver-route{display:flex;align-items:center;gap:12px;padding:14px;border:1px solid #2a2a2a;border-radius:8px;background:#141414;margin-bottom:12px;}
.deliver-end{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px;}
.deliver-cap{font-size:12px;color:#8c8c8c;}
.deliver-from{font-size:14px;color:#e6e6e6;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.deliver-arrow{color:#8c8c8c;font-size:16px;flex:none;}
.deliver-end .nsel{width:100%;}
.deliver-end select{width:100%;}
.deliver-keep{margin-bottom:8px;}
.deliver-hint{margin-top:6px;}
@media (max-width:480px){.deliver-route{flex-direction:column;align-items:stretch;}.deliver-arrow{transform:rotate(90deg);align-self:center;}}
  `);

  // ===== 动效系统 =====
  // 原则（HIG motion.md）：动效只用来表达「状态变了 / 层级变了 / 谁引起的」，
  // 时长 120–340ms，只动 transform 与 opacity，并且整段尊重 prefers-reduced-motion。
  c += block(String.raw`
:root{--accent:__SITE_ACCENT__;--accent-2:__SITE_ACCENT_2__;--accent-dark:__SITE_ACCENT_DARK__;--accent-rgb:__SITE_ACCENT_RGB__;--glass-t:__GLASS_T__;}
:root{--ease-out:cubic-bezier(.22,1,.36,1);--ease-spring:cubic-bezier(.34,1.28,.64,1);--dur-1:120ms;--dur-2:200ms;--dur-3:340ms;}
@keyframes fadeIn{from{opacity:0;}to{opacity:1;}}
@keyframes fadeOut{to{opacity:0;}}
@keyframes popIn{from{opacity:0;transform:translateY(10px) scale(.97);}to{opacity:1;transform:none;}}
@keyframes popOut{to{opacity:0;transform:translateY(4px) scale(.99);}}
@keyframes fadeUp{from{opacity:0;transform:translateY(7px);}to{opacity:1;transform:none;}}
@keyframes rowIn{from{opacity:0;}to{opacity:1;}}
@keyframes toastIn{from{opacity:0;transform:translateY(-10px) scale(.96);}to{opacity:1;transform:none;}}
@keyframes toastOut{to{opacity:0;transform:translateY(-6px) scale(.98);}}
@keyframes shimmer{from{transform:translateX(-100%);}to{transform:translateX(100%);}}
@keyframes dropPulse{0%,100%{box-shadow:0 0 0 0 rgba(var(--accent-rgb),.30);}50%{box-shadow:0 0 0 7px rgba(var(--accent-rgb),0);}}

/* 弹窗：遮罩淡入 + 面板带回弹的升起 */
.modal-overlay{animation:fadeIn var(--dur-2) var(--ease-out) both;}
.modal,.settings-panel{animation:popIn var(--dur-3) var(--ease-spring) both;}
.modal-overlay.closing{animation:fadeOut 160ms var(--ease-out) both;pointer-events:none;}
.modal-overlay.closing .modal,.modal-overlay.closing .settings-panel{animation:popOut 160ms var(--ease-out) both;}

/* 设置面板：分栏切换 + 卡片依次入场 */
.pane-in{animation:fadeUp 260ms var(--ease-out) both;}
.card{animation:fadeUp 320ms var(--ease-out) both;animation-delay:calc(var(--i,0) * 45ms);}
/* 自定义下拉展开时，把宿主卡片抬到后面的卡片之上（.card 的入场动画自成层叠上下文，否则列表会被下一张盖住） */
.card.nsel-host-open{position:relative;z-index:6;}
.settings-nav-btn{transition:background var(--dur-2) var(--ease-out),color var(--dur-2),box-shadow var(--dur-2) var(--ease-out),transform var(--dur-1);}
.settings-nav-btn:active{transform:scale(.98);}
.settings-nav-btn.active{box-shadow:inset 2px 0 0 var(--accent);}

/* 文件列表：错峰淡入（只做透明度，不做位移——文件名/状态那一列不跟着滑动） */
.file-row{animation:rowIn 280ms var(--ease-out) both;animation-delay:calc(var(--i,0) * 16ms);transition:background-color 160ms var(--ease-out);position:relative;}
/* 行入场动画（fill:both）会给每行建立层叠上下文，⋯ 菜单展开时会被下一行盖住
   （手机上看起来是菜单半透明、行里的文字透出来）。展开时把当前行抬到兄弟行之上。 */
.file-row.menu-open{z-index:5;}

/* ===== 玻璃材质（高斯模糊，2026-12）===== */
/* 用在「浮于内容之上的功能层」：遮罩、弹窗/设置面板、吸顶头部、菜单、toast、提示、PDF 工具条、灯箱工具条 */
.modal-overlay{background:rgba(0,0,0,.45);backdrop-filter:blur(18px) saturate(120%);-webkit-backdrop-filter:blur(18px) saturate(120%);}
.modal,.settings-panel{background:rgba(30,30,30,.86);backdrop-filter:blur(24px) saturate(140%);-webkit-backdrop-filter:blur(24px) saturate(140%);border-color:rgba(255,255,255,.08);}
.header{background:rgba(24,24,24,.78);backdrop-filter:blur(16px) saturate(140%);-webkit-backdrop-filter:blur(16px) saturate(140%);}
.topstack{background:rgba(24,24,24,.78);backdrop-filter:blur(16px) saturate(140%);-webkit-backdrop-filter:blur(16px) saturate(140%);}
.context-menu,.file-actions .action-menu,.nsel-list{background:rgba(28,28,28,.86);backdrop-filter:blur(20px) saturate(140%);-webkit-backdrop-filter:blur(20px) saturate(140%);}
.toast{background:rgba(40,40,40,.82);backdrop-filter:blur(16px) saturate(140%);-webkit-backdrop-filter:blur(16px) saturate(140%);}
.toast.success{background:rgba(46,160,67,.86);}
.toast.error{background:rgba(218,54,51,.86);}
.toast.info{background:rgba(var(--accent-rgb),.86);}
.pdf-bar{background:rgba(19,19,19,.78);backdrop-filter:blur(14px) saturate(140%);-webkit-backdrop-filter:blur(14px) saturate(140%);}
.pdf-btn{background:rgba(33,38,45,.78);}
.lightbox-bar{backdrop-filter:blur(16px) saturate(130%);-webkit-backdrop-filter:blur(16px) saturate(130%);}
@supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px))){
  .modal-overlay{background:rgba(0,0,0,.66);}
  .modal,.settings-panel,.context-menu,.file-actions .action-menu,.nsel-list,.pdf-bar{background:#1c1c1c;}
  .header,.topstack{background:#181818;}
  .toast{background:#282828;}
  .toast.success{background:#2ea043;}
  .toast.error{background:#da3633;}
  .toast.info{background:var(--accent);}
}
@media (prefers-reduced-transparency:reduce){
  .modal-overlay,.modal,.settings-panel,.header,.topstack,.context-menu,.file-actions .action-menu,.nsel-list,.toast,.drop-hint-inner,.drop-hint,.pdf-bar,.lightbox-bar{backdrop-filter:none;-webkit-backdrop-filter:none;}
  .modal,.context-menu,.file-actions .action-menu,.nsel-list,.pdf-bar{background:#1c1c1c;}
  .settings-panel{background:#1a1a1a;}
  .header,.topstack{background:#181818;}
  .toast{background:#282828;}
  .toast.success{background:#2ea043;}
  .toast.error{background:#da3633;}
  .toast.info{background:var(--accent);}
}

/* 按钮：按下有回弹，主按钮悬停浮起一点阴影 */
.btn{transition:transform var(--dur-1) var(--ease-out),background var(--dur-1),border-color var(--dur-1),color var(--dur-1),box-shadow var(--dur-2);}
.btn:active:not(:disabled){transform:scale(.97);}
.btn-primary:hover:not(:disabled){box-shadow:0 4px 14px rgba(var(--accent-rgb),.28);}
.btn-outline:hover:not(:disabled){box-shadow:0 2px 10px rgba(0,0,0,.35);}

/* 上传进度：条本身的宽度补间 + 一道流动高光 */
.progress-bar-fill{transition:width 320ms var(--ease-out);position:relative;overflow:hidden;}
.progress-bar-fill::after{content:"";position:absolute;inset:0;background:linear-gradient(90deg,transparent,rgba(255,255,255,.42),transparent);animation:shimmer 1.3s linear infinite;}

/* 右键菜单 / 下拉菜单：从触发点缩放出现 */
.context-menu{animation:popIn 140ms var(--ease-out) both;transform-origin:top right;}
/* 只给展开态加动画：给未展开的菜单加 animation 时，fill-mode:both 的终态会盖掉
   .action-menu{opacity:0}，手机上整个菜单会一直显示（桌面是行内按钮，所以看不出来） */
.file-actions .action-menu.open{animation:popIn 140ms var(--ease-out);}

/* Toast：滑入，消失前先滑出 */
.toast{animation:toastIn 260ms var(--ease-spring) both;}
.toast.leaving{animation:toastOut 180ms var(--ease-out) both;}

/* 拖拽上传：边框呼吸提示 */
.drop-zone.dragover{animation:dropPulse 1.2s ease-in-out infinite;}

/* 文件夹切换：整页离场 → 换内容 → 入场 */
@keyframes pageOut{to{opacity:0;transform:translateY(-6px);}}
@keyframes pageIn{from{opacity:0;transform:translateY(8px);}to{opacity:1;transform:none;}}
.page-leave{animation:pageOut 120ms var(--ease-out) both;pointer-events:none;}
.page-enter{animation:pageIn 260ms var(--ease-out) both;}

/* 拖拽落点：全窗口遮罩，告诉用户「松手会落在哪个目录」 */
.drop-hint{position:fixed;inset:0;z-index:900;display:flex;align-items:center;justify-content:center;
  background:rgba(0,0,0,.45);backdrop-filter:blur(18px) saturate(120%);-webkit-backdrop-filter:blur(18px) saturate(120%);
  opacity:0;visibility:hidden;transition:opacity var(--dur-2) var(--ease-out);pointer-events:none;}
.drop-hint.show{opacity:1;visibility:visible;}
.drop-hint-inner{min-width:340px;max-width:80vw;padding:28px 32px;border:2px dashed var(--accent);border-radius:14px;
  background:rgba(28,28,28,.78);backdrop-filter:blur(24px) saturate(140%);-webkit-backdrop-filter:blur(24px) saturate(140%);text-align:center;box-shadow:0 18px 60px rgba(0,0,0,.55);
  animation:dropSnap 320ms var(--ease-spring) both;}
@keyframes dropSnap{from{transform:scale(.94);}60%{transform:scale(1.015);}to{transform:scale(1);}}
.drop-hint-icon{color:var(--accent);margin-bottom:10px;}
.drop-hint-title{font-size:15px;color:#e6e6e6;font-weight:600;}
.drop-hint-path{margin-top:6px;font-size:12px;color:#8b949e;font-family:ui-monospace,Consolas,monospace;word-break:break-all;}
.drop-hint-path b{color:var(--accent);font-weight:500;}

/* 登录成功后扩张的边框：跟着首页的裁剪窗口一起长大 */
.reveal-frame{position:fixed;z-index:3;pointer-events:none;display:none;box-sizing:border-box;
  border:1.5px solid rgba(var(--accent-rgb),.9);border-radius:10px;
  box-shadow:0 0 0 1px rgba(var(--accent-rgb),.25),0 0 28px rgba(var(--accent-rgb),.28);}

/* 设置面板：分栏内容高度不同时，面板高度过渡而不是跳变 */
.settings-panel{transition:height 280ms var(--ease-out);}
/* 把重排/重绘限制在各自的滚动容器里：切分栏时不让整块面板连带重排一遍 */
.settings-content,.settings-nav{contain:layout paint;}
/* 外观：主题色色块 */
.accent-swatches{display:flex;flex-wrap:wrap;gap:10px;}
.accent-dot{width:30px;height:30px;border-radius:50%;border:2px solid transparent;background:var(--dot);cursor:pointer;padding:0;
  transition:transform var(--dur-1) var(--ease-out),box-shadow var(--dur-2) var(--ease-out),border-color var(--dur-2);}
.accent-dot:hover{transform:scale(1.1);}
.accent-dot:active{transform:scale(.94);}
.accent-dot.on{border-color:#e6e6e6;box-shadow:0 0 0 2px rgba(255,255,255,.16);}
/* 高度动画期间不再关闭模糊：以前这里会在 .resizing 时把 backdrop-filter 关掉，
   结果每次切设置项都会掉模糊 320ms。模糊要全程保留。 */
/* 手机上不跑高度动画：屏小、GPU 弱，直接换高度反而更跟手；内容仍有淡入 */
@media (max-width:600px){.settings-panel{transition:none;}}

/* 键盘焦点：统一可见的焦点环（鼠标点击不显示） */
:focus-visible{outline:2px solid var(--accent);outline-offset:2px;}

/* 存储源列表（设置 → 存储）：flex-wrap 自适应窄屏，不需要额外的媒体查询 */
.src-list{display:flex;flex-direction:column;gap:8px;margin-top:10px;}
.src-item{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 62px 10px 12px;border:1px solid #2a2a2a;border-radius:6px;background:#141414;position:relative;overflow:hidden;}
.src-item>.src-check,.src-item>.src-main,.src-item>.src-actions{position:relative;z-index:1;}
.src-logo{position:absolute;right:12px;top:50%;z-index:0;width:38px;height:38px;transform:translateY(-50%);display:flex;align-items:center;justify-content:center;opacity:.2;pointer-events:none;}
.src-logo svg{display:block;width:100%;height:100%;}
.src-logo.logo-cloudflare{color:#f38020;}
.src-logo.logo-aws{color:#ff9900;}
.src-logo.logo-backblaze{color:#e21e29;}
.src-logo.logo-minio{color:#e0475b;}
.src-logo.logo-s3{color:#cbd4e0;}
.src-item .src-main{flex:1;min-width:170px;}
.src-item .src-name{font-weight:600;color:#e6e6e6;display:flex;align-items:center;flex-wrap:wrap;gap:6px;}
.src-item .src-meta{font-size:12px;color:#8b949e;margin-top:3px;word-break:break-all;}
.src-item .src-actions{display:flex;gap:6px;flex-wrap:wrap;}
.src-badge{font-size:11px;font-weight:500;padding:1px 6px;border-radius:3px;background:#21262d;color:#8b949e;border:1px solid #30363d;}
.src-badge.on{background:var(--accent);color:#1a1a1a;border-color:var(--accent);}
.src-badge.bad{background:#3d1f1f;color:#f85149;border-color:#5a2a2a;}
.src-check{display:flex;align-items:center;gap:6px;font-size:12px;color:#c9d1d9;white-space:nowrap;}
.src-check input{order:2;cursor:pointer;}
.src-check input:disabled{cursor:not-allowed;opacity:.5;}
.src-empty{font-size:12px;color:#8b949e;padding:10px 0;}
/* WebDAV 设置：每个存储源一行链接输入 */
.wd-path-list{display:flex;flex-direction:column;gap:8px;margin-top:10px;}
.wd-path-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 10px;border:1px solid #2a2a2a;border-radius:6px;background:#141414;}
.wd-path-name{font-size:13px;color:#e6e6e6;font-weight:500;min-width:110px;}
.wd-path-row input{flex:1;min-width:150px;padding:6px 8px;background:#131313;border:1px solid #4a4a4a;border-radius:4px;color:#e6e6e6;font-size:13px;font-family:ui-monospace,Consolas,monospace;outline:none;}
.wd-path-row input:focus{border-color:var(--accent);}
.wd-path-full{flex-basis:100%;font-size:11px;color:#8b949e;word-break:break-all;}

/* 对比度微调：原先的 #555 / #5f5f5f 在深色底上低于 4.5:1 */
.modal input::placeholder{color:#808080;}
.search-box input::placeholder{color:#8a8a8a;}

/* ===== 开关 switch（布尔设置全局统一自绘）===== */
/* HIG toggles.md：开关表达即时生效的开/关，状态靠滑块位置 + 轨道颜色双通道。
   轨道 38×22（圆角 11）；关 #4a4a4d、开 var(--accent)；滑块 18×18 白圆，选中右移 16px；
   ::before 把命中区扩到 46×30；按住时滑块略拉长（iOS 的手感），松开弹回。 */
input[type="checkbox"]{
  -webkit-appearance:none;appearance:none;
  position:relative;flex:none;
  width:38px;height:22px;box-sizing:border-box;
  margin:0;padding:0;
  border:none;border-radius:11px;
  background:#4a4a4d;cursor:pointer;vertical-align:middle;
  transition:background-color var(--dur-2) var(--ease-out),filter var(--dur-2) var(--ease-out);
}
input[type="checkbox"]::before{content:"";position:absolute;inset:-4px;}
input[type="checkbox"]::after{content:"";position:absolute;left:2px;top:2px;width:18px;height:18px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.35),0 0 0 .5px rgba(0,0,0,.18);transition:transform var(--dur-2) var(--ease-out),width var(--dur-2) var(--ease-out);}
input[type="checkbox"]:checked{background:var(--accent);}
input[type="checkbox"]:checked::after{transform:translateX(16px);}
input[type="checkbox"]:hover:not(:disabled){background:#5a5a5e;}
input[type="checkbox"]:checked:hover:not(:disabled){background:var(--accent);filter:brightness(1.08);}
input[type="checkbox"]:active:not(:disabled)::after{width:20px;}
input[type="checkbox"]:checked:active:not(:disabled)::after{transform:translateX(14px);}
input[type="checkbox"]:disabled{opacity:.45;cursor:not-allowed;}

@media (prefers-reduced-motion:reduce){
  *,*::before,*::after{animation-duration:.001ms !important;animation-delay:0ms !important;animation-iteration-count:1 !important;transition-duration:.001ms !important;}
}
  `);

  // 文件多选 / 批量打包 / 文件夹上传选择页
  c += block(String.raw`
.file-select{display:inline-flex;align-items:center;justify-content:center;flex:none;width:18px;height:24px;margin:0;cursor:pointer;}
.file-select-gap{display:inline-block;flex:none;width:18px;height:24px;margin:0;}
input[type="checkbox"].file-select-cb,input[type="checkbox"].fu-cb{width:18px;height:18px;box-sizing:border-box;border-radius:50%;border:1.5px solid #737d8a;background:rgba(255,255,255,.035);position:relative;flex:none;margin:0;padding:0;cursor:pointer;vertical-align:middle;box-shadow:none;transition:background-color .15s,border-color .15s;}
input[type="checkbox"].file-select-cb::before,input[type="checkbox"].fu-cb::before{content:none;display:none;}
input[type="checkbox"].file-select-cb::after,input[type="checkbox"].fu-cb::after{content:"";position:absolute;left:4px;top:1px;width:4px;height:8px;border:solid #1a1612;border-width:0 2px 2px 0;border-radius:0;background:transparent;box-shadow:none;transform:rotate(45deg) scale(0);transition:transform .12s var(--ease-out);}
input[type="checkbox"].file-select-cb:checked,input[type="checkbox"].fu-cb:checked{background:var(--accent);border-color:var(--accent);}
input[type="checkbox"].file-select-cb:checked::after,input[type="checkbox"].fu-cb:checked::after{transform:rotate(45deg) scale(1);}
input[type="checkbox"].file-select-cb:hover:not(:disabled),input[type="checkbox"].fu-cb:hover:not(:disabled){background:rgba(255,255,255,.10);border-color:#a3adba;}
input[type="checkbox"].file-select-cb:checked:hover:not(:disabled),input[type="checkbox"].fu-cb:checked:hover:not(:disabled){background:var(--accent);filter:none;}
input[type="checkbox"].file-select-cb:active:not(:disabled)::after,input[type="checkbox"].fu-cb:active:not(:disabled)::after{width:4px;height:8px;left:4px;top:1px;}
input[type="checkbox"].file-select-cb:disabled,input[type="checkbox"].fu-cb:disabled{opacity:.5;cursor:not-allowed;}
.fu-modal{width:560px;max-width:100%;}
.fu-summary{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:10px;}
.fu-dest{font-size:12px;color:#8b949e;word-break:break-all;}
.fu-count{font-size:12px;color:#c9d1d9;white-space:nowrap;}
.fu-tools{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:8px;}
.fu-hint{font-size:12px;color:#8b949e;}
.fu-list{border:1px solid rgba(255,255,255,.10);border-radius:6px;background:rgba(0,0,0,.16);max-height:min(46vh,380px);overflow:auto;padding:4px 0;}
.fu-row{display:flex;align-items:center;gap:8px;padding:6px 12px;min-height:30px;box-sizing:border-box;font-size:13px;color:#d6dde6;}
.fu-row:hover{background:rgba(255,255,255,.045);}
.fu-row .fu-ico{flex:none;width:18px;height:18px;display:inline-flex;align-items:center;justify-content:center;color:#8b949e;}
.fu-row .fu-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.fu-row.fu-dir .fu-name{color:#e6e6e6;font-weight:500;}
.fu-row .fu-size{font-size:11px;color:#8b949e;flex:none;}
.fu-empty{font-size:13px;color:#8b949e;padding:18px 12px;text-align:center;}
  `);

  // ===== 设备互传（P2P）：WebRTC 直传页面样式 =====
  c += block(String.raw`
/* 设备互传：按 apple-design skill 重排——层级（标题/分组/主要动作）、分组留白、44px 触达高度、系统色语义 */
.transfer-card{max-width:600px;margin:0 auto;padding:30px 30px 24px;border-radius:16px;border-color:#2b2b2f;box-shadow:0 24px 64px rgba(0,0,0,.32);}
.transfer-hero{display:flex;align-items:flex-start;gap:14px;}
.transfer-hero-icon{flex:none;width:44px;height:44px;border-radius:12px;display:flex;align-items:center;justify-content:center;background:rgba(var(--accent-rgb),.14);color:var(--accent);}
.transfer-hero-text{min-width:0;flex:1;}
.transfer-title{font-size:22px;font-weight:650;letter-spacing:-.2px;color:#f5f5f7;line-height:1.3;margin:0;}
.transfer-desc{font-size:13px;color:#9b9ba1;line-height:1.65;margin-top:4px;}
.transfer-section-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:8px;}
.transfer-section-title{font-size:13px;font-weight:600;color:#d7d7dc;}
.transfer-section-sub{font-size:12px;color:#8a8a90;font-weight:400;}
.transfer-nearby{margin-top:22px;padding:16px;border:1px solid #2b2b2f;border-radius:14px;background:rgba(255,255,255,.025);}
.transfer-nearby-status{display:flex;align-items:center;gap:8px;font-size:13px;color:#a7a7ae;line-height:1.5;}
.transfer-radar{flex:none;width:8px;height:8px;border-radius:50%;background:var(--accent);animation:transferPulse 1.8s ease-out infinite;}
@keyframes transferPulse{0%{box-shadow:0 0 0 0 rgba(var(--accent-rgb),.45);}70%{box-shadow:0 0 0 8px rgba(var(--accent-rgb),0);}100%{box-shadow:0 0 0 0 rgba(var(--accent-rgb),0);}}
.transfer-nearby.has-peers .transfer-radar{display:none;}
.transfer-nearby-list{display:flex;flex-direction:column;margin-top:10px;border:1px solid #2b2b2f;border-radius:12px;background:#161618;overflow:hidden;}
.transfer-nearby-list:empty{display:none;}
.transfer-nearby-row{display:flex;align-items:center;gap:12px;padding:10px 12px;border-bottom:1px solid #252528;min-height:56px;}
.transfer-nearby-row:last-child{border-bottom:none;}
.transfer-device-icon{flex:none;width:36px;height:36px;border-radius:10px;display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,.055);color:#c9d1d9;}
.transfer-device-icon svg{width:18px;height:18px;}
.transfer-nearby-meta{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px;}
.transfer-nearby-name{font-size:14px;font-weight:550;color:#f0f0f2;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.transfer-nearby-sub{font-size:12px;color:#8a8a90;line-height:1.4;}
.transfer-nearby-row .btn{flex:none;min-height:34px;padding:6px 16px;border-radius:999px;font-size:13px;font-weight:600;}
.transfer-discover{margin-top:12px;padding-top:12px;border-top:1px solid #252528;font-size:12px;color:#9b9ba1;}
.transfer-or{display:flex;align-items:center;gap:12px;margin:22px 2px 16px;color:#77777d;font-size:12px;}
.transfer-or::before,.transfer-or::after{content:"";flex:1;height:1px;background:#2b2b2f;}
.transfer-entry{display:flex;flex-direction:column;gap:10px;}
.transfer-create-btn{width:100%;justify-content:center;min-height:44px;border-radius:10px;font-size:14px;font-weight:550;}
.transfer-create-btn svg{width:16px;height:16px;}
.transfer-join{display:flex;gap:8px;}
.transfer-join input{flex:1;min-width:0;min-height:44px;padding:10px 14px;background:#131315;border:1px solid #38383d;border-radius:10px;color:#f0f0f2;font-size:16px;letter-spacing:3px;text-align:center;text-transform:uppercase;outline:none;font-family:ui-monospace,"SF Mono",Consolas,monospace;transition:border-color .15s,box-shadow .15s;}
.transfer-join input::placeholder{color:#6e6e75;letter-spacing:0;text-transform:none;font-family:inherit;font-size:14px;}
.transfer-join input:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(var(--accent-rgb),.18);}
.transfer-join .btn{flex:none;min-height:44px;padding:0 20px;border-radius:10px;font-size:14px;font-weight:550;}
.transfer-hint{font-size:12px;color:#818188;line-height:1.65;margin-top:14px;}
.transfer-footnote{display:flex;align-items:flex-start;gap:8px;margin-top:18px;padding-top:14px;border-top:1px solid #26262a;font-size:12px;color:#7d7d84;line-height:1.55;}
.transfer-footnote svg{flex:none;width:14px;height:14px;margin-top:2px;opacity:.8;}
/* 房间页 */
.transfer-room-head{display:flex;align-items:center;justify-content:space-between;gap:12px;}
.transfer-room-title{display:flex;align-items:center;gap:10px;font-size:18px;font-weight:600;color:#f5f5f7;}
.transfer-room-title .transfer-hero-icon{width:36px;height:36px;border-radius:10px;}
.transfer-room-title .transfer-hero-icon svg{width:19px;height:19px;}
.transfer-leave-btn{flex:none;min-height:32px;padding:5px 12px;border-radius:999px;border:1px solid #38383d;background:transparent;color:#a7a7ae;font-size:12px;cursor:pointer;transition:background .15s,color .15s,border-color .15s;}
.transfer-leave-btn:hover{background:rgba(255,255,255,.06);color:#f0f0f2;}
.transfer-status{display:flex;align-items:center;justify-content:center;gap:8px;font-size:13px;color:#c9d1d9;margin:16px auto 4px;line-height:1.5;padding:8px 14px;border-radius:999px;background:rgba(255,255,255,.045);width:max-content;max-width:100%;text-align:center;}
.transfer-status::before{content:"";flex:none;width:7px;height:7px;border-radius:50%;background:#8a8a90;}
.transfer-status.ok{color:#d9dde3;background:rgba(63,185,80,.10);}
.transfer-status.ok::before{background:#3fb950;}
.transfer-status.bad{color:#ff9a94;background:rgba(248,81,73,.10);}
.transfer-status.bad::before{background:#f85149;}
.transfer-status:empty{display:none;}
.transfer-pair{margin-top:18px;padding:20px 16px 18px;border:1px solid #2b2b2f;border-radius:14px;background:rgba(255,255,255,.025);text-align:center;}
.transfer-pair.hidden{display:none;}
.transfer-pair-label{font-size:12px;color:#8a8a90;letter-spacing:.4px;}
.transfer-code{font-size:38px;font-weight:700;letter-spacing:9px;padding-left:9px;color:var(--accent);font-family:ui-monospace,"SF Mono",Consolas,monospace;line-height:1.2;margin-top:2px;user-select:all;}
.transfer-pair-hint{font-size:12px;color:#9b9ba1;line-height:1.6;margin-top:6px;}
.transfer-link-row{display:flex;align-items:center;justify-content:center;gap:8px;margin-top:12px;flex-wrap:wrap;}
.transfer-link-text{font-size:12px;color:#9b9ba1;word-break:break-all;max-width:100%;}
.transfer-link-row .btn{min-height:30px;padding:4px 12px;border-radius:999px;font-size:12px;}
.transfer-qr{display:flex;justify-content:center;margin-top:14px;}
.transfer-qr:empty{display:none;}
.transfer-qr img{display:block;border-radius:12px;padding:6px;background:#fff;}
.transfer-send{display:flex;flex-direction:column;gap:10px;margin-top:16px;}
.transfer-send.hidden{display:none;}
.transfer-pick{width:100%;justify-content:center;gap:8px;min-height:48px;padding:12px 16px;border-radius:12px;font-size:14px;font-weight:600;cursor:pointer;}
.transfer-pick svg{width:18px;height:18px;}
.transfer-pick.hidden{display:none;}
.transfer-activity{display:flex;align-items:center;gap:8px;font-size:12px;color:#9b9ba1;line-height:1.5;padding:0 2px;min-height:18px;}
.transfer-activity.hidden{display:none;}
.transfer-activity::before{content:"";flex:none;width:6px;height:6px;border-radius:50%;background:var(--accent);}
.transfer-activity-text{min-width:0;word-break:break-all;}
.transfer-received{margin-top:20px;border-top:1px solid #2a2a2e;padding-top:16px;}
.transfer-received.hidden{display:none;}
.transfer-received-note{font-size:12px;color:#818188;line-height:1.55;margin:2px 0 8px;}
.transfer-received-list{display:flex;flex-direction:column;}
.transfer-file-row{display:flex;align-items:center;gap:10px;padding:10px 0;border-bottom:1px solid #26262a;min-height:52px;}
.transfer-file-row:last-child{border-bottom:none;}
.transfer-file-icon{flex:none;width:32px;height:32px;border-radius:9px;display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,.05);color:#c9d1d9;}
.transfer-file-meta{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px;}
.transfer-received-name{font-size:13px;font-weight:500;color:#f0f0f2;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.transfer-received-size{font-size:12px;color:#8a8a90;}
.transfer-file-row a.btn{flex:none;display:inline-flex;align-items:center;justify-content:center;min-height:32px;padding:5px 12px;border-radius:999px;font-size:12px;text-decoration:none;}
@media (max-width:600px){
.transfer-card{padding:22px 16px 18px;}
.transfer-title{font-size:20px;}
.transfer-hero-icon{width:40px;height:40px;border-radius:11px;}
.transfer-nearby{padding:14px 12px;}
.transfer-nearby-row{padding:10px 4px;min-height:58px;}
.transfer-nearby-row .btn{min-height:40px;padding:8px 16px;}
.transfer-create-btn,.transfer-join .btn,.transfer-join input{min-height:46px;}
.transfer-pick{min-height:50px;}
.transfer-code{font-size:32px;letter-spacing:6px;padding-left:6px;}
.transfer-leave-btn{min-height:40px;padding:8px 14px;}
.transfer-file-row a.btn{min-height:40px;padding:8px 14px;}
}
  `);

  // ===== 显示模式：分段控件 + 毛玻璃模式 =====
  // 参考 apple-design skill（liquid-glass.md / materials.md / color.md / accessibility.md）：
  //  - Liquid Glass 本意只给「浮在内容之上的功能层」；这里是用户主动选的「显示模式」，
  //    所以内容层用更厚、更不透明的磨砂（保住 4.5:1 文字对比度），浮层才用薄玻璃 + backdrop blur。
  //  - 颜色克制：玻璃本身不染色，色彩来自背后的主题色光晕；只有主按钮/危险按钮保留强调色。
  //  - prefers-reduced-transparency / 不支持 backdrop-filter → 退回实色背景（见末尾回退块）。
  c += block(String.raw`

/* ===== 显示模式：分段控件（Segmented Control）===== */
.display-mode-seg{display:inline-flex;gap:2px;padding:2px;border-radius:9px;background:#111;border:1px solid #2a2a2a;}
.display-mode-seg .seg-opt{position:relative;display:block;cursor:pointer;}
.display-mode-seg input{position:absolute;inset:0;width:100%;height:100%;opacity:0;margin:0;cursor:pointer;}
.display-mode-seg .seg-opt span{display:block;padding:6px 14px;border-radius:7px;font-size:13px;color:#9d9d9d;white-space:nowrap;transition:background .15s var(--ease-out),color .15s var(--ease-out);}
.display-mode-seg .seg-opt:hover span{color:#e6e6e6;}
.display-mode-seg input:checked + span{background:#3a3a3d;color:#fff;box-shadow:0 1px 2px rgba(0,0,0,.4),inset 0 1px 0 rgba(255,255,255,.12);}
.display-mode-seg input:focus-visible + span{outline:2px solid var(--accent);outline-offset:2px;}

/* ===== 玻璃厚度滑块（仅毛玻璃模式显示）===== */
.glass-thickness{margin-top:14px;padding-top:12px;border-top:1px solid #252525;}
.glass-thickness[hidden]{display:none;}
.glass-thickness-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:10px;}
.glass-thickness-head label{font-size:13px;font-weight:600;color:#e6e6e6;cursor:pointer;}
.glass-thickness-val{font-size:12px;color:#8c8c8c;font-variant-numeric:tabular-nums;}
.glass-range{-webkit-appearance:none;appearance:none;display:block;width:100%;height:22px;margin:0;background:transparent;cursor:pointer;outline:none;--pct:50%;}
.glass-range::-webkit-slider-runnable-track{height:4px;border-radius:999px;background:linear-gradient(90deg,var(--accent) 0,var(--accent) var(--pct),#3a3a3d var(--pct),#3a3a3d 100%);}
.glass-range::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:18px;height:18px;margin-top:-7px;border-radius:50%;background:#f4f5f7;border:none;box-shadow:0 1px 4px rgba(0,0,0,.5);}
.glass-range::-moz-range-track{height:4px;border-radius:999px;background:#3a3a3d;}
.glass-range::-moz-range-progress{height:4px;border-radius:999px;background:var(--accent);}
.glass-range::-moz-range-thumb{width:18px;height:18px;border-radius:50%;background:#f4f5f7;border:none;box-shadow:0 1px 4px rgba(0,0,0,.5);}
.glass-thickness-ends{display:flex;justify-content:space-between;font-size:11px;color:#8c8c8c;margin-top:2px;}

/* ===== 毛玻璃模式（html[data-display-mode="glass"]）===== */

/* 环境层：深色底 + 随主题色走的缓慢光晕，给玻璃提供可折射的内容。
   背景挂在根元素 html 上（不是 body）：body 的高度只到内容底部，页面滚到底时
   下面会露出一截纯色底（看起来就像玻璃缺了一块）。根元素的背景始终铺满整个画布。 */
html[data-display-mode="glass"]{
  color-scheme:dark;
  /* --glass-t 由服务端按外观设置注入（0–100，50 为默认）。
     玻璃厚度同时调三件事：底色不透明度倍率、虚化半径倍率、厚玻璃一侧的背景光晕强度。
     50 时 d=1 / blur=1 / glow=1（保持默认观感）；0 最通透，100 最厚实。 */
  --glass-d:calc(.35 + var(--glass-t,50) * .013);
  --glass-blur-k:calc(.55 + var(--glass-t,50) * .009);
  --glass-glow-k:calc(1 - max(0, var(--glass-t,50) - 50) * .008);
  background:#080b15;
}
/* 光晕单独放一层 fixed 伪元素：只合成一次，滚动时不再逐帧重绘多层大渐变。
   body 建立局部层叠上下文，伪元素 z-index:-1 落在正文之下、根背景之上。 */
html[data-display-mode="glass"] body{background:transparent;color:#f1f4f9;position:relative;z-index:0;}
html[data-display-mode="glass"] body::before{
  content:"";
  position:fixed;
  inset:0;
  z-index:-1;
  pointer-events:none;
  background:
    radial-gradient(1200px 860px at 5% -12%, rgba(var(--accent-rgb),calc(.46 * var(--glass-glow-k))), transparent 64%),
    radial-gradient(1100px 800px at 104% 2%, rgba(62,118,214,calc(.42 * var(--glass-glow-k))), transparent 66%),
    radial-gradient(960px 760px at 82% 108%, rgba(28,150,166,calc(.32 * var(--glass-glow-k))), transparent 66%),
    radial-gradient(820px 640px at 0% 102%, rgba(52,100,180,calc(.28 * var(--glass-glow-k))), transparent 64%),
    radial-gradient(900px 600px at 54% 40%, rgba(74,96,168,calc(.16 * var(--glass-glow-k))), transparent 70%),
    #080b15;
}

/* --- 浮在内容之上的功能层：薄玻璃（regular glass） --- */
html[data-display-mode="glass"] .header{
  background:rgba(16,18,28,calc(.30 * var(--glass-d)));
  -webkit-backdrop-filter:blur(calc(28px * var(--glass-blur-k))) saturate(180%);
  backdrop-filter:blur(calc(28px * var(--glass-blur-k))) saturate(180%);
  border-bottom:1px solid rgba(255,255,255,.13);
  box-shadow:inset 0 1px 0 rgba(255,255,255,.10),0 10px 30px rgba(0,0,0,.22);
}
html[data-display-mode="glass"] .topstack{
  background:rgba(16,18,28,calc(.24 * var(--glass-d)));
  -webkit-backdrop-filter:blur(calc(26px * var(--glass-blur-k))) saturate(170%);
  backdrop-filter:blur(calc(26px * var(--glass-blur-k))) saturate(170%);
  border-bottom:1px solid rgba(255,255,255,.09);
  box-shadow:0 10px 30px rgba(0,0,0,.16);
}
html[data-display-mode="glass"] .toolbar{background:transparent;border-bottom-color:transparent;}
html[data-display-mode="glass"] .storage-bar{background:transparent;border-top:1px solid rgba(255,255,255,.07);}
html[data-display-mode="glass"] .storage-track{background:rgba(255,255,255,calc(.12 * var(--glass-d)));}

html[data-display-mode="glass"] .modal-overlay{
  background:rgba(4,6,12,calc(.28 * var(--glass-d)));
  -webkit-backdrop-filter:blur(calc(22px * var(--glass-blur-k))) saturate(130%);
  backdrop-filter:blur(calc(22px * var(--glass-blur-k))) saturate(130%);
}
html[data-display-mode="glass"] .modal,
html[data-display-mode="glass"] .settings-panel{
  background:rgba(18,20,30,calc(.34 * var(--glass-d)));
  -webkit-backdrop-filter:blur(calc(34px * var(--glass-blur-k))) saturate(180%);
  backdrop-filter:blur(calc(34px * var(--glass-blur-k))) saturate(180%);
  border:1px solid rgba(255,255,255,.16);
  border-radius:14px;
  box-shadow:0 30px 90px rgba(0,0,0,.5),inset 0 1px 0 rgba(255,255,255,.16);
}
html[data-display-mode="glass"] .context-menu,
html[data-display-mode="glass"] .file-actions .action-menu,
html[data-display-mode="glass"] .nsel-list{
  background:rgba(18,20,30,calc(.36 * var(--glass-d)));
  -webkit-backdrop-filter:blur(calc(26px * var(--glass-blur-k))) saturate(180%);
  backdrop-filter:blur(calc(26px * var(--glass-blur-k))) saturate(180%);
  border:1px solid rgba(255,255,255,.16);
  box-shadow:0 20px 50px rgba(0,0,0,.4),inset 0 1px 0 rgba(255,255,255,.14);
}
html[data-display-mode="glass"] .context-menu .menu-item:hover{background:rgba(255,255,255,calc(.10 * var(--glass-d)));}
html[data-display-mode="glass"] .nsel-item:hover,
html[data-display-mode="glass"] .nsel-item.hl{background:rgba(255,255,255,calc(.10 * var(--glass-d)));}
html[data-display-mode="glass"] .toast{
  background:rgba(28,30,42,calc(.36 * var(--glass-d)));
  -webkit-backdrop-filter:blur(calc(24px * var(--glass-blur-k))) saturate(180%);
  backdrop-filter:blur(calc(24px * var(--glass-blur-k))) saturate(180%);
  border:1px solid rgba(255,255,255,.16);
  box-shadow:0 16px 40px rgba(0,0,0,.35),inset 0 1px 0 rgba(255,255,255,.14);
}
html[data-display-mode="glass"] .toast.success{background:rgba(30,110,60,calc(.42 * var(--glass-d)));border-color:rgba(120,220,150,.3);}
html[data-display-mode="glass"] .toast.error{background:rgba(150,36,34,calc(.42 * var(--glass-d)));border-color:rgba(255,140,130,.3);}
html[data-display-mode="glass"] .toast.info{background:rgba(var(--accent-rgb),calc(.38 * var(--glass-d)));border-color:rgba(var(--accent-rgb),.55);}

html[data-display-mode="glass"] .pdf-bar{
  background:rgba(16,18,28,calc(.30 * var(--glass-d)));
  -webkit-backdrop-filter:blur(calc(24px * var(--glass-blur-k))) saturate(170%);
  backdrop-filter:blur(calc(24px * var(--glass-blur-k))) saturate(170%);
  border-radius:12px;
  border:1px solid rgba(255,255,255,.10);
}
html[data-display-mode="glass"] .pdf-btn{background:rgba(255,255,255,calc(.08 * var(--glass-d)));border:1px solid rgba(255,255,255,.16);}
html[data-display-mode="glass"] .lightbox{
  background:rgba(4,5,10,.62);
  -webkit-backdrop-filter:blur(calc(24px * var(--glass-blur-k))) saturate(130%);
  backdrop-filter:blur(calc(24px * var(--glass-blur-k))) saturate(130%);
}
html[data-display-mode="glass"] .lightbox-bar{
  background:rgba(28,30,42,calc(.28 * var(--glass-d)));
  -webkit-backdrop-filter:blur(calc(24px * var(--glass-blur-k))) saturate(180%);
  backdrop-filter:blur(calc(24px * var(--glass-blur-k))) saturate(180%);
  border:1px solid rgba(255,255,255,.16);
  box-shadow:0 16px 40px rgba(0,0,0,.4),inset 0 1px 0 rgba(255,255,255,.14);
}
html[data-display-mode="glass"] .drop-hint-inner{
  background:rgba(16,18,28,calc(.34 * var(--glass-d)));
  -webkit-backdrop-filter:blur(calc(30px * var(--glass-blur-k))) saturate(170%);
  backdrop-filter:blur(calc(30px * var(--glass-blur-k))) saturate(170%);
}

/* --- 内容层：厚磨砂 / 半透明面（靠 alpha 与描边，不叠第二层大模糊） --- */
html[data-display-mode="glass"] .login-page{background:transparent;}
html[data-display-mode="glass"] .login-card{
  background:rgba(20,22,32,calc(.28 * var(--glass-d)));
  -webkit-backdrop-filter:blur(calc(30px * var(--glass-blur-k))) saturate(180%);
  backdrop-filter:blur(calc(30px * var(--glass-blur-k))) saturate(180%);
  border:1px solid rgba(255,255,255,.16);
  border-radius:20px;
  box-shadow:0 30px 80px rgba(0,0,0,.45),inset 0 1px 0 rgba(255,255,255,.18);
}
/* 登录成功过渡层：base 的 .login-success 是实色 #1c1c1c，会把玻璃卡片整个盖住。
   glass 下由 JS 给 .login-card 加 login-success-on：其它直接子元素 visibility:hidden，
   成功层只做透明覆盖，直接复用同一张玻璃卡（不再叠第二层 blur，也就不受 Backdrop Root 影响）。 */
html[data-display-mode="glass"] .login-card.login-success-on > :not(.login-success){visibility:hidden;}
html[data-display-mode="glass"] .login-success{background:transparent;border-radius:inherit;}
html[data-display-mode="glass"] .login-success .ls-text{color:#f3f6fb;}
html[data-display-mode="glass"] .login-success .ls-countdown{color:#cdd6e2;}

html[data-display-mode="glass"] .file-list{display:flex;flex-direction:column;gap:6px;padding-top:12px;}
html[data-display-mode="glass"] .file-list-header{
  background:rgba(22,24,34,calc(.28 * var(--glass-d)));
  color:#cbd4e0;
  -webkit-backdrop-filter:blur(calc(22px * var(--glass-blur-k))) saturate(160%);
  backdrop-filter:blur(calc(22px * var(--glass-blur-k))) saturate(160%);
  border:1px solid rgba(255,255,255,.10);
  border-radius:12px;
  margin-bottom:2px;
  padding:8px 14px;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.08);
}
/* 表头 ↔ 文件行的接触面：只有虚化、没有底色的渐隐模糊带（scroll edge effect）。
   - 不要给这层加 background / border-radius：任何一点底色都会在表头圆角下面露出自己的边角。
     现在只有 blur，再用「纵向渐隐 × 横向两端淡出」的遮罩，边界完全融进表头与页面背景。
   - .file-list-edge 必须与 .file-list-header 同级（都在 .file-list-head 里）：做成表头的 ::after
     会落在表头 backdrop-filter 形成的 Backdrop Root 内，糊不到后面的行。 */
html[data-display-mode="glass"] .file-list-edge{
  display:block;
  position:absolute;
  left:0;right:0;top:calc(100% - 2px);
  height:30px;
  pointer-events:none;
  -webkit-backdrop-filter:blur(calc(16px * var(--glass-blur-k))) saturate(150%);
  backdrop-filter:blur(calc(16px * var(--glass-blur-k))) saturate(150%);
  -webkit-mask-image:linear-gradient(to bottom,#000 0,rgba(0,0,0,.88) 32%,rgba(0,0,0,.45) 66%,transparent 100%),linear-gradient(to right,transparent 0,#000 20px,#000 calc(100% - 20px),transparent 100%);
  mask-image:linear-gradient(to bottom,#000 0,rgba(0,0,0,.88) 32%,rgba(0,0,0,.45) 66%,transparent 100%),linear-gradient(to right,transparent 0,#000 20px,#000 calc(100% - 20px),transparent 100%);
  -webkit-mask-composite:source-in;
  mask-composite:intersect;
}
html[data-display-mode="glass"] .file-row{
  background:rgba(255,255,255,calc(.035 * var(--glass-d)));
  border:1px solid rgba(255,255,255,.10);
  border-radius:12px;
  padding:10px 14px;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.07),0 4px 14px rgba(0,0,0,.10);
  transition:background .12s var(--ease-out),border-color .12s var(--ease-out),box-shadow .12s var(--ease-out);
}
html[data-display-mode="glass"] .file-row:hover{
  background:rgba(255,255,255,calc(.075 * var(--glass-d)));
  border-color:rgba(255,255,255,.2);
  box-shadow:inset 0 1px 0 rgba(255,255,255,.1),0 6px 20px rgba(0,0,0,.16);
}
html[data-display-mode="glass"] .file-row.selected{
  background:rgba(var(--accent-rgb),.18);
  border-color:rgba(var(--accent-rgb),.5);
}
html[data-display-mode="glass"] .empty-state{
  background:rgba(255,255,255,calc(.03 * var(--glass-d)));
  border:1px solid rgba(255,255,255,.10);
  border-radius:16px;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.06);
}
html[data-display-mode="glass"] .detail-card{
  background:rgba(20,22,32,calc(.28 * var(--glass-d)));
  -webkit-backdrop-filter:blur(calc(28px * var(--glass-blur-k))) saturate(150%);
  backdrop-filter:blur(calc(28px * var(--glass-blur-k))) saturate(150%);
  border:1px solid rgba(255,255,255,.14);
  border-radius:16px;
  box-shadow:0 20px 60px rgba(0,0,0,.3),inset 0 1px 0 rgba(255,255,255,.12);
}
html[data-display-mode="glass"] .doc-preview,
html[data-display-mode="glass"] .text-preview{background:rgba(10,12,18,calc(.26 * var(--glass-d)));border-color:rgba(255,255,255,.08);}
html[data-display-mode="glass"] .text-src,
html[data-display-mode="glass"] .html-src{background:rgba(8,10,16,calc(.32 * var(--glass-d)));}
html[data-display-mode="glass"] .share-section{border-top-color:rgba(255,255,255,.1);}
html[data-display-mode="glass"] .detail-storage{background:rgba(255,255,255,calc(.035 * var(--glass-d)));border-color:rgba(255,255,255,.12);}
html[data-display-mode="glass"] .detail-storage-label{color:#cdd6e2;}
html[data-display-mode="glass"] .detail-storage-value{color:#f1f4f9;}
html[data-display-mode="glass"] .detail-storage-logo{color:#cdd6e2;}
html[data-display-mode="glass"] .transfer-nearby{background:rgba(255,255,255,calc(.03 * var(--glass-d)));border-color:rgba(255,255,255,.12);}
html[data-display-mode="glass"] .transfer-pair{background:rgba(255,255,255,calc(.03 * var(--glass-d)));border-color:rgba(255,255,255,.12);}
html[data-display-mode="glass"] .transfer-nearby-list{background:rgba(255,255,255,calc(.025 * var(--glass-d)));border-color:rgba(255,255,255,.1);}
html[data-display-mode="glass"] .transfer-nearby-row{border-bottom-color:rgba(255,255,255,.08);}
html[data-display-mode="glass"] .transfer-file-row{border-bottom-color:rgba(255,255,255,.08);}
html[data-display-mode="glass"] .transfer-device-icon,html[data-display-mode="glass"] .transfer-file-icon{background:rgba(255,255,255,calc(.06 * var(--glass-d)));}
html[data-display-mode="glass"] .transfer-status{background:rgba(255,255,255,calc(.05 * var(--glass-d)));}
html[data-display-mode="glass"] .transfer-status.ok{background:rgba(63,185,80,.14);}
html[data-display-mode="glass"] .transfer-status.bad{background:rgba(248,81,73,.14);}
html[data-display-mode="glass"] .transfer-received{border-top-color:rgba(255,255,255,.1);}
html[data-display-mode="glass"] .transfer-footnote{border-top-color:rgba(255,255,255,.1);}
html[data-display-mode="glass"] .transfer-leave-btn{border-color:rgba(255,255,255,.16);}
html[data-display-mode="glass"] .transfer-or::before,html[data-display-mode="glass"] .transfer-or::after{background:rgba(255,255,255,.12);}

/* 设置面板内部（面板本身已是玻璃：内部用 rgba 白 + 发丝线区分层次） */
html[data-display-mode="glass"] .settings-head{border-bottom-color:rgba(255,255,255,.10);}
html[data-display-mode="glass"] .settings-nav{background:rgba(255,255,255,calc(.02 * var(--glass-d)));border-right-color:rgba(255,255,255,.08);}
html[data-display-mode="glass"] .settings-nav-btn{color:#cdd6e2;}
html[data-display-mode="glass"] .settings-nav-btn:hover{background:rgba(255,255,255,calc(.06 * var(--glass-d)));color:#fff;}
html[data-display-mode="glass"] .settings-nav-btn.active{background:rgba(255,255,255,calc(.10 * var(--glass-d)));color:#fff;}
html[data-display-mode="glass"] .card{
  background:rgba(255,255,255,calc(.035 * var(--glass-d)));
  border:1px solid rgba(255,255,255,.12);
  border-radius:14px;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.08),0 6px 18px rgba(0,0,0,.12);
}
html[data-display-mode="glass"] .src-item,
html[data-display-mode="glass"] .wd-path-row{background:rgba(255,255,255,calc(.025 * var(--glass-d)));border-color:rgba(255,255,255,.10);border-radius:10px;}
html[data-display-mode="glass"] .deliver-route{background:rgba(255,255,255,calc(.03 * var(--glass-d)));border-color:rgba(255,255,255,.10);}
html[data-display-mode="glass"] .deliver-file,
html[data-display-mode="glass"] .deliver-from{color:#e6edf7;}
html[data-display-mode="glass"] .deliver-cap,
html[data-display-mode="glass"] .deliver-arrow{color:#cdd6e2;}
html[data-display-mode="glass"] .user-table th,
html[data-display-mode="glass"] .user-table td{border-bottom-color:rgba(255,255,255,.08);}
html[data-display-mode="glass"] .user-table th{color:#cdd6e2;}
html[data-display-mode="glass"] .card .hint,
html[data-display-mode="glass"] .hint{color:#cdd6e2;}
html[data-display-mode="glass"] .file-size,
html[data-display-mode="glass"] .file-type,
html[data-display-mode="glass"] .file-date,
html[data-display-mode="glass"] .storage-row,
html[data-display-mode="glass"] .header-user{color:#cbd4e0;}
html[data-display-mode="glass"] .file-name a.name-text,
html[data-display-mode="glass"] .breadcrumb .current{color:#f3f6fb;}
html[data-display-mode="glass"] .file-name .icon{color:#b4c0d0;}
html[data-display-mode="glass"] .file-row:hover .file-name .icon{color:#e6edf7;}
html[data-display-mode="glass"] .row-parent{color:#b8c3d2;}
html[data-display-mode="glass"] .login-card .subtitle,
html[data-display-mode="glass"] .modal p{color:#ccd6e2;}

/* 玻璃厚度滑块（设置 → 外观） */
html[data-display-mode="glass"] .glass-thickness{border-top-color:rgba(255,255,255,.10);}
html[data-display-mode="glass"] .glass-thickness-head label{color:#f1f4f9;}
html[data-display-mode="glass"] .glass-thickness-val,
html[data-display-mode="glass"] .glass-thickness-ends{color:#cdd6e2;}
html[data-display-mode="glass"] .glass-range::-webkit-slider-runnable-track{background:linear-gradient(90deg,var(--accent) 0,var(--accent) var(--pct),rgba(255,255,255,.18) var(--pct),rgba(255,255,255,.18) 100%);}
html[data-display-mode="glass"] .glass-range::-moz-range-track{background:rgba(255,255,255,.18);}

/* --- 控件：玻璃胶囊 / 玻璃输入 --- */
html[data-display-mode="glass"] .search-box{
  background:rgba(255,255,255,calc(.045 * var(--glass-d)));
  border:1px solid rgba(255,255,255,.16);
  border-radius:10px;
}
html[data-display-mode="glass"] .search-box input{background:transparent;}
html[data-display-mode="glass"] .search-box input::placeholder{color:#c2ccd9;}
html[data-display-mode="glass"] .nsel-btn{
  background:rgba(255,255,255,calc(.04 * var(--glass-d)));
  border:1px solid rgba(255,255,255,.16);
  border-radius:10px;
  color:#f0f2f6;
}
html[data-display-mode="glass"] .nsel-btn:hover{background:rgba(255,255,255,calc(.075 * var(--glass-d)));border-color:rgba(255,255,255,.26);}
html[data-display-mode="glass"] .storage-src-wrap .nsel-btn{background:rgba(255,255,255,calc(.045 * var(--glass-d)));}
html[data-display-mode="glass"] .nsel.open .nsel-btn{border-color:var(--accent);box-shadow:0 0 0 2px rgba(var(--accent-rgb),.2);}

html[data-display-mode="glass"] .btn-outline,
html[data-display-mode="glass"] .btn-outline:hover:not(:disabled){
  background:rgba(255,255,255,calc(.035 * var(--glass-d)));
  border-color:rgba(255,255,255,.18);
  color:#eef1f6;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.08);
}
html[data-display-mode="glass"] .btn-outline:hover:not(:disabled){background:rgba(255,255,255,calc(.09 * var(--glass-d)));border-color:rgba(255,255,255,.28);}
html[data-display-mode="glass"] .btn-primary{
  background:rgba(var(--accent-rgb),.9);
  color:#1a1612;
  border-color:rgba(255,255,255,.18);
  box-shadow:inset 0 1px 0 rgba(255,255,255,.28),0 4px 14px rgba(var(--accent-rgb),.28);
}
html[data-display-mode="glass"] .badge-admin{color:#1a1612;}
html[data-display-mode="glass"] .btn-primary:hover:not(:disabled){background:rgba(var(--accent-rgb),.78);border-color:rgba(255,255,255,.24);}
html[data-display-mode="glass"] .btn-danger{
  background:rgba(200,50,48,.72);
  border-color:rgba(255,255,255,.14);
  box-shadow:inset 0 1px 0 rgba(255,255,255,.16);
}
html[data-display-mode="glass"] .btn-danger:hover:not(:disabled){background:rgba(180,42,40,.8);}
html[data-display-mode="glass"] .drop-zone{background:rgba(255,255,255,calc(.03 * var(--glass-d)));border-color:rgba(255,255,255,.22);border-radius:14px;}
html[data-display-mode="glass"] .drop-zone.active{background:rgba(var(--accent-rgb),.08);border-color:var(--accent);}
html[data-display-mode="glass"] .drop-zone.dragover{background:rgba(var(--accent-rgb),.12);border-color:var(--accent-2);}

html[data-display-mode="glass"] .login-card input,
html[data-display-mode="glass"] .modal input:not([type="checkbox"]):not([type="radio"]),
html[data-display-mode="glass"] .wd-path-row input,
html[data-display-mode="glass"] .share-link-box input,
html[data-display-mode="glass"] .transfer-join input,
html[data-display-mode="glass"] .pdf-page-input,
html[data-display-mode="glass"] .field select{
  background:rgba(255,255,255,calc(.035 * var(--glass-d)));
  border:1px solid rgba(255,255,255,.15);
  border-radius:8px;
  color:#f0f2f6;
}
html[data-display-mode="glass"] .modal input::placeholder,
html[data-display-mode="glass"] .login-card input::placeholder,
html[data-display-mode="glass"] .transfer-join input::placeholder{color:#c2ccd9;}
html[data-display-mode="glass"] .modal input:focus:not([type="checkbox"]),
html[data-display-mode="glass"] .login-card input:focus,
html[data-display-mode="glass"] .wd-path-row input:focus,
html[data-display-mode="glass"] .transfer-join input:focus,
html[data-display-mode="glass"] .share-link-box input:focus{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent);}

/* 空态/加载等细节 */
html[data-display-mode="glass"] .empty-state .sub{color:#cbd4e0;}
html[data-display-mode="glass"] .loading{color:#cdd6e2;}

/* --- 阅读器 & 灯箱工具条：暗色主题跟着玻璃化；浅色/护眼主题保持可读的纸面 --- */
html[data-display-mode="glass"] .txt-reader[data-theme="dark"]{
  background:rgba(10,12,20,calc(.50 * var(--glass-d)));
  -webkit-backdrop-filter:blur(calc(30px * var(--glass-blur-k))) saturate(150%);
  backdrop-filter:blur(calc(30px * var(--glass-blur-k))) saturate(150%);
}
html[data-display-mode="glass"] .txt-reader[data-theme="dark"] .txt-reader-bar{
  background:rgba(20,22,34,calc(.32 * var(--glass-d)));
  -webkit-backdrop-filter:blur(calc(22px * var(--glass-blur-k))) saturate(170%);
  backdrop-filter:blur(calc(22px * var(--glass-blur-k))) saturate(170%);
  border-bottom-color:rgba(255,255,255,.10);
}
html[data-display-mode="glass"] .txt-reader[data-theme="dark"] .txt-reader-foot{
  background:rgba(20,22,34,calc(.32 * var(--glass-d)));
  border-top-color:rgba(255,255,255,.10);
}

/* --- 手机端：降低滚动时的 GPU 负担（背景光晕已是固定合成层） --- */
@media (max-width:768px){
  /* 缩小虚化半径但仍随厚度滑块联动（50 时约 0.65×） */
  html[data-display-mode="glass"]{--glass-blur-k:calc(.40 + var(--glass-t,50) * .005);}
  /* 表头下沿的整幅接触模糊带在手机上最贵，直接隐藏（表头本身仍有玻璃底） */
  html[data-display-mode="glass"] .file-list-edge{display:none;}
  /* 行动画会为每一行保留合成层，手机上关掉，只保留静态玻璃行 */
  html[data-display-mode="glass"] .file-row{animation:none;}
}

/* --- 无障碍回退：系统要求降低透明度 / 浏览器不支持 backdrop-filter --- */
/* 玻璃变薄以后，这两条回退不能只“去掉 blur 还继续透”：把主要表面换成实色底。 */
@media (prefers-reduced-transparency:reduce){
  html[data-display-mode="glass"]{background:#0c0e15;}
  html[data-display-mode="glass"] body::before{display:none;}
  html[data-display-mode="glass"] *{-webkit-backdrop-filter:none !important;backdrop-filter:none !important;}
  html[data-display-mode="glass"] .header,
  html[data-display-mode="glass"] .topstack,
  html[data-display-mode="glass"] .modal-overlay,
  html[data-display-mode="glass"] .modal,
  html[data-display-mode="glass"] .settings-panel,
  html[data-display-mode="glass"] .context-menu,
  html[data-display-mode="glass"] .file-actions .action-menu,
  html[data-display-mode="glass"] .nsel-list,
  html[data-display-mode="glass"] .toast,
  html[data-display-mode="glass"] .pdf-bar,
  html[data-display-mode="glass"] .lightbox-bar,
  html[data-display-mode="glass"] .drop-hint-inner,
  html[data-display-mode="glass"] .login-card,
  html[data-display-mode="glass"] .detail-card,
  html[data-display-mode="glass"] .file-list-header{background:#141824;}
  html[data-display-mode="glass"] .file-row,
  html[data-display-mode="glass"] .card,
  html[data-display-mode="glass"] .empty-state,
  html[data-display-mode="glass"] .src-item,
  html[data-display-mode="glass"] .wd-path-row,
  html[data-display-mode="glass"] .settings-nav,
  html[data-display-mode="glass"] .search-box,
  html[data-display-mode="glass"] .nsel-btn,
  html[data-display-mode="glass"] .btn-outline,
  html[data-display-mode="glass"] .login-card input,
  html[data-display-mode="glass"] .modal input:not([type="checkbox"]):not([type="radio"]),
  html[data-display-mode="glass"] .wd-path-row input,
  html[data-display-mode="glass"] .share-link-box input,
  html[data-display-mode="glass"] .transfer-join input,
  html[data-display-mode="glass"] .pdf-page-input,
  html[data-display-mode="glass"] .field select,
  html[data-display-mode="glass"] .doc-preview,
  html[data-display-mode="glass"] .text-preview,
  html[data-display-mode="glass"] .text-src,
  html[data-display-mode="glass"] .html-src,
  html[data-display-mode="glass"] .txt-reader[data-theme="dark"],
  html[data-display-mode="glass"] .txt-reader[data-theme="dark"] .txt-reader-bar,
  html[data-display-mode="glass"] .txt-reader[data-theme="dark"] .txt-reader-foot{background:#0f131e;}
}
@supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px))){
  html[data-display-mode="glass"]{background:#0c0e15;}
  html[data-display-mode="glass"] body::before{display:none;}
  html[data-display-mode="glass"] .header,
  html[data-display-mode="glass"] .topstack,
  html[data-display-mode="glass"] .modal-overlay,
  html[data-display-mode="glass"] .modal,
  html[data-display-mode="glass"] .settings-panel,
  html[data-display-mode="glass"] .context-menu,
  html[data-display-mode="glass"] .file-actions .action-menu,
  html[data-display-mode="glass"] .nsel-list,
  html[data-display-mode="glass"] .toast,
  html[data-display-mode="glass"] .pdf-bar,
  html[data-display-mode="glass"] .lightbox-bar,
  html[data-display-mode="glass"] .drop-hint-inner,
  html[data-display-mode="glass"] .login-card,
  html[data-display-mode="glass"] .detail-card,
  html[data-display-mode="glass"] .file-list-header{background:#141824;}
  html[data-display-mode="glass"] .file-row,
  html[data-display-mode="glass"] .card,
  html[data-display-mode="glass"] .empty-state,
  html[data-display-mode="glass"] .src-item,
  html[data-display-mode="glass"] .wd-path-row,
  html[data-display-mode="glass"] .settings-nav,
  html[data-display-mode="glass"] .search-box,
  html[data-display-mode="glass"] .nsel-btn,
  html[data-display-mode="glass"] .btn-outline,
  html[data-display-mode="glass"] .login-card input,
  html[data-display-mode="glass"] .modal input:not([type="checkbox"]):not([type="radio"]),
  html[data-display-mode="glass"] .wd-path-row input,
  html[data-display-mode="glass"] .share-link-box input,
  html[data-display-mode="glass"] .transfer-join input,
  html[data-display-mode="glass"] .pdf-page-input,
  html[data-display-mode="glass"] .field select,
  html[data-display-mode="glass"] .doc-preview,
  html[data-display-mode="glass"] .text-preview,
  html[data-display-mode="glass"] .text-src,
  html[data-display-mode="glass"] .html-src,
  html[data-display-mode="glass"] .txt-reader[data-theme="dark"],
  html[data-display-mode="glass"] .txt-reader[data-theme="dark"] .txt-reader-bar,
  html[data-display-mode="glass"] .txt-reader[data-theme="dark"] .txt-reader-foot{background:#0f131e;}
}
@media (prefers-contrast:more){
  html[data-display-mode="glass"]{background:#070a12;}
  html[data-display-mode="glass"] body::before{display:none;}
  html[data-display-mode="glass"] .card,
  html[data-display-mode="glass"] .file-row,
  html[data-display-mode="glass"] .header,
  html[data-display-mode="glass"] .topstack,
  html[data-display-mode="glass"] .modal,
  html[data-display-mode="glass"] .settings-panel{border-color:rgba(255,255,255,.34);}
  html[data-display-mode="glass"] .hint,
  html[data-display-mode="glass"] .card .hint,
  html[data-display-mode="glass"] .file-list-header,
  html[data-display-mode="glass"] .user-table th{color:#c4ccd9;}
}
  `);

  // 文件行内操作（下载 / 删除）：按 HIG 的 plain button 处理 —— 桌面端直接是图标+文字，
  // 不要按钮框，也不要一个包住两枚按钮的菜单容器（.action-menu 的玻璃面板样式只属于手机端 ⋯ 下拉菜单）。
  // 必须放在 glass / 回退块之后，并限定 ≥769px，才能在桌面压掉容器背景/描边/backdrop-filter，同时不破坏手机菜单。
  c += block(String.raw`
@media (min-width:769px){
.file-actions .action-menu,
html[data-display-mode="glass"] .file-actions .action-menu{
  background:transparent;
  border:0;
  border-radius:0;
  box-shadow:none;
  -webkit-backdrop-filter:none;
  backdrop-filter:none;
  padding:0;
  margin:0;
  gap:6px;
}
.file-actions .action-menu > .btn-outline,
html[data-display-mode="glass"] .file-actions .action-menu > .btn-outline{
  background:transparent;
  border:0;
  border-radius:6px;
  box-shadow:none;
  padding:4px 4px;
  min-height:28px;
}
.file-actions .action-menu > .btn-outline:hover:not(:disabled),
html[data-display-mode="glass"] .file-actions .action-menu > .btn-outline:hover:not(:disabled){
  background:rgba(255,255,255,.08);
  box-shadow:none;
}
}
/* 手机端菜单里的按钮也按无框菜单项呈现，只保留菜单容器本身的玻璃底 */
.file-actions .action-menu > .btn-outline,
html[data-display-mode="glass"] .file-actions .action-menu > .btn-outline{
  background:transparent;
  border-color:transparent;
  box-shadow:none;
}
.file-actions .action-menu > .btn-outline:hover:not(:disabled),
html[data-display-mode="glass"] .file-actions .action-menu > .btn-outline:hover:not(:disabled){
  background:rgba(255,255,255,.08);
  border-color:transparent;
  box-shadow:none;
}
  `);

  // 外观 → 通知样式：默认模式完全保留上面的 Toast；这里只给岛型模式加覆盖层。
  // 设计参考小米超级岛摘要态：顶部居中、深色胶囊、左侧图标 + 右侧短文案；只放功能层，
  // 不叠加 backdrop-filter（黑底本身要稳，也避免毛玻璃/降低透明度回退互相打架）。
  c += block(String.raw`
.notify-preview-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:12px;}
.notify-preview-row .hint{margin:0;}

html[data-notification-style="island"] .toast-container{
  top:max(12px, calc(env(safe-area-inset-top, 0px) + 8px));
  right:auto;
  left:50%;
  width:max-content;
  transform:translateX(-50%);
  align-items:center;
  gap:6px;
  max-width:calc(100vw - 24px);
  pointer-events:none;
}
/* 液态玻璃岛型通知（参考小米超级岛流体展开/收起 + Apple HIG Liquid Glass）：
   主体是一块通透深色玻璃片：低不透明度底色(.48) + 高强度恒定模糊(28px/185%) + 1px 透明白框 + 镜面高光反射层；
   backdrop-filter 全程为常量，不参与动画。图标保持透明无色块底，直接以玻璃岛体为背景。
   展开：顶部小玻璃珠弹性落位并横向液态舒展为胶囊；收起：内容先退，玻璃岛逆向收束回小胶囊再上提淡出。 */
html[data-notification-style="island"] .toast.island-toast,
html[data-notification-style="island"] .toast.island-toast.success,
html[data-notification-style="island"] .toast.island-toast.error,
html[data-notification-style="island"] .toast.island-toast.info,
html[data-notification-style="island"] .toast.island-toast.bad{
  position:relative;
  display:inline-grid;
  grid-template-columns:28px minmax(0,0fr);
  align-items:center;
  column-gap:0px;
  width:auto;
  max-width:min(430px, calc(100vw - 24px));
  padding:3px 6px;
  border:1px solid rgba(255,255,255,.26);
  border-radius:999px;
  background:rgba(20,24,34,.48);
  color:#f4f5f7;
  font-size:13px;
  font-weight:500;
  line-height:1.35;
  text-align:left;
  box-shadow:0 18px 42px rgba(0,0,0,.32),0 4px 12px rgba(0,0,0,.18),inset 0 1px 0 rgba(255,255,255,.34),inset 0 -1px 0 rgba(255,255,255,.08);
  overflow:hidden;
  -webkit-backdrop-filter:blur(28px) saturate(185%) brightness(1.04);
  backdrop-filter:blur(28px) saturate(185%) brightness(1.04);
  transform-origin:top center;
  transform:translateY(-10px) scale(.62,.78);
  opacity:0;
  transition:grid-template-columns 440ms cubic-bezier(.22,1.14,.32,1),column-gap 360ms cubic-bezier(.22,1.08,.32,1),padding 420ms cubic-bezier(.22,1.10,.32,1),transform 460ms cubic-bezier(.20,1.22,.32,1),opacity 180ms ease-out;
  animation:none;
}
html[data-notification-style="island"] .toast.island-toast::before{
  content:"";
  position:absolute;
  inset:0;
  border-radius:inherit;
  background:linear-gradient(180deg, rgba(255,255,255,.14) 0%, rgba(255,255,255,.04) 36%, transparent 62%);
  pointer-events:none;
  z-index:0;
}
html[data-notification-style="island"] .toast.island-toast.island-open{
  grid-template-columns:28px minmax(0,1fr);
  column-gap:8px;
  padding:7px 15px 7px 8px;
  transform:translateY(0) scale(1,1);
  opacity:1;
}
html[data-notification-style="island"] .toast.island-toast > .toast-icon{
  position:relative;
  z-index:1;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  flex:none;
  width:28px;
  height:28px;
  border-radius:8px;
  background:transparent;
  color:var(--accent);
  box-shadow:none;
  opacity:0;
  transform:scale(.62) translateX(-4px);
  transition:opacity 150ms linear,transform 340ms cubic-bezier(.22,1.18,.32,1);
}
html[data-notification-style="island"] .toast.island-toast.island-open > .toast-icon{
  opacity:1;
  transform:scale(1) translateX(0);
  transition-delay:80ms;
}
html[data-notification-style="island"] .toast.island-toast > .toast-icon svg{
  display:block;
  width:16px;
  height:16px;
}
html[data-notification-style="island"] .toast.island-toast > .toast-icon svg .ti-dot{fill:currentColor;stroke:none;}
html[data-notification-style="island"] .toast.island-toast.error > .toast-icon,
html[data-notification-style="island"] .toast.island-toast.bad > .toast-icon{
  background:transparent;
  color:#ff6b6b;
  box-shadow:none;
}
html[data-notification-style="island"] .toast.island-toast.info > .toast-icon{
  background:transparent;
  color:#c9d1d9;
  box-shadow:none;
}
html[data-notification-style="island"] .toast.island-toast > .toast-msg{
  position:relative;
  z-index:1;
  min-width:0;
  /* 文案盒保持最终宽度（max-content），展开与收起时只让 grid 列宽在 0fr↔1fr 间裁切揭示；
     否则中间宽度会把短文案临时挤成两行、高度先鼓后缩，形变动画就不干净。 */
  width:max-content;
  max-width:min(350px, calc(100vw - 94px));
  display:-webkit-box;
  -webkit-box-orient:vertical;
  -webkit-line-clamp:2;
  overflow:hidden;
  overflow-wrap:anywhere;
  color:#f4f5f7;
  letter-spacing:.01em;
  opacity:0;
  transform:translateX(-10px);
  transition:opacity 160ms linear,transform 360ms cubic-bezier(.22,1.08,.32,1);
}
html[data-notification-style="island"] .toast.island-toast.island-open > .toast-msg{
  opacity:1;
  transform:translateX(0);
  transition-delay:110ms;
}
/* 同一个岛里的下一次通知：不新增卡片；容器保持展开，只让图标与文案原地换新。 */
html[data-notification-style="island"] .toast.island-toast.island-swap > .toast-icon{
  animation:islandIconSwap 280ms cubic-bezier(.22,1.18,.32,1) both;
}
html[data-notification-style="island"] .toast.island-toast.island-swap > .toast-msg{
  animation:islandMsgSwap 240ms cubic-bezier(.22,1.08,.32,1) both;
}
/* 收起阶段一（小米超级岛逆向流体收束）：内容快速淡出，玻璃岛平滑缩回一颗小胶囊。
   backdrop-filter 全程是常量、不参与动画（HIG accessibility 明确提醒避免 animating into/out of blurs）。 */
html[data-notification-style="island"] .toast.island-toast.island-closing{
  grid-template-columns:28px minmax(0,0fr);
  column-gap:0px;
  padding:3px 6px;
  transform:translateY(-2px) scale(.92,.92);
  opacity:1;
  transition:grid-template-columns 280ms cubic-bezier(.4,0,.2,1) 40ms,column-gap 240ms cubic-bezier(.4,0,.2,1) 40ms,padding 280ms cubic-bezier(.4,0,.2,1) 40ms,transform 280ms cubic-bezier(.4,0,.2,1) 40ms,opacity 120ms linear;
  pointer-events:none;
}
html[data-notification-style="island"] .toast.island-toast.island-closing > .toast-icon{
  opacity:0;
  transform:scale(.76) translateX(-2px);
  transition:opacity 100ms linear,transform 160ms cubic-bezier(.4,0,1,1);
  transition-delay:0ms;
}
html[data-notification-style="island"] .toast.island-toast.island-closing > .toast-msg{
  opacity:0;
  transform:translateX(-8px);
  transition:opacity 90ms linear,transform 140ms cubic-bezier(.4,0,1,1);
  transition-delay:0ms;
}
/* 收起阶段二：已缩回的小胶囊向顶部中心轻轻收起并淡出。 */
html[data-notification-style="island"] .toast.island-toast.island-out{
  animation:islandExit 200ms cubic-bezier(.4,0,1,1) both;
  pointer-events:none;
}
@keyframes islandIconSwap{
  0%{opacity:0;transform:scale(.76);}
  100%{opacity:1;transform:scale(1);}
}
@keyframes islandMsgSwap{
  0%{opacity:0;transform:translateY(4px);}
  100%{opacity:1;transform:translateY(0);}
}
@keyframes islandExit{
  0%{opacity:1;transform:translateY(-2px) scale(.92,.92);}
  100%{opacity:0;transform:translateY(-10px) scale(.58,.72);}
}

/* 玻璃的无障碍回退：降低透明度 / 不支持 backdrop-filter → 实色深底（仍保留描边与阴影层次）；
   提高对比度 → 更不透明、框更亮。必须放在岛型规则之后才能压过上面的毛玻璃参数。 */
@media (prefers-reduced-transparency:reduce){
  html[data-notification-style="island"] .toast.island-toast,
  html[data-notification-style="island"] .toast.island-toast.success,
  html[data-notification-style="island"] .toast.island-toast.error,
  html[data-notification-style="island"] .toast.island-toast.info,
  html[data-notification-style="island"] .toast.island-toast.bad{
    background:#111318;
    border-color:rgba(255,255,255,.26);
    -webkit-backdrop-filter:none;
    backdrop-filter:none;
  }
  html[data-notification-style="island"] .toast.island-toast::before{display:none;}
}
@supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px))){
  html[data-notification-style="island"] .toast.island-toast,
  html[data-notification-style="island"] .toast.island-toast.success,
  html[data-notification-style="island"] .toast.island-toast.error,
  html[data-notification-style="island"] .toast.island-toast.info,
  html[data-notification-style="island"] .toast.island-toast.bad{
    background:#111318;
    border-color:rgba(255,255,255,.26);
    -webkit-backdrop-filter:none;
    backdrop-filter:none;
  }
  html[data-notification-style="island"] .toast.island-toast::before{display:none;}
}
@media (prefers-contrast:more){
  html[data-notification-style="island"] .toast.island-toast,
  html[data-notification-style="island"] .toast.island-toast.success,
  html[data-notification-style="island"] .toast.island-toast.error,
  html[data-notification-style="island"] .toast.island-toast.info,
  html[data-notification-style="island"] .toast.island-toast.bad{
    background:rgba(10,11,14,.92);
    border-color:rgba(255,255,255,.5);
    box-shadow:0 0 0 1px rgba(255,255,255,.18),0 12px 32px rgba(0,0,0,.3),inset 0 1px 0 rgba(255,255,255,.3);
  }
  html[data-notification-style="island"] .toast.island-toast::before{display:none;}
}

/* 自定义音视频播放器（Apple HIG：playing-audio / playing-video / sliders / liquid-glass） */
.detail-preview.mp-host{
  max-height:none;
  overflow:visible;
  text-align:left;
}
.mp-player{
  position:relative;
  user-select:none;
  -webkit-user-select:none;
  font-family:inherit;
}
.mp-player.mp-video{
  background:#0a0b0f;
  border-radius:12px;
  border:1px solid rgba(255,255,255,.1);
  box-shadow:0 12px 32px rgba(0,0,0,.32);
  overflow:visible;
}
.mp-video-stage{
  position:relative;
  display:flex;
  align-items:center;
  justify-content:center;
  background:#0a0b0f;
  border-radius:11px;
  overflow:hidden;
  cursor:pointer;
}
.mp-video-stage video{
  display:block;
  width:100%;
  max-height:460px;
  border-radius:0;
  object-fit:contain;
  background:#0a0b0f;
}
.mp-player.mp-video:fullscreen,
.mp-player.mp-video:-webkit-full-screen{
  width:100vw;
  height:100vh;
  border-radius:0;
  border:none;
  display:flex;
  align-items:center;
  justify-content:center;
}
.mp-player.mp-video:fullscreen .mp-video-stage,
.mp-player.mp-video:-webkit-full-screen .mp-video-stage{
  width:100%;
  height:100%;
  border-radius:0;
}
.mp-player.mp-video:fullscreen .mp-video-stage video,
.mp-player.mp-video:-webkit-full-screen .mp-video-stage video{
  max-height:100vh;
}
.mp-center-btn{
  position:absolute;
  top:50%;
  left:50%;
  transform:translate(-50%,-50%) scale(1);
  width:60px;
  height:60px;
  border-radius:50%;
  border:1px solid rgba(255,255,255,.26);
  background:rgba(20,24,34,.52);
  color:#f5f6f8;
  display:inline-flex;
  align-items:center;
  justify-content:center;
  cursor:pointer;
  -webkit-backdrop-filter:blur(22px) saturate(160%);
  backdrop-filter:blur(22px) saturate(160%);
  box-shadow:0 12px 32px rgba(0,0,0,.36),inset 0 1px 0 rgba(255,255,255,.28);
  transition:opacity 200ms var(--ease-out),transform 180ms var(--ease-out),background 150ms ease;
  z-index:2;
}
.mp-center-btn:hover{
  background:rgba(30,35,48,.66);
  transform:translate(-50%,-50%) scale(1.06);
}
.mp-center-btn:active{transform:translate(-50%,-50%) scale(.96);}
.mp-center-btn svg{width:24px;height:24px;margin-left:2px;}
.mp-player.is-playing .mp-center-btn{
  opacity:0;
  pointer-events:none;
  transform:translate(-50%,-50%) scale(.9);
}
.mp-player.mp-audio{
  max-width:560px;
  margin:0 auto;
  padding:26px 20px 18px;
  border-radius:16px;
  background:#1b1d22;
  border:1px solid rgba(255,255,255,.09);
  box-shadow:0 10px 28px rgba(0,0,0,.22);
}
.mp-audio-head{
  display:flex;
  flex-direction:column;
  align-items:center;
  text-align:center;
  margin-bottom:18px;
  gap:8px;
}
.mp-audio-art{
  color:var(--accent);
  opacity:.92;
  display:flex;
  align-items:center;
  justify-content:center;
}
.mp-audio-meta{
  display:inline-flex;
  align-items:center;
  gap:8px;
  font-size:12px;
  color:#a8b0bc;
  font-variant-numeric:tabular-nums;
}
.mp-audio-badge{
  padding:2px 8px;
  border-radius:999px;
  background:rgba(255,255,255,.07);
  border:1px solid rgba(255,255,255,.1);
  color:#d6dce6;
  font-size:11px;
  font-weight:500;
}
.mp-audio-badge.is-accent{
  background:rgba(var(--accent-rgb),.16);
  border-color:rgba(var(--accent-rgb),.42);
  color:var(--accent-2);
}
.mp-audio audio{display:none;}
.mp-controls{
  display:flex;
  flex-direction:column;
  gap:8px;
  padding:10px 12px 10px;
  border-radius:14px;
  background:rgba(18,21,29,.72);
  border:1px solid rgba(255,255,255,.18);
  -webkit-backdrop-filter:blur(24px) saturate(170%);
  backdrop-filter:blur(24px) saturate(170%);
  box-shadow:0 12px 28px rgba(0,0,0,.28),inset 0 1px 0 rgba(255,255,255,.22);
  color:#f3f4f6;
  transition:opacity 240ms var(--ease-out),transform 240ms var(--ease-out);
  z-index:4;
}
.mp-player.mp-video .mp-controls{
  position:absolute;
  left:10px;
  right:10px;
  bottom:10px;
}
.mp-player.mp-video.is-idle .mp-controls{
  opacity:0;
  transform:translateY(6px);
  pointer-events:none;
}
.mp-player.mp-video.is-idle .mp-video-stage{cursor:none;}
/* 自定义进度条：24px 热区 + 底轨/缓冲/播放三层 + 悬浮时间气泡 */
.mp-progress{
  position:relative;
  height:24px;
  display:flex;
  align-items:center;
  cursor:pointer;
  touch-action:none;
  outline:none;
}
.mp-progress:focus-visible .mp-track{
  box-shadow:0 0 0 2px rgba(var(--accent-rgb),.55);
}
.mp-track{
  position:relative;
  width:100%;
  height:5px;
  border-radius:999px;
  background:rgba(255,255,255,.18);
  transition:height 140ms var(--ease-out);
}
.mp-progress:hover .mp-track,
.mp-progress.is-dragging .mp-track{height:7px;}
.mp-buf{
  position:absolute;
  left:0;
  top:0;
  bottom:0;
  width:0%;
  border-radius:inherit;
  background:rgba(255,255,255,.28);
  pointer-events:none;
}
.mp-fill{
  position:absolute;
  left:0;
  top:0;
  bottom:0;
  width:0%;
  border-radius:inherit;
  background:var(--accent);
  pointer-events:none;
}
.mp-thumb{
  position:absolute;
  top:50%;
  left:0%;
  width:14px;
  height:14px;
  border-radius:50%;
  background:#fff;
  box-shadow:0 1px 6px rgba(0,0,0,.42),0 0 0 1px rgba(0,0,0,.1);
  transform:translate(-50%,-50%) scale(.72);
  opacity:0;
  transition:transform 140ms var(--ease-out),opacity 140ms var(--ease-out);
  pointer-events:none;
}
.mp-progress:hover .mp-thumb,
.mp-progress:focus-visible .mp-thumb,
.mp-progress.is-dragging .mp-thumb,
.mp-player.mp-audio .mp-thumb{
  opacity:1;
  transform:translate(-50%,-50%) scale(1);
}
.mp-progress.is-dragging .mp-thumb{
  transform:translate(-50%,-50%) scale(1.18);
}
.mp-hover-tip{
  position:absolute;
  bottom:26px;
  left:0%;
  transform:translateX(-50%) translateY(3px);
  padding:3px 7px;
  border-radius:6px;
  background:rgba(16,18,24,.9);
  border:1px solid rgba(255,255,255,.16);
  color:#f3f4f6;
  font-size:11px;
  font-weight:500;
  line-height:1.2;
  font-variant-numeric:tabular-nums;
  white-space:nowrap;
  opacity:0;
  pointer-events:none;
  transition:opacity 120ms ease,transform 120ms ease;
}
.mp-hover-tip.is-visible{
  opacity:1;
  transform:translateX(-50%) translateY(0);
}
.mp-row{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
  min-height:30px;
}
.mp-group{
  display:inline-flex;
  align-items:center;
  gap:6px;
  min-width:0;
}
.mp-btn{
  display:inline-flex;
  align-items:center;
  justify-content:center;
  gap:4px;
  min-width:30px;
  height:30px;
  padding:0 7px;
  border-radius:8px;
  border:1px solid transparent;
  background:transparent;
  color:#eef0f4;
  font-size:12px;
  font-weight:500;
  line-height:1;
  cursor:pointer;
  transition:background 130ms ease,color 130ms ease,border-color 130ms ease,transform 100ms ease;
  font-variant-numeric:tabular-nums;
  white-space:nowrap;
}
.mp-btn:hover{background:rgba(255,255,255,.11);}
.mp-btn:active{transform:scale(.94);}
.mp-btn:focus-visible{outline:none;border-color:rgba(var(--accent-rgb),.7);box-shadow:0 0 0 2px rgba(var(--accent-rgb),.35);}
.mp-btn svg{width:16px;height:16px;display:block;flex:none;}
.mp-btn.mp-icon-btn{padding:0;width:30px;}
.mp-btn.mp-pill-btn{
  height:26px;
  padding:0 9px;
  border-radius:999px;
  border-color:rgba(255,255,255,.14);
  background:rgba(255,255,255,.06);
  font-size:11.5px;
}
.mp-btn.mp-pill-btn:hover{
  background:rgba(255,255,255,.14);
  border-color:rgba(255,255,255,.22);
}
.mp-btn.mp-pill-btn.is-active{
  background:rgba(var(--accent-rgb),.22);
  border-color:rgba(var(--accent-rgb),.55);
  color:var(--accent-2);
}
.mp-time{
  font-size:12px;
  color:#d3d7df;
  font-variant-numeric:tabular-nums;
  white-space:nowrap;
  padding:0 2px;
}
.mp-time .mp-sep{color:#8c93a0;margin:0 3px;}
.mp-vol-wrap{
  display:inline-flex;
  align-items:center;
  gap:4px;
}
.mp-vol{
  position:relative;
  width:64px;
  height:24px;
  display:flex;
  align-items:center;
  cursor:pointer;
  touch-action:none;
  outline:none;
}
.mp-vol:focus-visible .mp-vol-track{box-shadow:0 0 0 2px rgba(var(--accent-rgb),.55);}
.mp-vol-track{
  position:relative;
  width:100%;
  height:4px;
  border-radius:999px;
  background:rgba(255,255,255,.2);
}
.mp-vol-fill{
  position:absolute;
  left:0;
  top:0;
  bottom:0;
  width:100%;
  border-radius:inherit;
  background:#f3f4f6;
  pointer-events:none;
}
.mp-vol-thumb{
  position:absolute;
  top:50%;
  left:100%;
  width:11px;
  height:11px;
  border-radius:50%;
  background:#fff;
  box-shadow:0 1px 4px rgba(0,0,0,.4);
  transform:translate(-50%,-50%);
  pointer-events:none;
}
.mp-speed-wrap{position:relative;}
.mp-speed-menu{
  position:absolute;
  right:0;
  bottom:calc(100% + 8px);
  min-width:116px;
  padding:5px;
  border-radius:12px;
  background:rgba(20,24,34,.82);
  border:1px solid rgba(255,255,255,.22);
  -webkit-backdrop-filter:blur(26px) saturate(180%);
  backdrop-filter:blur(26px) saturate(180%);
  box-shadow:0 16px 36px rgba(0,0,0,.42),inset 0 1px 0 rgba(255,255,255,.24);
  display:flex;
  flex-direction:column;
  gap:2px;
  z-index:20;
  opacity:0;
  transform:translateY(6px) scale(.96);
  transform-origin:bottom right;
  pointer-events:none;
  transition:opacity 160ms var(--ease-out),transform 180ms var(--ease-out);
}
.mp-speed-menu.is-open{
  opacity:1;
  transform:translateY(0) scale(1);
  pointer-events:auto;
}
.mp-speed-item{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:10px;
  width:100%;
  padding:6px 10px;
  border:none;
  border-radius:7px;
  background:transparent;
  color:#e9ecf1;
  font-size:12.5px;
  font-weight:500;
  font-variant-numeric:tabular-nums;
  cursor:pointer;
  text-align:left;
  transition:background 110ms ease;
}
.mp-speed-item:hover{background:rgba(255,255,255,.12);}
.mp-speed-item.is-selected{
  background:rgba(var(--accent-rgb),.22);
  color:var(--accent-2);
}
.mp-speed-item svg{width:13px;height:13px;opacity:0;}
.mp-speed-item.is-selected svg{opacity:1;}
.mp-speed-note{
  margin-top:3px;
  padding:5px 8px 3px;
  border-top:1px solid rgba(255,255,255,.1);
  font-size:10.5px;
  line-height:1.35;
  color:#a8b0bc;
}
html[data-display-mode="glass"] .mp-player.mp-audio{
  background:rgba(255,255,255,calc(.035 * var(--glass-d)));
  border-color:rgba(255,255,255,.14);
}
html[data-display-mode="glass"] .mp-controls,
html[data-display-mode="glass"] .mp-speed-menu{
  background:rgba(18,21,30,calc(.52 * var(--glass-d)));
  -webkit-backdrop-filter:blur(calc(26px * var(--glass-blur-k))) saturate(180%);
  backdrop-filter:blur(calc(26px * var(--glass-blur-k))) saturate(180%);
}
@media (max-width:600px){
  .mp-vol{display:none;}
  .mp-player.mp-audio{padding:20px 12px 14px;}
  .mp-player.mp-video .mp-controls{left:6px;right:6px;bottom:6px;padding:8px 10px;}
  .mp-btn{min-width:32px;height:32px;}
}
@media (prefers-reduced-transparency:reduce){
  .mp-controls,.mp-speed-menu,.mp-center-btn{
    background:#151820;
    -webkit-backdrop-filter:none;
    backdrop-filter:none;
  }
}
@supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px))){
  .mp-controls,.mp-speed-menu,.mp-center-btn{
    background:#151820;
    -webkit-backdrop-filter:none;
    backdrop-filter:none;
  }
}
@media (prefers-contrast:more){
  .mp-controls,.mp-speed-menu{
    background:rgba(10,11,14,.94);
    border-color:rgba(255,255,255,.5);
  }
}
  `);

  return c;
}

export function buildBodyHtml() {
  let b = '';

  // Toast container
  b += '<div class="toast-container" id="toastContainer" role="status" aria-live="polite" aria-atomic="false"></div>\n';

  // 拖拽落点提示（全窗口，平时不可见）
  b += block(String.raw`
<div class="drop-hint" id="dropHint" aria-hidden="true">
  <div class="drop-hint-inner">
    <div class="drop-hint-icon">
      <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
    </div>
    <div class="drop-hint-title">松开即可上传</div>
    <div class="drop-hint-path">上传到 <b id="dropHintPath">根目录</b></div>
  </div>
</div>
  `);

  // Context menu (hidden)
  b += '<div class="context-menu" id="contextMenu"></div>\n';

  // ===== Login page =====
  b += block(String.raw`
<div class="login-page" id="loginPage">
  <div class="login-card">
    <div class="logo">
      __SITE_LOGO__
      __SITE_TITLE__
    </div>
    <div class="subtitle">__SITE_SUBTITLE__</div>
    <input type="text" id="loginUsername" placeholder="用户名" autocomplete="username">
    <input type="password" id="loginPassword" placeholder="密码" autocomplete="current-password">
    <!--TSBEGIN-->
    <div id="turnstileWrap" data-sitekey="__TURNSTILE_SITE_KEY__" style="margin-bottom:14px;display:none;justify-content:center;">
      <div id="turnstileWidget"></div>
    </div>
    <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
    <!--TSEND-->
    <button class="btn btn-primary" id="loginBtn">登录</button>
    <button class="btn btn-outline" id="passkeyLoginBtn" style="width:100%;margin-top:8px;justify-content:center;">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 2l-2 2"/><circle cx="7.5" cy="15.5" r="5.5"/><path d="M11.5 11.5L19 4l3 3-3 3-2-2-2 2-2-2"/></svg>
      通行密钥登录
    </button>
  `);
  // 登录成功态：盖住表单区，显示对勾 + 方式 + 倒计时，2 秒后进首页
  b += block(String.raw`
    <div class="login-success" id="loginSuccess">
      <div class="ls-icon">
        <svg viewBox="0 0 52 52" width="52" height="52" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><circle cx="26" cy="26" r="23"/><path d="M15 27l7 7 15-16"/></svg>
      </div>
      <div class="ls-text" id="loginSuccessText"></div>
      <div class="ls-countdown" id="loginCountdown"></div>
    </div>
  </div>
</div>

  `);
  // ===== Main app page (initially hidden) =====
  b += '<div id="appPage" class="hidden">\n';
  b += '\n';
  // Header
  b += block(String.raw`
<div class="header">
  <div class="header-logo">
    __SITE_LOGO__
    <span id="headerTitle">__SITE_TITLE__</span>
  </div>
  <div class="header-actions">
    <span class="header-user" id="headerUser"></span>
    <button class="btn btn-outline btn-sm" id="mySharesBtn" style="display:none;" title="管理我创建的分享链接">我的分享</button>
    <button class="btn btn-outline btn-sm" id="adminBtn" style="display:none;">⚙ 设置</button>
    <button class="btn btn-outline btn-sm" id="headerLoginBtn" style="display:none;" title="登录">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" y1="12" x2="3" y2="12"/></svg>
      登录
    </button>
    <button class="btn btn-outline btn-sm" id="logoutBtn">登出</button>
  </div>
</div>
  `);

  // 吸顶区：面包屑 + 操作栏 + 存储用量条（整块固定，长列表滚动时操作与用量始终可见）
  b += '<div class="topstack">\n';

  // Breadcrumb
  b += '<div class="toolbar" style="padding-bottom:8px;">\n';
  b += '  <div class="breadcrumb" id="breadcrumb"></div>\n';
  b += '</div>\n';

  // Toolbar
  b += block(String.raw`
<div class="toolbar" style="padding-top:8px;">
  <div class="toolbar-left">
    <label class="btn btn-primary upload-label" id="uploadBtn">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
      上传文件
      <input type="file" id="fileInput" multiple>
    </label>
    <button type="button" class="btn btn-outline btn-sm" id="folderUploadBtn" title="选择文件夹，再勾选要上传的文件">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/><polyline points="12 11 12 17"/><polyline points="9 14 12 11 15 14"/></svg>
      上传文件夹
    </button>
    <input type="file" id="folderInput" webkitdirectory multiple style="display:none;">
    <button class="btn btn-outline btn-sm" id="newFolderBtn" title="新建文件夹">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/><line x1="12" y1="11" x2="12" y2="17"/><line x1="9" y1="14" x2="15" y2="14"/></svg>
      新建文件夹
    </button>
    <button class="btn btn-outline btn-sm" id="selectAllFilesBtn" title="选择当前列表中的全部文件">全选</button>
    <button class="btn btn-outline btn-sm" id="zipDownloadBtn" title="先勾选要打包的文件" disabled>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8v13H3V8"/><path d="M1 3h22v5H1z"/><path d="M10 12h4"/></svg>
      <span id="zipBtnLabel">打包下载</span>
    </button>
  </div>
  <div class="toolbar-right">
    <div class="search-box" id="searchBox">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
      <input type="text" id="searchInput" placeholder="搜索文件名" autocomplete="off" spellcheck="false">
      <button type="button" class="search-clear" id="searchClearBtn" style="display:none;" title="清除">×</button>
    </div>
    <button class="btn btn-outline btn-sm" id="transferBtn" title="设备互传（点对点直传文件）">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>
      互传
    </button>
    <button class="btn btn-outline btn-sm" id="requestBtn" title="文件请求">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
      文件请求
    </button>
    <button class="btn btn-outline btn-sm" id="refreshBtn" title="刷新">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 11-2.12-9.36L23 10"/></svg>
      刷新
    </button>
  </div>
</div>

  `);
  // Storage bar（并入吸顶区：滚动时用量条常驻）
  b += block(String.raw`
<div class="storage-bar" id="storageBar">
  <div class="storage-row">
    <span class="rolltext" id="storageLabel"><span class="rt-cur">存储</span><span class="rt-next"></span></span>
    <div class="storage-track"><div id="storageBarFill"></div></div>
    <span class="storage-value"><span class="rolltext" id="storageText" title="正在读取存储用量"><span class="rt-cur">—</span><span class="rt-next"></span></span><span class="pct-sign hidden" id="storagePct">%</span></span>
    <span id="storageSrcWrap" class="storage-src-wrap hidden">
      <select id="storageSrcSel" aria-label="存储源"></select>
    </span>
  </div>
</div>
  `);
  b += '</div>\n';  // end topstack

  // Drop zone
  b += '<div class="drop-zone" id="dropZone">\n';
  b += '  <div class="drop-zone-text">\u5c06\u6587\u4ef6\u62d6\u653e\u5230\u6b64\u5904 <strong>\u4e0a\u4f20</strong></div>\n';
  b += '</div>\n';

  // Upload status

  // Main area
  b += block(String.raw`
<div id="mainContent" style="min-height:300px;">
  <div class="loading"><div class="spinner"></div><p style="margin-top:16px;">加载中...</p></div>
</div>

  `);
  // File detail view (hidden by default)
  b += block(String.raw`
<div id="detailView" class="hidden" style="padding:24px;max-width:800px;margin:0 auto;">
  <div style="margin-bottom:8px;">
    <button class="btn btn-outline btn-sm" id="detailBackBtn">← 返回</button>
  </div>
  <p id="detailPageTitle" style="font-size:18px;font-weight:600;color:#e6e6e6;margin-bottom:16px;">文件预览页</p>
  <div id="detailContent"></div>
</div>
  `);

  b += '</div>\n';  // end appPage

  // Delete confirmation modal
  b += block(String.raw`
<div class="modal-overlay" id="deleteModal" style="display:none;">
  <div class="modal">
    <h3>确认删除</h3>
    <p id="deleteModalMsg">确定要删除这个文件吗？此操作不可撤销。</p>
    <div class="modal-actions">
      <button class="btn btn-outline" id="deleteCancelBtn">取消</button>
      <button class="btn btn-danger" id="deleteConfirmBtn">删除</button>
    </div>
  </div>
</div>
  `);

  // Move modal（文件夹选择器，替代原来的手输路径）
  b += block(String.raw`
<div class="modal-overlay" id="moveModal" style="display:none;">
  <div class="modal move-modal">
    <h3>移动到</h3>
    <div class="move-path" id="movePath"></div>
    <div class="move-list" id="moveFolderList"></div>
    <div class="modal-actions">
      <button class="btn btn-outline" id="moveCancelBtn">取消</button>
      <button class="btn btn-primary" id="moveConfirmBtn">移动到此处</button>
    </div>
  </div>
</div>
  `);

  // 跨源投递 modal（管理员）：服务端把文件直接复制/移动到另一个存储源，不经过本机
  b += block(String.raw`
<div class="modal-overlay" id="deliverModal" style="display:none;">
  <div class="modal deliver-modal">
    <h3>跨源投递</h3>
    <p class="deliver-file" id="deliverFileName"></p>
    <div class="deliver-route">
      <div class="deliver-end">
        <span class="deliver-cap">来源存储源</span>
        <span class="deliver-from" id="deliverFromName"></span>
      </div>
      <span class="deliver-arrow" aria-hidden="true">→</span>
      <div class="deliver-end">
        <label class="deliver-cap" for="deliverTo">投递到</label>
        <div id="deliverTargetSlot"></div>
      </div>
    </div>
    <label class="check-row deliver-keep"><input type="checkbox" id="deliverKeep" checked> 保留来源文件（取消勾选 = 移动）</label>
    <p class="hint deliver-hint">由服务器直接把文件送到目标存储源，不经过当前设备；目标源已有同名文件时不会覆盖。</p>
    <div class="modal-actions">
      <button class="btn btn-outline" id="deliverCancelBtn">取消</button>
      <button class="btn btn-primary" id="deliverConfirmBtn">开始投递</button>
    </div>
  </div>
</div>
  `);

  // New folder modal
  b += block(String.raw`
<div class="modal-overlay" id="newFolderModal" style="display:none;">
  <div class="modal">
    <h3>新建文件夹</h3>
    <input type="text" id="newFolderInput" placeholder="输入文件夹名称..." maxlength="200">
    <div class="modal-actions" style="margin-top:16px;">
      <button class="btn btn-outline" id="newFolderCancelBtn">取消</button>
      <button class="btn btn-primary" id="newFolderConfirmBtn">创建</button>
    </div>
  </div>
</div>
  `);

  // 文件夹上传选择页：列出所选文件夹的目录树，勾选文件/文件夹后开始上传
  b += block(String.raw`
<div class="modal-overlay" id="folderUploadModal" style="display:none;">
  <div class="modal fu-modal">
    <h3>选择要上传的文件</h3>
    <div class="fu-summary">
      <div class="fu-dest" id="folderUploadDest"></div>
      <div class="fu-count" id="folderUploadCount"></div>
    </div>
    <div class="fu-tools">
      <button class="btn btn-outline btn-sm" id="folderSelectAllBtn">全选</button>
      <span class="fu-hint">全选会连同文件夹一起上传；也可以只勾选部分文件</span>
    </div>
    <div class="fu-list" id="folderUploadList"></div>
    <div class="modal-actions">
      <button class="btn btn-outline" id="folderUploadCancelBtn">取消</button>
      <button class="btn btn-primary" id="folderUploadConfirmBtn">开始上传</button>
    </div>
  </div>
</div>
  `);

  // Rename / Move modal
  b += block(String.raw`
<div class="modal-overlay" id="renameModal" style="display:none;">
  <div class="modal">
    <h3 id="renameModalTitle">重命名</h3>
    <p id="renameModalHint" style="margin-bottom:8px;word-break:break-all;font-size:12px;"></p>
    <input type="text" id="renameInput" maxlength="500">
    <div class="modal-actions" style="margin-top:16px;">
      <button class="btn btn-outline" id="renameCancelBtn">取消</button>
      <button class="btn btn-primary" id="renameConfirmBtn">确定</button>
    </div>
  </div>
</div>
  `);

  // 设置面板（用户 / 文件 / 存储 / 安全）
  b += block(String.raw`
<div class="modal-overlay" id="adminModal" style="display:none;">
  <div class="modal settings-panel">
    <div class="settings-head">
      <h3>设置</h3>
      <div class="settings-head-right">
        <button class="settings-close" id="adminCloseBtn" aria-label="关闭设置" title="关闭（Esc）">✕</button>
      </div>
    </div>
    <div class="settings-body">
      <nav class="settings-nav">
        <button class="settings-nav-btn active" data-pane="users" onclick="switchSettingsPane('users')">用户</button>
        <button class="settings-nav-btn" data-pane="files" onclick="switchSettingsPane('files')">文件</button>
        <button class="settings-nav-btn" data-pane="storage" onclick="switchSettingsPane('storage')">存储</button>
        <button class="settings-nav-btn" data-pane="webdav" onclick="switchSettingsPane('webdav')">WebDAV</button>
        <button class="settings-nav-btn" data-pane="appearance" onclick="switchSettingsPane('appearance')">外观</button>
        <button class="settings-nav-btn" data-pane="security" onclick="switchSettingsPane('security')">安全</button>
        <button class="settings-nav-btn" data-pane="passkeys" onclick="switchSettingsPane('passkeys')">通行密钥</button>
      </nav>
      <div class="settings-content">
  `);

  // —— 用户 ——
  b += block(String.raw`
        <section class="settings-pane" id="paneUsers">
          <div class="card">
            <h4>用户</h4>
            <p class="hint">admin 是虚拟账号（凭据在环境变量里），不在这张表里。</p>
            <div id="adminUserTable"></div>
          </div>
          <div class="card">
            <h4>添加用户</h4>
            <div class="field"><label>用户名</label><input type="text" id="newUsername" maxlength="50" placeholder="1–50 个字符"></div>
            <div class="field"><label>密码</label><input type="password" id="newUserPassword" placeholder="至少 4 位"></div>
            <div class="btn-row">
              <button class="btn btn-primary btn-sm" id="addUserBtn">添加用户</button>
            </div>
          </div>
        </section>
  `);

  // —— 文件 ——
  b += block(String.raw`
        <section class="settings-pane hidden" id="paneFiles">
          <div class="card">
            <h4>全部文件</h4>
            <p class="hint">管理员视角：所有用户上传的文件、归属与公开状态。点「设为公开/私有」即时生效。</p>
            <div id="adminFileTable" class="settings-scroll"></div>
          </div>
        </section>
  `);

  // —— 存储 ——
  b += block(String.raw`
        <section class="settings-pane hidden" id="paneStorage">
          <div class="card">
            <h4>存储源</h4>
            <p class="hint">用户、分享、文件索引这些「控制面」永远在 D1；这里管的是<b>文件字节</b>放在哪些源上。上传只会写入<b>主页当前显示的那个源</b>；已有文件按各自记录的源读取，改这里不会让旧文件失联。</p>
            <div id="storageSourceList" class="src-list"></div>
            <p class="hint" style="margin-top:10px;">要换上传位置：用主页右上角进度条旁边的选择器切换当前显示源。想把已有文件搬到另一个源，可在文件上使用「跨源投递」——服务器直接搬运，不经过你的电脑。</p>
          </div>
          <div class="card" id="s3Card">
            <h4 id="s3FormTitle">添加 S3 存储源</h4>
            <p class="hint">支持 AWS S3、R2 的 S3 端点、MinIO、Backblaze B2 等。密钥用 AES-GCM 加密后存进 D1，页面只回显打码后的 Access Key。<b>保存配置不会自动切换当前显示源</b>，要使用它，请在主页右上角的选择器里切过去。</p>
            <div class="field"><label>名字（用于区分多个源）</label><input type="text" id="s3Name" maxlength="40" placeholder="例如：备份桶" autocomplete="off"></div>
            <div class="field"><label>Endpoint</label><input type="text" id="s3Endpoint" placeholder="https://xxx.r2.cloudflarestorage.com" autocomplete="off"></div>
            <div class="field-row">
              <div class="field"><label>Region</label><input type="text" id="s3Region" placeholder="auto / us-east-1"></div>
              <div class="field"><label>桶名</label><input type="text" id="s3Bucket" placeholder="my-bucket"></div>
            </div>
            <div class="field"><label>Access Key ID</label><input type="text" id="s3AccessKey" autocomplete="off"></div>
            <div class="field"><label>Secret Access Key</label><input type="password" id="s3SecretKey" autocomplete="new-password" placeholder="留空 = 沿用已保存的密钥"></div>
            <label class="check-row"><input type="checkbox" id="s3PathStyle" checked> 使用 path-style 寻址（R2 / MinIO / B2 需要；AWS 可取消）</label>
            <div class="btn-row">
              <button class="btn btn-primary btn-sm" id="storageSaveBtn">保存存储源</button>
              <button class="btn btn-outline btn-sm" id="storageTestBtn">测试连接</button>
              <button class="btn btn-outline btn-sm hidden" id="storageCancelBtn">取消编辑</button>
            </div>
          </div>
        </section>
  `);

  // —— WebDAV ——
  b += block(String.raw`
        <section class="settings-pane hidden" id="paneWebdav">
          <div class="card">
            <h4>WebDAV 服务</h4>
            <p class="hint">开启后可以用 Windows 资源管理器 / macOS Finder / rclone 等把网盘挂载成网络驱动器。默认关闭，需要在这里手动启用；关闭后所有 WebDAV 链接都会失效。</p>
            <label class="check-row"><input type="checkbox" id="webdavEnabled"> 启用 WebDAV 服务</label>
          </div>
          <div class="card">
            <h4>连接时进入的存储源</h4>
            <p class="hint">单选。选中的源用下面标着「主链接」的地址；其它源也各有自己的链接，连对应链接就进入那个源。</p>
            <div class="field"><label>连接 WebDAV 时进入的存储源</label><select id="webdavMainSrc"></select></div>
          </div>
          <div class="card">
            <h4>WebDAV 链接</h4>
            <p class="hint">每条链接都可以自定义：以 / 开头，只能用字母数字 . _ ~ - 和 /（如 /dav、/my-files）。完整地址 = 当前网站域名 + 这里的路径；链接之间不能相同或互相包含。</p>
            <div id="webdavPathList" class="wd-path-list"></div>
          </div>
          <div class="card">
            <h4>连接时的用户名和密码</h4>
            <p class="hint">用户名留空 = 用网盘账号密码（admin / 普通用户）。设置了自定义用户名后，WebDAV 只接受这一组凭据（管理员权限）；密码留空 = 沿用已保存的密码。</p>
            <div class="field"><label>用户名</label><input type="text" id="webdavUsername" maxlength="64" autocomplete="off" placeholder="留空 = 用网盘账号"></div>
            <div class="field"><label>密码</label><input type="password" id="webdavPassword" maxlength="128" autocomplete="new-password" placeholder="留空 = 沿用已保存的密码"></div>
            <div class="btn-row">
              <button class="btn btn-primary btn-sm" id="webdavSaveBtn">保存 WebDAV 设置</button>
            </div>
          </div>
        </section>
  `);

  // —— 外观 / 安全 ——
  b += block(String.raw`
        <section class="settings-pane hidden" id="paneAppearance">
          <div class="card">
            <h4>显示模式</h4>
            <p class="hint">默认模式保持现在的深色界面。毛玻璃模式给整套界面换上可透视的磨砂材质：顶栏、列表、卡片、弹窗、菜单、输入框与按钮都会透出背后的光晕并做背景虚化。点一下立即生效，不用点保存。</p>
            <div class="display-mode-seg" id="displayModeSeg" role="radiogroup" aria-label="显示模式">
              <label class="seg-opt"><input type="radio" name="displayMode" value="default"><span>默认模式</span></label>
              <label class="seg-opt"><input type="radio" name="displayMode" value="glass"><span>毛玻璃模式</span></label>
            </div>
            <div class="glass-thickness" id="glassThicknessRow" hidden>
              <div class="glass-thickness-head">
                <label for="glassThickness">玻璃厚度</label>
                <span class="glass-thickness-val" id="glassThicknessVal">50% · 适中</span>
              </div>
              <input type="range" class="glass-range" id="glassThickness" min="0" max="100" step="1" value="50" aria-label="玻璃厚度">
              <div class="glass-thickness-ends"><span>更通透</span><span>更厚实</span></div>
            </div>
          </div>
          <div class="card">
            <h4>通知样式</h4>
            <p class="hint">默认模式保留右上角的通知卡片。岛型模式把通知收进屏幕顶部中央的毛玻璃胶囊岛：外圈有一层细描边，会先以小胶囊出现再展开，左边是色块类型图标，右边是通知内容（例如「已上传」），几秒后收束淡出。连续通知会在同一个岛里原地更新，不堆叠，也不挡住正在做的事。</p>
            <div class="display-mode-seg" id="notificationStyleSeg" role="radiogroup" aria-label="通知样式">
              <label class="seg-opt"><input type="radio" name="notificationStyle" value="default"><span>默认模式</span></label>
              <label class="seg-opt"><input type="radio" name="notificationStyle" value="island"><span>岛型模式</span></label>
            </div>
            <div class="notify-preview-row">
              <button type="button" class="btn btn-outline btn-sm" id="notifyPreviewBtn">预览通知</button>
              <span class="hint">切换后立即生效并自动保存；点「预览通知」看看当前样式下的「已上传」。</span>
            </div>
          </div>
          <div class="card">
            <h4>主题色</h4>
            <p class="hint">影响按钮、链接、选中态、进度条等所有强调色。</p>
            <div class="accent-swatches" id="accentSwatches">
              <button class="accent-dot" type="button" data-color="#f5923e" style="--dot:#f5923e" title="默认橙"></button>
              <button class="accent-dot" type="button" data-color="#3b82f6" style="--dot:#3b82f6" title="蓝"></button>
              <button class="accent-dot" type="button" data-color="#2ea043" style="--dot:#2ea043" title="绿"></button>
              <button class="accent-dot" type="button" data-color="#a371f7" style="--dot:#a371f7" title="紫"></button>
              <button class="accent-dot" type="button" data-color="#e5534b" style="--dot:#e5534b" title="红"></button>
              <button class="accent-dot" type="button" data-color="#1db4a3" style="--dot:#1db4a3" title="青"></button>
            </div>
            <div class="field" style="margin-top:14px;">
              <label>自定义（#RRGGBB）</label>
              <input type="text" id="accentHex" maxlength="7" spellcheck="false" placeholder="#f5923e">
            </div>
          </div>
          <div class="card">
            <h4>标题</h4>
            <p class="hint">站点标题同时用于浏览器标签、顶栏与登录页；副标题只出现在登录页，可留空。</p>
            <div class="field"><label>站点标题</label><input type="text" id="siteTitle" maxlength="40" placeholder="Fireank Drive"></div>
            <div class="field"><label>副标题（可留空）</label><input type="text" id="siteSubtitle" maxlength="80" placeholder="powered by Fireank"></div>
          </div>
          <div class="card">
            <h4>站点图标</h4>
            <p class="hint">显示在左上角和浏览器标签（favicon）上。PNG / JPG / WebP / SVG / ICO 都行，上限 1 MB。</p>
            <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;">
              <img id="siteIconPreview" alt="站点图标" src="/favicon" style="width:44px;height:44px;border-radius:8px;object-fit:cover;background:#131313;border:1px solid #30363d;">
              <input type="file" id="siteIconFile" accept="image/*" style="display:none;">
              <button class="btn btn-outline btn-sm" id="siteIconPickBtn">选择图片</button>
              <button class="btn btn-primary btn-sm" id="siteIconSaveBtn" style="display:none;">上传并应用</button>
              <button class="btn btn-outline btn-sm" id="siteIconResetBtn">恢复默认图标</button>
            </div>
          </div>
          <div class="card">
            <div class="btn-row">
              <button class="btn btn-primary btn-sm" id="appearanceSaveBtn">保存</button>
              <button class="btn btn-outline btn-sm" id="appearanceResetBtn">恢复默认</button>
            </div>
            <p class="hint" style="margin-top:10px;">显示模式、玻璃厚度与通知样式点一下即时生效并自动保存；主题色、标题、站点图标仍点「保存」后生效。其它已打开的标签页刷新后同步。</p>
          </div>
        </section>

        <section class="settings-pane hidden" id="paneSecurity">
          <div class="card">
            <h4>安全状态</h4>
            <div id="securityStatus" class="kv-row"></div>
          </div>
  `);
  // 管理员密码哈希生成器：仅在「未设置 ADMIN_PASSWORD_HASH」时显示（后端回传 security 状态决定）
  b += block(String.raw`
          <div id="hashGenSection" class="card hidden">
            <h4>管理员密码哈希</h4>
            <p class="hint">
              当前 admin 密码是<b>明文</b>存放在环境变量 <code>ADMIN_PASSWORD</code> 里、并由明文比对的。点下面的一键按钮，服务器会读出<b>该变量的当前值</b>算出哈希，<b>直接启用</b>（存进 D1，立即生效，不用再去后台填变量）。
            </p>
            <div class="btn-row">
              <button class="btn btn-primary btn-sm" id="hashGenBtn">生成并启用</button>
              <button class="btn btn-outline btn-sm hidden" id="hashRevertBtn">回退为明文校验</button>
            </div>
            <div id="hashGenApplied" class="hidden" style="margin-top:10px;font-size:12px;color:#3fb950;line-height:1.8;">
              ✓ 已启用哈希校验（存在 D1，环境变量 <code>ADMIN_PASSWORD_HASH</code> 仍优先于这里）
            </div>
            <div id="hashGenResult" class="hidden" style="margin-top:12px;">
              <p style="font-size:12px;color:#8b949e;margin-bottom:6px;">备份用（已经生效，一般不用再填到别处）：</p>
              <textarea id="hashGenValue" readonly rows="3" style="width:100%;font-family:ui-monospace,Consolas,monospace;font-size:11px;line-height:1.5;background:#0d1117;border:1px solid #30363d;border-radius:4px;color:#e6e6e6;padding:8px;resize:vertical;box-sizing:border-box;"></textarea>
              <button class="btn btn-outline btn-sm" id="hashGenCopyBtn" style="margin-top:6px;">复制</button>
              <p style="font-size:12px;color:#d29922;line-height:1.7;margin-top:10px;">
                ⚠ 这串对应的是<b>当前 <code>ADMIN_PASSWORD</code> 的值</b>——要换成别的密码，请先改 <code>ADMIN_PASSWORD</code>、重新部署后再回来生成（面板生成会覆盖上一次的）。<br>
                请只在自己的设备上操作：该哈希会经网络返回到本页面（不能直接用于登录，但理论上可被离线穷举）。想完全不经网络，用命令行 <code>node tools/hash-admin-password.mjs</code>。
              </p>
              <p style="font-size:12px;color:#8b949e;line-height:1.8;margin-top:8px;">
                想把哈希存进环境变量（更严格：env 优先，删除 D1 记录也不影响）？可以复制上面这串，去 Cloudflare 后台 → 本 Worker → <b>设置</b> → <b>变量</b> → 添加 <code>ADMIN_PASSWORD_HASH</code>（类型选「加密」）。<br>
                <b>先别删 <code>ADMIN_PASSWORD</code></b>：没配 <code>TOKEN_SECRET</code> 时它还是会话签名密钥的来源。
              </p>
            </div>
          </div>
        </section>

        <section class="settings-pane hidden" id="panePasskeys">
          <div class="card">
            <h4>已注册的设备</h4>
            <p class="hint">用手机指纹 / 面容、Windows Hello 等本机验证方式登录，免输密码。凭据只保存在设备上，服务器只保存公钥。</p>
            <div id="passkeyList"></div>
          </div>
          <div class="card">
            <h4>注册新设备</h4>
            <div class="field"><label>名称（可选）</label><input type="text" id="passkeyLabel" maxlength="40" placeholder="如：我的小米手机"></div>
            <div class="btn-row">
              <button class="btn btn-primary btn-sm" id="passkeyRegisterBtn">注册此设备</button>
            </div>
          </div>
        </section>
      </div>
    </div>
  </div>
</div>
  `);

  // File request modal
  b += block(String.raw`
<div class="modal-overlay" id="requestModal" style="display:none;">
  <div class="modal" style="max-width:600px;max-height:85vh;">
    <h3>文件请求</h3>
    <p style="margin-bottom:12px;">生成一个链接，任何人打开后无需登录即可向你指定的目录提交文件。</p>
    <div style="border-top:1px solid #21262d;padding-top:14px;margin-bottom:14px;">
      <p style="font-size:13px;color:#8b949e;margin-bottom:10px;">新建请求</p>
      <input type="text" id="reqTitle" placeholder="标题（可选，如：收集班级照片）" maxlength="100" style="margin-bottom:8px;">
      <input type="text" id="reqFolder" placeholder="目标目录（留空 = 根目录）" maxlength="200" style="margin-bottom:8px;">
      <input type="text" id="reqCustomId" placeholder="自定义链接（可选，如 collect-2026）" maxlength="64" spellcheck="false" style="margin-bottom:8px;">
      <select id="reqExpiry" style="width:100%;padding:8px 10px;background:#131313;border:1px solid #4a4a4a;border-radius:4px;color:#e6e6e6;font-size:14px;margin-bottom:8px;outline:none;">
        <option value="24">1 天</option>
        <option value="168" selected>7 天</option>
        <option value="720">30 天</option>
        <option value="0">永久有效</option>
      </select>
      <button class="btn btn-primary btn-sm" id="reqCreateBtn">生成请求链接</button>
    </div>
    <div id="reqResult" style="margin-top:4px;"></div>
    <div id="reqList" style="max-height:300px;overflow-y:auto;"></div>
    <div class="modal-actions">
      <button class="btn btn-outline" id="reqCloseBtn">关闭</button>
    </div>
  </div>
</div>
  `);

  // 我的分享：列出并管理自己创建的分享链接（管理员可见全部），带浏览 / 下载计数
  b += block(String.raw`
<div class="modal-overlay" id="mySharesModal" style="display:none;">
  <div class="modal share-manage-modal">
    <h3>我的分享</h3>
    <p style="margin-bottom:12px;">这里列出你创建的分享链接及其浏览、下载次数。删除后链接立即失效。</p>
    <div id="mySharesList" class="share-manage-list"></div>
    <div class="modal-actions">
      <button class="btn btn-outline" id="mySharesCloseBtn">关闭</button>
    </div>
  </div>
</div>
  `);

  // Passkey 已并入设置面板的「通行密钥」分栏，不再单独开弹窗

  return b;
}

export function buildClientJs() {
  let js = '';

  // ===== State =====
  js += block(String.raw`
var currentUser = null;
var currentRole = null;
var adminSecurity = null;
var loginLocked = false;
  `);
  // 登录成功倒计时的句柄：登出时要能取消，否则会把用户又踢回首页
  js += block(String.raw`
var loginSuccessTimer = null;
var reqQuota = null;
var currentPrefix = "";
var currentFiles = [];
var loadSeq = 0;
var storageShownBytes = -1;
var nselOpen = null;
var selectedFile = null;
var renameTarget = null;
var ctxTarget = null;
var appSetupDone = false;
var zipSelectedFiles = {};
var zipBusy = false;
var folderUploadState = null;
var islandToastTimer = null;
var islandToastOutTimer = null;
  `);

  // 统一的菜单图标（内联 SVG + 等宽容器，保证各项文字对齐）
  js += block(String.raw`
var MI_ICONS = {
  open: '<path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/>',
  download: '<path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  preview: '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>',
  book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
  rename: '<path d="M17 3a2.828 2.828 0 114 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>',
  move: '<polyline points="15 14 20 9 15 4"/><path d="M4 20v-7a4 4 0 014-4h12"/>',
  deliver: '<polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 014-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 01-4 4H3"/>',
  del: '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/>'
};
function menuIcon(name) {
  return '<span class="mi-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + (MI_ICONS[name] || "") + '</svg></span>';
}
  `);

  // ===== Init =====
  js += 'document.addEventListener("DOMContentLoaded", function() {\n';
  js += '  console.log("R2 Drive build: ' + BUILD + '");\n';
  js += block(String.raw`
  setupLoginListeners();
  enhanceSelects(document);
  syncStickyOffset();
  // Handle share link: /s/<id> -> #share/<id>
  if (window.location.pathname.startsWith("/s/")) {
    var sid = window.location.pathname.replace("/s/", "").replace(/\/$/, "");
    if (sid) window.location.hash = "#share/" + sid;
  }
  // Handle file request link: /r/<id> -> #request/<id>
  if (window.location.pathname.startsWith("/r/")) {
    var rid = window.location.pathname.replace("/r/", "").replace(/\/$/, "");
    if (rid) window.location.hash = "#request/" + rid;
  }
  // Handle transfer page: /transfer -> #transfer
  if (window.location.pathname === "/transfer" || window.location.pathname.startsWith("/transfer/")) {
    if (!window.location.hash) window.location.hash = "#transfer";
  }
  checkAuth();
  window.addEventListener("hashchange", handleHashChange);
});
  `);

  // ===== Auth =====
  js += block(String.raw`
function checkAuth() {
  fetch("/api/auth/check", { credentials: "same-origin" })
    .then(function(r) {
      if (r.status === 401) {
        // If viewing a detail page, allow without login; otherwise show login
        if (window.location.hash.startsWith("#file/") || window.location.hash.startsWith("#share/") || window.location.hash.startsWith("#request/") || window.location.hash.startsWith("#transfer")) {
          currentUser = null; currentRole = null;
          showApp();
        } else {
          showLogin();
        }
        return null;
      }
      return r.json();
    })
    .then(function(data) {
      if (!data) return;
      currentUser = data.username;
      currentRole = data.role;
      if (data.security) adminSecurity = data.security;
      showApp();
    })
    .catch(function() { showLogin(); });
}
  `);

  js += 'function showLogin() {\n';
  js += '  document.getElementById("loginPage").classList.remove("hidden");\n';
  js += '  document.getElementById("appPage").classList.add("hidden");\n';
  // 清掉登录成功过渡层：否则登出后会一直显示「X 登录成功」盖住表单
  js += '  var lsBox = document.getElementById("loginSuccess");\n';
  js += '  if (lsBox) lsBox.classList.remove("show");\n';
  js += '  if (lsBox && lsBox.parentNode) lsBox.parentNode.classList.remove("login-success-on");\n';
  // 同时取消可能在跑的倒计时，避免登录后 2 秒内登出又被踢进首页
  js += '  if (loginSuccessTimer) { clearTimeout(loginSuccessTimer); loginSuccessTimer = null; }\n';
  js += '}\n';

  js += block(String.raw`
// 登录成功过渡：显示对勾 + 「X 登录成功」+ 2 秒倒计时，然后进首页
// method 为登录方式文案（如「密码」「通行密钥」）
function showLoginSuccess(method) {
  var box = document.getElementById("loginSuccess");
  var textEl = document.getElementById("loginSuccessText");
  var cdEl = document.getElementById("loginCountdown");
  if (!box) { showApp(); return; }   // 兜底：结构异常时直接进首页，别把人卡住
  if (textEl) textEl.textContent = method + "登录成功";
  box.classList.add("show");
  if (box.parentNode) box.parentNode.classList.add("login-success-on");
  var left = 2;
  var tick = function() {
    if (cdEl) cdEl.textContent = left + " 秒后进入首页";
    if (left <= 0) { loginSuccessTimer = null; enterAppWithReveal(); return; }
    left--;
  `);
  // 记录句柄：登出时（showLogin）要能取消掉，否则会把人踢进首页
  js += block(String.raw`
    loginSuccessTimer = setTimeout(tick, 1000);
  };
  tick();
}

// 倒计时结束后：把「登录成功」那张卡片从原位撑满整个屏幕，边撑边露出首页。
// 做法不是缩放卡片（文字会变形），而是把渲染好的首页用 clip-path 裁成卡片大小，
// 再放开到全屏——扩张过程中看到的始终是真实的首页内容。
function enterAppWithReveal() {
  var login = document.getElementById("loginPage");
  var app = document.getElementById("appPage");
  var card = login ? login.querySelector(".login-card") : null;
  var rect = card ? card.getBoundingClientRect() : null;
  if (!app || !rect || rect.width < 40 || reducedMotion()) { showApp(); return; }
  var vw = window.innerWidth;
  var vh = window.innerHeight;
  var inset = Math.max(0, rect.top) + "px " + Math.max(0, vw - rect.right) + "px " +
              Math.max(0, vh - rect.bottom) + "px " + Math.max(0, rect.left) + "px";
  var finished = false;
  var onEnd = function(ev) {
    // transitionend 会从子元素冒泡上来（按钮、行都有自己的过渡），必须只认自己的 clip-path
    if (ev && (ev.target !== app || ev.propertyName !== "clip-path")) return;
    done();
  };
  var done = function() {
    if (finished) return;
    finished = true;
    app.style.transition = "";
    app.style.clipPath = "";
    app.style.willChange = "";
    app.style.position = "";
    app.style.zIndex = "";
    app.style.backgroundColor = "";
    app.style.minHeight = "";
    if (login) {
      login.classList.add("hidden");
      login.style.pointerEvents = "";
      login.style.position = "";
      login.style.inset = "";
      login.style.zIndex = "";
      login.style.background = "";
      card.style.transition = "";
      card.style.opacity = "";
    }
    app.removeEventListener("transitionend", onEnd);
    var f = document.getElementById("revealFrame");
    if (f) { f.style.display = "none"; f.style.transition = ""; f.style.opacity = ""; }
  };
  // 先隐藏首页再切过去，避免一帧全屏闪烁；登录页留着当背景，扩张边缘不会穿帮
  app.style.visibility = "hidden";
  showApp();
  if (login) {
    login.classList.remove("hidden");
    login.style.pointerEvents = "none";
    // 必须脱流：否则它仍占着整屏高度，会把首页整体顶到视口下方，扩张就发生在屏幕外
    login.style.position = "fixed";
    login.style.inset = "0";
    login.style.zIndex = "3";
    // 只留卡片在上层淡出，背景透明才能看见下面正在扩张的首页
    login.style.background = "transparent";
    card.style.transition = "opacity 380ms cubic-bezier(.4,0,.2,1)";
    card.style.opacity = "0";
  }
  // 关键：扩张的是首页本身，必须盖在登录页之上，否则被卡片挡住看不到。
  // 首页平时是透明的（露出 body 底色），扩张时要补上同色底，否则卡片会透出来。
  app.style.position = "relative";
  app.style.zIndex = "2";
  app.style.backgroundColor = document.documentElement.getAttribute("data-display-mode") === "glass" ? "transparent" : "#131313";
  app.style.minHeight = "100vh";
  // 边框：和裁剪窗口同步长大，最后淡出（单纯给 appPage 加 border 会被 clip-path 裁掉）
  var frame = document.getElementById("revealFrame");
  if (!frame) {
    frame = document.createElement("div");
    frame.id = "revealFrame";
    frame.className = "reveal-frame";
    document.body.appendChild(frame);
  }
  frame.style.transition = "none";
  frame.style.display = "block";
  frame.style.opacity = "1";
  frame.style.top = rect.top + "px";
  frame.style.left = rect.left + "px";
  frame.style.width = rect.width + "px";
  frame.style.height = rect.height + "px";
  frame.style.borderRadius = "10px";
  void frame.offsetWidth;
  var ease = "cubic-bezier(.4,0,.2,1)";
  frame.style.transition = "top 620ms " + ease + ",left 620ms " + ease + ",width 620ms " + ease +
    ",height 620ms " + ease + ",border-radius 620ms " + ease + ",opacity 260ms linear 380ms";
  frame.style.top = "0px";
  frame.style.left = "0px";
  frame.style.width = vw + "px";
  frame.style.height = vh + "px";
  frame.style.borderRadius = "0px";
  frame.style.opacity = "0";

  app.style.clipPath = "inset(" + inset + " round 10px)";
  app.style.willChange = "clip-path";
  app.style.visibility = "";
  void app.offsetWidth;
  app.style.transition = "clip-path 620ms cubic-bezier(.4,0,.2,1)";
  app.style.clipPath = "inset(0px 0px 0px 0px round 0px)";
  app.addEventListener("transitionend", onEnd);
  setTimeout(done, 900); // 兜底：transitionend 没触发也不能把登录页一直盖在上面
}

function showApp() {
  document.getElementById("loginPage").classList.add("hidden");
  document.getElementById("appPage").classList.remove("hidden");
  updateHeaderUser();
  if (!appSetupDone) {
    appSetupDone = true;
    setupEventListeners();
    setupDragDrop();
    setupGlobalClicks();
    setupDelegatedActions();
    setupContextMenuDismiss();
  }
  // Only load file list & storage if not viewing a detail/share page
  var hash = window.location.hash;
  if (!hash.startsWith("#file/") && !hash.startsWith("#share/") && !hash.startsWith("#request/") && !hash.startsWith("#transfer")) {
    loadStorage();
    loadFiles("");
  }
  handleHashChange();
}
  `);

  js += block(String.raw`
function updateHeaderUser() {
  var el = document.getElementById("headerUser");
  if (!currentUser) return;
  var badgeClass = currentRole === "admin" ? "badge-admin" : "badge-user";
  var roleLabel = currentRole === "admin" ? "管理员" : "用户";
  el.innerHTML = '<span class="badge ' + badgeClass + '">' + roleLabel + '</span> ' + escapeHtml(currentUser);
  var mySharesBtn = document.getElementById("mySharesBtn");
  if (mySharesBtn) mySharesBtn.style.display = "inline-flex";
  if (currentRole === "admin") {
    document.getElementById("adminBtn").style.display = "inline-flex";
  }
}
  `);

  js += block(String.raw`
var tsWidgetId = null;
var tsRenderTries = 0;
function getTurnstileToken() {
  var el = document.querySelector('[name="cf-turnstile-response"]');
  return el ? el.value : "";
}
  `);
  // 人机验证卡片延迟到"输入用户名后"再显示并渲染（通行密钥登录完全不需要它）
  js += block(String.raw`
function revealTurnstile() {
  var wrap = document.getElementById("turnstileWrap");
  if (!wrap) return;
  if (wrap.getAttribute("data-rendered") === "1") { wrap.style.display = "flex"; return; }
  if (!window.turnstile || !window.turnstile.render) {
    tsRenderTries++;
    if (tsRenderTries > 25) return;
    setTimeout(revealTurnstile, 200);
    return;
  }
  wrap.style.display = "flex";
  wrap.setAttribute("data-rendered", "1");
  try {
    tsWidgetId = window.turnstile.render(document.getElementById("turnstileWidget"), {
      sitekey: wrap.getAttribute("data-sitekey"),
      theme: "dark",
      size: "flexible",
      callback: function() {},
      "error-callback": function() { return true; }
    });
  } catch (e) {}
}
function onUsernameInput() {
  var v = document.getElementById("loginUsername").value.trim();
  if (v) revealTurnstile();
}
function resetTurnstile() {
  try {
    if (window.turnstile && tsWidgetId !== null) window.turnstile.reset(tsWidgetId);
    else if (window.turnstile) window.turnstile.reset();
  } catch (e) {}
}

function handleLogin() {
  var username = document.getElementById("loginUsername").value.trim();
  var password = document.getElementById("loginPassword").value;
  var btn = document.getElementById("loginBtn");
  if (!username || !password) { showToast("请输入用户名和密码", "info"); return; }
  var wrap = document.getElementById("turnstileWrap");
  var tsToken = "";
  if (wrap) {
    if (wrap.getAttribute("data-rendered") !== "1") { revealTurnstile(); showToast("请完成人机验证", "info"); return; }
    tsToken = getTurnstileToken();
    if (!tsToken) { showToast("请完成人机验证", "info"); return; }
  }
  btn.disabled = true;
  btn.textContent = "登录中...";
  fetch("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: username, password: password, turnstileToken: tsToken }),
    credentials: "same-origin"
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.success) {
        currentUser = data.username;
        currentRole = data.role;
        if (data.security) adminSecurity = data.security;
        document.getElementById("loginPassword").value = "";
        showLoginSuccess("密码");
      } else {
        showToast(data.error || "登录失败", "error");
        resetTurnstile();
  `);
  // 被限速时禁用按钮，避免用户反复点击
  js += block(String.raw`
        if (data.code === "TOO_MANY_ATTEMPTS") { btn.disabled = true; btn.textContent = "已限制登录"; loginLocked = true; }
      }
    })
    .catch(function(err) {
      showToast("网络错误: " + err.message, "error");
      resetTurnstile();
    })
    .finally(function() {
      if (loginLocked) { btn.disabled = true; btn.textContent = "已限制登录"; } else { btn.disabled = false; btn.textContent = '登录'; }
    });
}
  `);

  js += block(String.raw`
function handleLogout() {
  fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" })
    .finally(function() {
      currentUser = null;
      currentRole = null;
      currentPrefix = "";
      currentFiles = [];
      document.getElementById("adminBtn").style.display = "none";
      showLogin();
    });
}

  `);
  // ===== 通行密钥（Passkey） =====
  js += block(String.raw`
function b64urlToBuf(s) {
  s = String(s).replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  var bin = atob(s);
  var buf = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf;
}
function bufToB64url(buf) {
  var bytes = new Uint8Array(buf);
  var bin = "";
  for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

function passkeySupported() {
  return !!(window.PublicKeyCredential && navigator.credentials && navigator.credentials.get);
}

function passkeyLogin() {
  if (!passkeySupported()) { showToast("当前浏览器不支持通行密钥", "error"); return; }
  `);
  // 免用户名：不传 username，由系统弹出本机已注册的通行密钥供选择
  js += block(String.raw`
  fetch("/api/passkey/login/begin", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
    credentials: "same-origin"
  }).then(function(r) { return r.json(); }).then(function(data) {
    if (!data.success) { showToast(data.error || "无法发起通行密钥登录", "error"); return; }
    var pk = data.publicKey;
    pk.challenge = b64urlToBuf(pk.challenge);
    if (pk.allowCredentials && pk.allowCredentials.length) {
      pk.allowCredentials = pk.allowCredentials.map(function(c) {
        return { type: c.type, id: b64urlToBuf(c.id), transports: c.transports };
      });
    } else {
      delete pk.allowCredentials;
    }
    return navigator.credentials.get({ publicKey: pk }).then(function(cred) {
      if (!cred) { showToast("未选择通行密钥", "info"); return; }
      var resp = cred.response;
      return fetch("/api/passkey/login/finish", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          challengeToken: data.challengeToken,
          id: cred.id,
          userHandle: resp.userHandle ? bufToB64url(resp.userHandle) : null,
          clientDataJSON: bufToB64url(resp.clientDataJSON),
          authenticatorData: bufToB64url(resp.authenticatorData),
          signature: bufToB64url(resp.signature)
        })
      }).then(function(r) { return r.json(); }).then(function(res) {
        if (res.success) {
          currentUser = res.username;
          currentRole = res.role;
          showLoginSuccess("通行密钥");
        } else {
          showToast(res.error || "通行密钥登录失败", "error");
        }
      });
    });
  }).catch(function(err) {
    var m = err && err.name === "NotAllowedError" ? "已取消或无可用凭据（请先登录并注册本设备的通行密钥）" : (err && err.message ? err.message : err);
    showToast("通行密钥登录失败: " + m, "error");
  });
}

function loadPasskeyList() {
  apiFetch("/api/passkeys")
    .then(function(r) { return r.json(); })
    .then(function(data) { renderPasskeyList(data.passkeys || []); })
    .catch(function(err) { document.getElementById("passkeyList").innerHTML = '<p style="color:#f85149;">加载失败: ' + escapeHtml(err.message) + '</p>'; });
}
function renderPasskeyList(list) {
  var el = document.getElementById("passkeyList");
  if (list.length === 0) {
    el.innerHTML = '<p style="color:#484f58;text-align:center;padding:16px;">尚未注册通行密钥</p>';
    return;
  }
  var html = '<table class="user-table"><thead><tr><th>名称</th><th>算法</th><th>注册时间</th><th>最近使用</th><th>操作</th></tr></thead><tbody>';
  for (var i = 0; i < list.length; i++) {
    var p = list[i];
    html += '<tr>';
    html += '<td>' + escapeHtml(p.label || "通行密钥") + '</td>';
    html += '<td>' + escapeHtml(p.alg || "ES256") + '</td>';
    html += '<td style="font-size:12px;color:#8b949e;">' + (p.created ? formatDate(p.created) : "--") + '</td>';
    html += '<td style="font-size:12px;color:#8b949e;">' + (p.lastUsed ? formatDate(p.lastUsed) : "从未") + '</td>';
    html += '<td><button class="btn btn-danger btn-sm" data-pkdel="' + escapeAttr(p.id) + '">删除</button></td>';
    html += '</tr>';
  }
  html += '</tbody></table>';
  el.innerHTML = html;
}

function registerPasskey() {
  var label = document.getElementById("passkeyLabel").value.trim();
  if (!passkeySupported()) { showToast("当前浏览器不支持通行密钥", "error"); return; }
  apiFetch("/api/passkey/register/begin", { method: "POST" })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (!data.success) { showToast(data.error || "无法开始注册", "error"); return; }
      var pk = data.publicKey;
      pk.challenge = b64urlToBuf(pk.challenge);
      pk.user.id = b64urlToBuf(pk.user.id);
      return navigator.credentials.create({ publicKey: pk }).then(function(cred) {
        if (!cred) { showToast("注册被取消", "info"); return; }
        return fetch("/api/passkey/register/finish", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({
            challengeToken: data.challengeToken,
            label: label,
            id: cred.id,
            clientDataJSON: bufToB64url(cred.response.clientDataJSON),
            attestationObject: bufToB64url(cred.response.attestationObject)
          })
        }).then(function(r) { return r.json(); }).then(function(res) {
          if (res.success) {
            showToast("通行密钥注册成功", "success");
            document.getElementById("passkeyLabel").value = "";
            loadPasskeyList();
          } else {
            showToast(res.error || "注册失败", "error");
          }
        });
      });
    })
    .catch(function(err) {
      showToast("注册失败: " + (err && err.message ? err.message : err), "error");
    });
}

function deletePasskey(id) {
  if (!confirm("确定要删除这个通行密钥吗？该设备将无法再用它登录。")) return;
  apiFetch("/api/passkey/" + encodeURIComponent(id), { method: "DELETE" })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.success) { showToast("已删除", "success"); loadPasskeyList(); }
      else { showToast("删除失败: " + (data.error || "未知错误"), "error"); }
    });
}

// ===== Hash Routing & Detail View =====
function handleHashChange() {
  var hash = window.location.hash;
  // 离开互传页时收拾 WebRTC / 轮询 / WebSocket，避免后台继续收发
  if (!hash.startsWith("#transfer")) transferCleanup();
  if (hash.startsWith("#file/")) {
    var key = decodeURIComponent(hash.slice(6));
    showDetailView(key, false);
  } else if (hash.startsWith("#share/")) {
    var sid = hash.slice(7);
    showShareDetailView(sid);
  } else if (hash.startsWith("#request/")) {
    var rid = hash.slice(9);
    showRequestView(rid);
  } else if (hash.startsWith("#transfer")) {
    showTransferView();
  } else {
    hideDetailView();
  }
}

function showDetailView(fileKey, isShared) {
  setPublicPageChrome(false);
  var dpt = document.getElementById("detailPageTitle"); if (dpt) dpt.style.display = "block";
  document.getElementById("loginPage").classList.add("hidden");
  document.getElementById("appPage").classList.remove("hidden");
  document.getElementById("mainContent").classList.add("hidden");
  document.getElementById("detailView").classList.remove("hidden");
  // Hide toolbar buttons in detail view
  document.querySelectorAll(".toolbar").forEach(function(el) { el.style.display = "none"; });
  // 用 class 而非内联 style：内联 display:none 会永久生效，之后即使回到列表页拖拽也再不会显示
  var dz = document.getElementById("dropZone"); if (dz) dz.classList.remove("active", "dragover");
  // 分享页/公开页由服务端按分享记录取源；登录用户带上当前显示源
  var apiUrl = isShared
    ? "/api/share/" + fileKey + "/info"
    : (currentUser ? withSrc("/api/info?key=" + encodeURIComponent(fileKey))
                    : "/api/public/info?key=" + encodeURIComponent(fileKey));
  var fetchOpts = (isShared || !currentUser) ? {} : { credentials: "same-origin" };
  fetch(apiUrl, fetchOpts)
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.error) {
        document.getElementById("detailContent").innerHTML = '<div class="detail-card" style="text-align:center;padding:60px 20px;"><div style="font-size:48px;margin-bottom:16px;">⚠️</div><h3 style="color:#e6e6e6;">' + escapeHtml(data.error) + '</h3></div>';
        return;
      }
      renderDetailView(data, fileKey, isShared);
    })
    .catch(function(err) { document.getElementById("detailContent").innerHTML = '<div class="detail-card" style="text-align:center;padding:60px 20px;"><div style="font-size:48px;margin-bottom:16px;">⚠️</div><h3 style="color:#e6e6e6;">加载失败</h3><p style="color:#8c8c8c;">' + escapeHtml(err.message) + '</p></div>'; });
}

function showShareDetailView(shareId) {
  `);
  // 分享页是公开页：访客右上角显示「登录」，已登录用户显示「登出」（storage 条保留给已登录用户）
  js += block(String.raw`
  setPublicPageChrome(true);
  var dpt = document.getElementById("detailPageTitle"); if (dpt) dpt.style.display = "block";
  document.getElementById("loginPage").classList.add("hidden");
  document.getElementById("appPage").classList.remove("hidden");
  document.getElementById("mainContent").classList.add("hidden");
  document.getElementById("detailView").classList.remove("hidden");
  // Hide toolbar buttons in detail view
  document.querySelectorAll(".toolbar").forEach(function(el) { el.style.display = "none"; });
  // 用 class 而非内联 style：内联 display:none 会永久生效，之后即使回到列表页拖拽也再不会显示
  var dz = document.getElementById("dropZone"); if (dz) dz.classList.remove("active", "dragover");
  loadShareInfo(shareId);
}

function loadShareInfo(shareId) {
  fetch("/api/share/" + shareId + "/info")
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.needPasscode) { renderPasscodeForm(shareId, data); return; }
      if (data.error) {
        document.getElementById("detailContent").innerHTML = '<div class="detail-card" style="text-align:center;padding:60px 20px;"><div style="font-size:48px;margin-bottom:16px;">X</div><h3 style="color:#e6e6e6;">' + escapeHtml(data.error) + '</h3></div>';
        return;
      }
      renderDetailView(data, shareId, true);
    })
    .catch(function(err) { document.getElementById("detailContent").innerHTML = '<div class="detail-card" style="text-align:center;padding:60px 20px;"><h3 style="color:#e6e6e6;">加载失败</h3><p style="color:#8c8c8c;">' + escapeHtml(err.message) + '</p></div>'; });
}


// 提取码输入页：分享页在服务端返回 needPasscode 时渲染
function renderPasscodeForm(shareId, data) {
  var err = (data && data.error) || "";
  var html = '<div class="detail-card" style="max-width:420px;margin:0 auto;text-align:center;padding:32px 24px;">';
  html += getFileIcon("", 44);
  html += '<h3 style="color:#e6e6e6;margin:14px 0 6px;">此分享需要提取码</h3>';
  html += '<p style="font-size:13px;color:#8c8c8c;margin-bottom:16px;">请输入分享者提供的提取码</p>';
  html += '<input type="text" id="sharePasscodeInput" maxlength="64" autocomplete="off" placeholder="提取码" style="width:100%;padding:10px 12px;background:#131313;border:1px solid #4a4a4a;border-radius:4px;color:#e6e6e6;font-size:15px;text-align:center;letter-spacing:2px;margin-bottom:12px;outline:none;">';
  html += '<button class="btn btn-primary" id="shareUnlockBtn" style="width:100%;justify-content:center;">打开分享</button>';
  html += '</div>';
  document.getElementById("detailContent").innerHTML = html;
  var input = document.getElementById("sharePasscodeInput");
  var btn = document.getElementById("shareUnlockBtn");
  if (err) showToast(err, "info");
  function submit() {
    var code = input.value.trim();
    if (!code) { showToast("请输入提取码", "info"); return; }
    btn.disabled = true; btn.textContent = "验证中...";
    fetch("/api/share/" + shareId + "/unlock", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ passcode: code }) })
      .then(function(r) { return r.json(); })
      .then(function(res) {
        if (res.success) { loadShareInfo(shareId); return; }
        showToast(res.error || "提取码错误", "error");
  `);
  // 被限速时禁用按钮（res.lockedUntil 存在即为锁定）
  js += block(String.raw`
        if (res.code === "TOO_MANY_ATTEMPTS") { btn.disabled = true; btn.textContent = "已限制"; return; }
        btn.disabled = false; btn.textContent = "打开分享";
        input.select();
      })
      .catch(function() { showToast("网络错误，请重试", "error"); btn.disabled = false; btn.textContent = "打开分享"; });
  }
  btn.addEventListener("click", submit);
  input.addEventListener("keydown", function(e) { if (e.key === "Enter") submit(); });
  input.focus();
}
  `);
  // 公开页（分享 / 文件请求）的头部处理：隐藏仅登录后才有意义的控件，右上角按登录态二选一
  // ——访客给「登录」入口，已登录用户给「登出」。存储条只对已登录用户显示（访客看它既无意义又泄露容量）
  js += block(String.raw`
function setPublicPageChrome(on) {
  var loggedIn = !!currentUser;
  var sb = document.querySelector(".storage-bar");
  if (sb) sb.style.display = (on && !loggedIn) ? "none" : (on || loggedIn ? "" : "none");
  var lb = document.getElementById("logoutBtn");
  if (lb) lb.style.display = (on && !loggedIn) ? "none" : (loggedIn ? "" : "none");
  var gb = document.getElementById("headerLoginBtn");
  if (gb) gb.style.display = (on && !loggedIn) ? "inline-flex" : "none";
}

function showRequestView(rid) {
  setPublicPageChrome(true);
  var dpt = document.getElementById("detailPageTitle"); if (dpt) dpt.style.display = "none";
  document.getElementById("loginPage").classList.add("hidden");
  document.getElementById("appPage").classList.remove("hidden");
  document.getElementById("mainContent").classList.add("hidden");
  document.getElementById("detailView").classList.remove("hidden");
  document.querySelectorAll(".toolbar").forEach(function(el) { el.style.display = "none"; });
  // 用 class 而非内联 style：内联 display:none 会永久生效，之后即使回到列表页拖拽也再不会显示
  var dz = document.getElementById("dropZone"); if (dz) dz.classList.remove("active", "dragover");
  fetch("/api/request/" + rid + "/info")
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.error) {
        document.getElementById("detailContent").innerHTML = '<div class="detail-card" style="text-align:center;padding:60px 20px;"><div style="font-size:48px;margin-bottom:16px;">⏰</div><h3 style="color:#e6e6e6;">' + escapeHtml(data.error) + '</h3></div>';
        return;
      }
      var title = data.title || "文件请求";
      var expiryText = "";
      if (data.expiresAt) {
        var d = new Date(data.expiresAt);
        expiryText = "（有效期至 " + d.getFullYear() + "-" + pad(d.getMonth()+1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + "）";
      }
      var html = '<div class="detail-card" style="max-width:560px;margin:0 auto;">';
      html += '<h2 style="margin-bottom:8px;color:#e6e6e6;word-break:break-all;">' + escapeHtml(title) + '</h2>';
      html += '<p style="font-size:13px;color:#8c8c8c;margin-bottom:8px;">来自 ' + escapeHtml(data.createdBy) + ' 的文件请求' + expiryText + '</p>';
      html += '<div id="reqQuota" style="font-size:12px;color:#8c8c8c;margin-bottom:18px;"></div>';
      html += '<input type="text" id="reqUploaderName" placeholder="你的姓名（可不填，留空则保持原文件名）" maxlength="50" style="width:100%;padding:8px 10px;background:#131313;border:1px solid #4a4a4a;border-radius:4px;color:#e6e6e6;font-size:14px;margin-bottom:14px;outline:none;">';
      html += '<label class="btn btn-primary upload-label" style="width:100%;justify-content:center;">';
      html += '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>';
      html += '选择要提交的文件';
      html += '<input type="file" id="reqFileInput" multiple>';
      html += '</label>';
      html += '<div id="reqUploadStatus" style="margin-top:14px;font-size:13px;color:#8c8c8c;"></div>';
      html += '</div>';
      document.getElementById("detailContent").innerHTML = html;
      reqQuota = { used: data.usedBytes || 0, limit: data.limitBytes || 0 };
      renderReqQuota();
      document.getElementById("reqFileInput").addEventListener("change", function(e) {
        if (e.target.files.length > 0) { uploadRequestFiles(rid, e.target.files); e.target.value = ""; }
      });
    })
    .catch(function(err) { document.getElementById("detailContent").innerHTML = '<div class="detail-card" style="text-align:center;padding:60px 20px;"><div style="font-size:48px;margin-bottom:16px;">⚠️</div><h3 style="color:#e6e6e6;">加载失败</h3><p style="color:#8c8c8c;">' + escapeHtml(err.message) + '</p></div>'; });
}

function renderReqQuota() {
  var el = document.getElementById("reqQuota");
  if (!el || !reqQuota || !reqQuota.limit) return;
  var remain = Math.max(0, reqQuota.limit - reqQuota.used);
  el.innerHTML = "已上传 " + formatSize(reqQuota.used) + " / " + formatSize(reqQuota.limit) + " · 剩余 " + formatSize(remain) + (remain <= 0 ? "（额度已用完）" : "");
}
function uploadRequestFiles(rid, fileList) {
  var nameInput = document.getElementById("reqUploaderName");
  var uploaderName = nameInput ? nameInput.value.trim() : "";
  var statusEl = document.getElementById("reqUploadStatus");
  `);
  // 取文件名的安全兜底（File.name 理论上可为空，此时 sanitizeSegment(null) 会抛错导致 500）
  js += '  var safeName = function(f) { return (f && f.name) ? f.name : "未命名文件"; };\n';
  // 本地预检：超额度就直接不发请求（省一次白跑的上传，服务端仍会独立把关）
  js += block(String.raw`
  var totalBytes = 0;
  for (var t = 0; t < fileList.length; t++) totalBytes += (fileList[t].size || 0);
  if (reqQuota && reqQuota.limit && (reqQuota.used + totalBytes > reqQuota.limit)) {
    statusEl.innerHTML = '<span style="color:#f85149;">超出剩余额度：本次 ' + formatSize(totalBytes) + '，剩余 ' + formatSize(Math.max(0, reqQuota.limit - reqQuota.used)) + '（上限 ' + formatSize(reqQuota.limit) + '）</span>';
    return;
  }
  var formData = new FormData();
  formData.append("name", uploaderName);
  for (var i = 0; i < fileList.length; i++) formData.append("file", fileList[i], safeName(fileList[i]));
  statusEl.innerHTML = '上传中... <div class="progress-bar"><div class="progress-bar-fill" id="reqUploadBar" style="width:0;"></div></div>';
  var xhr = new XMLHttpRequest();
  xhr.open("POST", "/api/request/" + rid + "/upload");
  xhr.withCredentials = true;
  xhr.upload.addEventListener("progress", function(e) {
    if (e.lengthComputable) {
      var pct = Math.round(e.loaded / e.total * 100);
      var bar = document.getElementById("reqUploadBar");
      if (bar) bar.style.width = pct + "%";
    }
  });
  xhr.addEventListener("load", function() {
    try {
      var data = JSON.parse(xhr.responseText);
      if (data.success) {
        statusEl.innerHTML = '<span style="color:#2ea043;">已提交 ' + data.uploaded.length + ' 个文件</span>';
        showToast("已提交 " + data.uploaded.length + " 个文件", "success");
        if (typeof data.usedBytes === "number") { reqQuota = { used: data.usedBytes, limit: data.limitBytes || (reqQuota && reqQuota.limit) || 0 }; renderReqQuota(); }
      } else {
        if (typeof data.usedBytes === "number") { reqQuota = { used: data.usedBytes, limit: data.limitBytes || (reqQuota && reqQuota.limit) || 0 }; renderReqQuota(); }
        statusEl.innerHTML = "";
        showToast("上传失败: " + (data.error || "未知错误"), "error");
      }
    } catch(err) {
      statusEl.innerHTML = "";
      showToast("上传失败: " + err.message, "error");
    }
  });
  xhr.addEventListener("error", function() {
    statusEl.innerHTML = "";
    showToast("上传失败: 网络错误", "error");
  });
  xhr.send(formData);
}

  `);
  // ===== 设备互传（WebRTC P2P 直传）：创建/加入房间、双信令、DataChannel 收发 =====
  js += block(String.raw`

// ===== 设备互传（WebRTC P2P 直传）=====
// 文件字节走浏览器到浏览器的 DataChannel（DTLS 加密），不经过服务器；
// 服务端只负责房间（D1）与 WebRTC 握手信令（绑了 DO 走 WebSocket，没绑走 D1 轮询）。
var transferSession = null;
var transferPresence = null;
var transferInviteBusy = false;
var transferSending = false;
var transferSeq = 0;
var TRANSFER_CHUNK_SIZE = 16 * 1024;
var TRANSFER_BUFFER_HIGH = 1024 * 1024;
var TRANSFER_BUFFER_LOW = 128 * 1024;
var TRANSFER_MAX_FILE = 4 * 1024 * 1024 * 1024;
var TRANSFER_ICE = { iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }, { urls: "stun:stun.l.google.com:19302" }] };
var TRANSFER_QR_LIB = "https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js";

function transferFormatCode(code) {
  code = String(code || "");
  if (code.length === 6) return code.slice(0, 3) + "-" + code.slice(3);
  return code;
}
function transferNormalizeCode(raw) {
  return String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}
function transferReadQueryCode() {
  var q = "";
  try { q = new URLSearchParams(window.location.search).get("c") || ""; } catch (e) { q = ""; }
  return transferNormalizeCode(q);
}
function transferStoredSession(code) {
  try {
    var raw = sessionStorage.getItem("transferSession:" + code);
    if (!raw) return null;
    var obj = JSON.parse(raw);
    if (obj && obj.token && obj.expiresAt && Number(obj.expiresAt) > Date.now()) return obj;
  } catch (e) {}
  return null;
}
function transferClearStored(code) {
  try { if (code) sessionStorage.removeItem("transferSession:" + code); } catch (e) {}
}

function showTransferView() {
  setPublicPageChrome(true);
  // 互传进度与顶部存储条共用：公开页也保留这条，访客显示中性占位「—」
  var sb = document.querySelector(".storage-bar"); if (sb) sb.style.display = "";
  if (currentUser) loadStorage();
  var dpt = document.getElementById("detailPageTitle"); if (dpt) dpt.style.display = "none";
  document.getElementById("loginPage").classList.add("hidden");
  document.getElementById("appPage").classList.remove("hidden");
  document.getElementById("mainContent").classList.add("hidden");
  document.getElementById("detailView").classList.remove("hidden");
  document.querySelectorAll(".toolbar").forEach(function(el) { el.style.display = "none"; });
  var dz = document.getElementById("dropZone"); if (dz) dz.classList.remove("active", "dragover");
  if (transferSession) return;
  transferRenderLanding();
}

// ===== 附近设备自动发现（同一网络里的互传页在场名单）=====
function transferRandomId() {
  var b = new Uint8Array(16);
  try { crypto.getRandomValues(b); } catch (e) { for (var i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256); }
  var s = "";
  for (var k = 0; k < b.length; k++) s += ("0" + b[k].toString(16)).slice(-2);
  return s;
}
function transferDeviceLabel() {
  var ua = navigator.userAgent || "";
  var os = /iPhone|iPad|iPod/.test(ua) ? "iPhone / iPad" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows 电脑" : /Macintosh|Mac OS X/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : "设备";
  var br = ua.indexOf("Edg/") >= 0 ? "Edge" : ua.indexOf("Firefox/") >= 0 ? "Firefox" : ua.indexOf("Chrome/") >= 0 ? "Chrome" : ua.indexOf("Safari/") >= 0 ? "Safari" : "浏览器";
  return os + " · " + br;
}
function transferStopPresence(notify) {
  var p = transferPresence;
  if (!p) return;
  transferPresence = null;
  if (p.timer) { clearTimeout(p.timer); p.timer = null; }
  if (notify) {
    try {
      fetch("/api/transfer/presence", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: p.id, leave: true }), keepalive: true }).catch(function() {});
    } catch (e) {}
  }
}
function transferStartPresence() {
  transferStopPresence(false);
  if (transferSession) return;
  var chk = document.getElementById("transferDiscoverChk");
  if (chk && !chk.checked) {
    var h0 = document.getElementById("transferNearbyHint");
    if (h0) h0.textContent = "已关闭附近可见，仍可用传输码配对";
    return;
  }
  // 同一标签页刷新时复用同一个在场 ID，避免旧 ID 在 TTL 内变成点不动的「幽灵设备」
  var pid = "";
  try { pid = sessionStorage.getItem("transferPresenceId") || ""; } catch (e) {}
  if (!/^[0-9a-f]{32}$/.test(pid)) {
    pid = transferRandomId();
    try { sessionStorage.setItem("transferPresenceId", pid); } catch (e) {}
  }
  var p = { id: pid, label: transferDeviceLabel(), timer: null, handledInvites: {} };
  transferPresence = p;
  var hintEl = document.getElementById("transferNearbyHint");
  if (hintEl) hintEl.textContent = "正在查找打开了本页的设备…";
  var nb = document.getElementById("transferNearby"); if (nb) nb.classList.remove("has-peers");
  var nl = document.getElementById("transferNearbyList"); if (nl) nl.innerHTML = "";
  var tick = function() {
    if (!transferPresence || transferPresence !== p || transferSession) return;
    fetch("/api/transfer/presence", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: p.id, label: p.label })
    })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (!transferPresence || transferPresence !== p || transferSession) return;
        if (data && data.success) {
          transferRenderNearbyPeers(data.peers || []);
          if (data.invite) transferHandleNearbyInvite(p, data.invite);
        }
        if (transferPresence === p && !transferSession) p.timer = setTimeout(tick, 2000);
      })
      .catch(function() {
        if (transferPresence === p && !transferSession) p.timer = setTimeout(tick, 4000);
      });
  };
  tick();
}
// ===== 设备互传页图标（全部内联 SVG，单色描边，和站内图标体系一致）=====
function transferHeroIcon() {
  return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>';
}
function transferDeviceSvg(label, size) {
  var sz = size || 18;
  var phone = /iPhone|iPad|iPod|Android|手机|平板/i.test(String(label || ""));
  if (phone) return '<svg width="' + sz + '" height="' + sz + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2" width="12" height="20" rx="2.5"/><line x1="11" y1="18" x2="13" y2="18"/></svg>';
  return '<svg width="' + sz + '" height="' + sz + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><line x1="2" y1="20" x2="22" y2="20"/></svg>';
}
function transferFileSvg() {
  return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';
}
function transferShieldSvg() {
  return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>';
}
function transferRenderNearbyPeers(peers) {
  var listEl = document.getElementById("transferNearbyList");
  var hintEl = document.getElementById("transferNearbyHint");
  var box = document.getElementById("transferNearby");
  if (!listEl) return;
  listEl.innerHTML = "";
  if (!peers || !peers.length) {
    if (box) box.classList.remove("has-peers");
    if (hintEl && transferPresence) hintEl.textContent = "正在查找打开了本页的设备…";
    return;
  }
  if (box) box.classList.add("has-peers");
  if (hintEl) hintEl.textContent = "发现 " + peers.length + " 台设备，点「连接」即可直接配对";
  for (var i = 0; i < peers.length; i++) {
    var peer = peers[i] || {};
    var label = String(peer.label || "一台设备");
    var row = document.createElement("div");
    row.className = "transfer-nearby-row";
    var ic = document.createElement("span");
    ic.className = "transfer-device-icon";
    ic.setAttribute("aria-hidden", "true");
    ic.innerHTML = transferDeviceSvg(label, 18);
    var meta = document.createElement("div");
    meta.className = "transfer-nearby-meta";
    var nameEl = document.createElement("span");
    nameEl.className = "transfer-nearby-name";
    nameEl.textContent = label;
    var subEl = document.createElement("span");
    subEl.className = "transfer-nearby-sub";
    subEl.textContent = "同一网络 · 在线";
    meta.appendChild(nameEl); meta.appendChild(subEl);
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-primary";
    btn.textContent = "连接";
    (function(pid, plabel, button) {
      button.addEventListener("click", function() { transferConnectNearby(pid, plabel); });
    })(String(peer.id || ""), label, btn);
    row.appendChild(ic); row.appendChild(meta); row.appendChild(btn);
    listEl.appendChild(row);
  }
}
function transferConnectNearby(peerId, peerLabel) {
  var p = transferPresence;
  if (!p) { showToast("附近搜索已停止", "info"); return; }
  if (transferInviteBusy) return;
  if (!peerId) return;
  transferInviteBusy = true;
  fetch("/api/transfer/room", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
    .then(function(r) { return r.json(); })
    .then(function(room) {
      if (!room || !room.success) throw new Error((room && room.error) || "创建房间失败");
      return fetch("/api/transfer/presence/invite", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: p.id, targetId: peerId, code: room.code })
      }).then(function(r) { return r.json().then(function(d) { return { ok: r.ok, data: d, room: room }; }); });
    })
    .then(function(res) {
      if (!res.ok || !res.data || !res.data.success) throw new Error((res.data && res.data.error) || "对方已不在线");
      transferInviteBusy = false;
      showToast("已向 " + peerLabel + " 发起连接，等待对方接入…", "info");
      transferStartRoom(res.room, true);
    })
    .catch(function(err) {
      transferInviteBusy = false;
      showToast((err && err.message) || "连接失败，请重试", "error");
    });
}
function transferHandleNearbyInvite(p, invite) {
  if (!invite || !invite.code) return;
  if (transferInviteBusy || transferSession) return;
  var code = transferNormalizeCode(invite.code);
  if (code.length !== 6) return;
  if (p.handledInvites[code]) return;
  p.handledInvites[code] = Date.now();
  var label = String(invite.fromLabel || "附近的设备");
  showToast(label + " 想和你连接，正在接入…", "info");
  transferJoinRoom(code, "", false, true);
}

function transferRenderLanding() {
  var dc = document.getElementById("detailContent");
  if (!dc) return;
  var code = transferReadQueryCode();
  var html = '<div class="detail-card transfer-card">';
  html += '<div class="transfer-hero"><div class="transfer-hero-icon" aria-hidden="true">' + transferHeroIcon() + '</div><div class="transfer-hero-text">';
  html += '<h2 class="transfer-title">设备互传</h2>';
  html += '<p class="transfer-desc">在这台设备和另一台设备之间直接传输文件。文件走浏览器点对点通道，不经过服务器。</p>';
  html += '</div></div>';
  html += '<div class="transfer-nearby" id="transferNearby">';
  html += '<div class="transfer-section-head"><span class="transfer-section-title">附近设备</span><span class="transfer-section-sub">同一网络</span></div>';
  html += '<div class="transfer-nearby-status"><span class="transfer-radar" aria-hidden="true"></span><span id="transferNearbyHint">正在查找打开了本页的设备…</span></div>';
  html += '<div class="transfer-nearby-list" id="transferNearbyList"></div>';
  html += '<label class="check-row transfer-discover"><input type="checkbox" id="transferDiscoverChk" checked> 允许附近设备发现我</label>';
  html += '</div>';
  html += '<div class="transfer-or"><span>或使用传输码</span></div>';
  html += '<div class="transfer-entry">';
  html += '<button type="button" class="btn btn-outline transfer-create-btn" id="transferCreateBtn"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>创建传输房间</button>';
  html += '<div class="transfer-join">';
  html += '<input type="text" id="transferCodeInput" maxlength="8" placeholder="输入 6 位传输码" autocomplete="off" autocapitalize="characters" spellcheck="false" aria-label="传输码">';
  html += '<button type="button" class="btn btn-primary" id="transferJoinBtn">加入</button>';
  html += '</div></div>';
  html += '<p class="transfer-hint">传输码 10 分钟内有效。同一 Wi-Fi 下的设备可以点「连接」直接配对；跨网络时把传输码或链接告诉另一台设备。若双方都处于受限网络（对称 NAT），可能无法直连。</p>';
  html += '<div class="transfer-footnote">' + transferShieldSvg() + '<span>文件经 WebRTC 点对点加密传输，服务器只转发建立连接所需的握手信息。</span></div>';
  html += '</div>';
  dc.innerHTML = html;
  var input = document.getElementById("transferCodeInput");
  if (input && code) input.value = transferFormatCode(code);
  document.getElementById("transferCreateBtn").addEventListener("click", transferCreateRoom);
  document.getElementById("transferJoinBtn").addEventListener("click", function() {
    var el = document.getElementById("transferCodeInput");
    transferJoinRoom(el ? el.value : "", "", false, false);
  });
  if (input) input.addEventListener("keydown", function(e) {
    if (e.key === "Enter") transferJoinRoom(input.value, "", false, false);
  });
  var discoverChk = document.getElementById("transferDiscoverChk");
  if (discoverChk) {
    try { discoverChk.checked = localStorage.getItem("transferDiscover") !== "0"; } catch (e) {}
    discoverChk.addEventListener("change", function() {
      try { localStorage.setItem("transferDiscover", discoverChk.checked ? "1" : "0"); } catch (e) {}
      if (discoverChk.checked) { transferStartPresence(); return; }
      transferStopPresence(true);
      var listEl = document.getElementById("transferNearbyList"); if (listEl) listEl.innerHTML = "";
      var box = document.getElementById("transferNearby"); if (box) box.classList.remove("has-peers");
      var hintEl = document.getElementById("transferNearbyHint"); if (hintEl) hintEl.textContent = "已关闭附近可见，仍可用传输码配对";
    });
  }
  // 刷新页面后自动恢复未过期的房间会话（凭 sessionStorage 里的房间令牌）
  if (code) {
    var saved = transferStoredSession(code);
    if (saved) { transferJoinRoom(code, saved.token, true, !!saved.viaNearby); return; }
  }
  transferStartPresence();
}

function transferCreateRoom() {
  var btn = document.getElementById("transferCreateBtn");
  if (btn) btn.disabled = true;
  fetch("/api/transfer/room", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (!data || !data.success) { showToast((data && data.error) || "创建房间失败", "error"); if (btn) btn.disabled = false; return; }
      transferStartRoom(data);
    })
    .catch(function() { showToast("网络错误，请重试", "error"); if (btn) btn.disabled = false; });
}

function transferJoinRoom(rawCode, resumeToken, silent, viaNearby) {
  var code = transferNormalizeCode(rawCode);
  if (code.length !== 6) { if (!silent) showToast("请输入 6 位传输码", "info"); return; }
  var btn = document.getElementById("transferJoinBtn");
  if (btn) btn.disabled = true;
  fetch("/api/transfer/room/" + encodeURIComponent(code) + "/join", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(resumeToken ? { token: resumeToken } : {})
  })
    .then(function(r) { return r.json().then(function(d) { return { ok: r.ok, data: d }; }); })
    .then(function(res) {
      if (!res.data || !res.data.success) {
        if (btn) btn.disabled = false;
        if (resumeToken) transferClearStored(code);
        if (!silent) showToast((res.data && res.data.error) || "加入失败", "error");
        return;
      }
      transferStartRoom(res.data, viaNearby);
    })
    .catch(function() { if (btn) btn.disabled = false; if (!silent) showToast("网络错误，请重试", "error"); });
}

function transferStartRoom(data, viaNearby) {
  transferCleanup();
  var code = transferNormalizeCode(data.code);
  if (!code || !data.token) { showToast("房间信息不完整", "error"); return; }
  transferSession = {
    code: code, role: data.role === "guest" ? "guest" : "host", token: data.token,
    expiresAt: Number(data.expiresAt) || 0, mode: data.signaling === "do" ? "do" : "d1",
    viaNearby: !!viaNearby,
    ws: null, wsOpened: false, wsQueue: [], pc: null, dc: null, pollTimer: null, pollSince: 0,
    remoteCandidates: [], ackWaiters: {}, urls: [], incoming: null, left: false,
    receiveBarActive: false, receiveBarTimer: null
  };
  try { sessionStorage.setItem("transferSession:" + code, JSON.stringify({ token: data.token, role: transferSession.role, expiresAt: transferSession.expiresAt, viaNearby: transferSession.viaNearby })); } catch (e) {}
  try { history.replaceState(null, "", "/transfer?c=" + code + "#transfer"); } catch (e) {}
  transferRenderRoom();
  if (transferSession.mode === "do") transferOpenWs();
  else transferStartPolling();
}

function transferRenderRoom() {
  var s = transferSession;
  if (!s) return;
  var dcEl = document.getElementById("detailContent");
  if (!dcEl) return;
  // 只有「手动创建房间的发起方」才展示传输码 / 链接 / 二维码；附近点「连接」配对、以及被邀请方都不展示
  var showPair = s.role === "host" && !s.viaNearby;
  var html = '<div class="detail-card transfer-card transfer-room">';
  html += '<div class="transfer-room-head"><div class="transfer-room-title"><span class="transfer-hero-icon" aria-hidden="true">' + transferHeroIcon() + '</span><span>设备互传</span></div><button type="button" class="transfer-leave-btn" id="transferLeaveBtn">离开</button></div>';
  if (showPair) {
    html += '<div class="transfer-pair" id="transferPair">';
    html += '<div class="transfer-pair-label">传输码</div>';
    html += '<div class="transfer-code" id="transferCode"></div>';
    html += '<div class="transfer-pair-hint">在另一台设备上打开本页，输入传输码或扫码加入</div>';
    html += '<div class="transfer-link-row" id="transferLinkRow"><span class="transfer-link-text" id="transferLinkText"></span><button type="button" class="btn btn-outline btn-sm" id="transferCopyLinkBtn">复制链接</button></div>';
    html += '<div class="transfer-qr" id="transferQr"></div>';
    html += '</div>';
  }
  html += '<div class="transfer-status" id="transferStatus" role="status" aria-live="polite"></div>';
  html += '<div class="transfer-send" id="transferSendArea">';
  html += '<label class="transfer-pick btn btn-primary upload-label hidden" id="transferPickLabel"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg><span>选择要发送的文件</span><input type="file" id="transferFileInput" multiple disabled></label>';
  html += '<div class="transfer-activity hidden" id="transferActivity" aria-live="polite"><span class="transfer-activity-text" id="transferProgressText"></span></div>';
  html += '</div>';
  html += '<div class="transfer-received hidden" id="transferReceivedWrap"><div class="transfer-section-head"><span class="transfer-section-title">收到的文件</span><span class="transfer-section-sub" id="transferReceivedCount"></span></div><p class="transfer-received-note">接收完成后会自动尝试保存；若浏览器拦截了自动下载，请点「保存文件」。</p><div class="transfer-received-list" id="transferReceivedList"></div></div>';
  html += '<div class="transfer-footnote">' + transferShieldSvg() + '<span>文件经 WebRTC 点对点加密传输，不存放在服务器上。传输时顶部进度条会显示进度。</span></div>';
  html += '</div>';
  dcEl.innerHTML = html;
  if (showPair) {
    var codeEl = document.getElementById("transferCode");
    if (codeEl) codeEl.textContent = transferFormatCode(s.code);
    var linkText = document.getElementById("transferLinkText");
    if (linkText) linkText.textContent = window.location.origin + "/transfer?c=" + s.code;
    var copyBtn = document.getElementById("transferCopyLinkBtn");
    if (copyBtn) copyBtn.addEventListener("click", function() {
      var link = window.location.origin + "/transfer?c=" + s.code;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(link).then(function() { showToast("链接已复制", "success"); }).catch(function() { showToast(link, "info"); });
      } else { showToast(link, "info"); }
    });
  }
  var leaveBtn = document.getElementById("transferLeaveBtn");
  if (leaveBtn) leaveBtn.addEventListener("click", function() { transferLeaveRoom(); });
  var fileInput = document.getElementById("transferFileInput");
  if (fileInput) fileInput.addEventListener("change", function(e) {
    var files = e.target.files;
    if (files && files.length > 0) transferSendFiles(files);
    e.target.value = "";
  });
  transferSetConnectedUI(false);
  if (s.role === "host") transferSetStatus(showPair ? "等待对方输入传输码…" : "等待对方接入…", "");
  else transferSetStatus("正在建立点对点连接…", "");
  if (showPair) transferRenderQr();
}

function transferRenderQr() {
  var s = transferSession;
  var box = document.getElementById("transferQr");
  if (!s || !box || s.role !== "host") return;
  var link = window.location.origin + "/transfer?c=" + s.code;
  loadScriptOnce(TRANSFER_QR_LIB).then(function() {
    if (!transferSession || transferSession !== s) return;
    var el = document.getElementById("transferQr");
    if (!el || !window.QRCode) return;
    el.innerHTML = "";
    try { new QRCode(el, { text: link, width: 128, height: 128, colorDark: "#111111", colorLight: "#ffffff", correctLevel: QRCode.CorrectLevel.M }); } catch (e) {}
  }).catch(function() { /* 二维码库加载失败时不影响使用：链接仍可复制 */ });
}

function transferSetStatus(text, cls) {
  var el = document.getElementById("transferStatus");
  if (!el) return;
  el.textContent = text || "";
  el.className = "transfer-status" + (cls ? " " + cls : "");
}

function transferSetConnectedUI(on) {
  var input = document.getElementById("transferFileInput");
  if (input) input.disabled = !on;
  var lbl = document.getElementById("transferPickLabel");
  if (lbl) lbl.classList.toggle("hidden", !on);
  // 连接建立后把配对面板（传输码 / 链接 / 二维码）整块收起来；状态文案只由 #transferStatus 一处显示
  var pair = document.getElementById("transferPair");
  if (pair) pair.classList.toggle("hidden", on);
  if (!on) {
    var act = document.getElementById("transferActivity");
    if (act && !transferSending) act.classList.add("hidden");
  }
}

function transferLeaveRoom() {
  var s = transferSession;
  if (s) transferClearStored(s.code);
  transferCleanup();
  try { history.replaceState(null, "", "/transfer#transfer"); } catch (e) {}
  transferRenderLanding();
}

function transferCleanup() {
  transferStopPresence(true);
  var s = transferSession;
  if (!s) return;
  transferSession = null;
  s.left = true;
  if (s.receiveBarTimer) { clearTimeout(s.receiveBarTimer); s.receiveBarTimer = null; }
  if (s.receiveBarActive) { s.receiveBarActive = false; endTransferBar(); }
  if (s.pollTimer) { clearTimeout(s.pollTimer); s.pollTimer = null; }
  try { if (s.ws) s.ws.close(); } catch (e) {}
  try { if (s.dc) s.dc.close(); } catch (e) {}
  try { if (s.pc) s.pc.close(); } catch (e) {}
  if (s.urls) { for (var i = 0; i < s.urls.length; i++) { try { URL.revokeObjectURL(s.urls[i]); } catch (e) {} } s.urls = []; }
  if (s.ackWaiters) { for (var k in s.ackWaiters) { try { s.ackWaiters[k].resolve(false); } catch (e) {} } s.ackWaiters = {}; }
  s.remoteCandidates = [];
  s.incoming = null;
}

function transferOpenWs() {
  var s = transferSession;
  if (!s) return;
  var proto = window.location.protocol === "https:" ? "wss://" : "ws://";
  var url = proto + window.location.host + "/api/transfer/ws?code=" + encodeURIComponent(s.code) + "&role=" + s.role + "&token=" + encodeURIComponent(s.token);
  var ws;
  try { ws = new WebSocket(url); } catch (e) { transferStartPolling(); return; }
  s.ws = ws;
  ws.onopen = function() {
    if (!transferSession || transferSession !== s || s.ws !== ws) return;
    s.wsOpened = true;
    var q = s.wsQueue; s.wsQueue = [];
    for (var i = 0; i < q.length; i++) { try { ws.send(JSON.stringify(q[i])); } catch (e) {} }
    if (s.role === "guest") transferNewPeer(true);
  };
  ws.onmessage = function(ev) {
    if (!transferSession || transferSession !== s || s.ws !== ws) return;
    var msg = null;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (msg) transferHandleSignal(msg);
  };
  ws.onerror = function() {};
  ws.onclose = function() {
    if (!transferSession || transferSession !== s) return;
    if (s.ws === ws) s.ws = null;
    if (s.left) return;
    if (!s.wsOpened) { transferStartPolling(); return; }
    // 点对点通道已建立后信令断开不影响传输；还没连上就断了则提示
    if (s.dc && s.dc.readyState === "open") return;
    transferSetConnectedUI(false);
    transferSetStatus("信令连接已断开，请离开后重新创建房间", "bad");
  };
}

function transferStartPolling() {
  var s = transferSession;
  if (!s) return;
  s.mode = "d1";
  s.pollSince = 0;
  if (s.role === "guest" && !s.pc) transferNewPeer(true);
  var tick = function() {
    if (!transferSession || transferSession !== s) return;
    fetch("/api/transfer/room/" + encodeURIComponent(s.code) + "/poll?since=" + s.pollSince, { headers: { "X-Transfer-Token": s.token } })
      .then(function(r) {
        if (r.status === 404) return { __fatal: "房间不存在或已过期，请离开后重新创建" };
        if (r.status === 403) return { __fatal: "房间令牌已失效，请离开后重新创建" };
        return r.json();
      })
      .then(function(data) {
        if (!transferSession || transferSession !== s) return;
        if (data && data.__fatal) { transferSetConnectedUI(false); transferSetStatus(data.__fatal, "bad"); return; }
        if (!data || data.success === false) throw new Error((data && data.error) || "信令读取失败");
        var msgs = data.messages || [];
        for (var i = 0; i < msgs.length; i++) {
          if (msgs[i].id > s.pollSince) s.pollSince = msgs[i].id;
          if (msgs[i].message) transferHandleSignal(msgs[i].message);
        }
        s.pollTimer = setTimeout(tick, 700);
      })
      .catch(function() {
        if (!transferSession || transferSession !== s) return;
        s.pollTimer = setTimeout(tick, 1500);
      });
  };
  tick();
}

function transferSignalSend(obj) {
  var s = transferSession;
  if (!s) return;
  if (s.mode === "do") {
    if (s.ws && s.ws.readyState === 1) { try { s.ws.send(JSON.stringify(obj)); return; } catch (e) {} }
    else if (s.ws && s.ws.readyState === 0) { s.wsQueue.push(obj); return; }
  }
  fetch("/api/transfer/room/" + encodeURIComponent(s.code) + "/signal", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Transfer-Token": s.token },
    body: JSON.stringify({ message: obj })
  }).catch(function() {});
}

function transferNewPeer(isOfferer) {
  var s = transferSession;
  if (!s) return;
  if (typeof RTCPeerConnection === "undefined") { transferSetStatus("当前浏览器不支持 WebRTC 直连，请更换浏览器", "bad"); return; }
  if (s.pc) { try { s.pc.close(); } catch (e) {} s.pc = null; }
  var pc;
  try { pc = new RTCPeerConnection(TRANSFER_ICE); } catch (e) { transferSetStatus("无法创建 WebRTC 连接: " + (e.message || e), "bad"); return; }
  s.pc = pc;
  // 注意：这里不清空 s.remoteCandidates —— ICE 候选可能比 offer/answer 先到，要先排队、设置好 remoteDescription 后再补加
  pc.onicecandidate = function(e) {
    if (!transferSession || transferSession !== s) return;
    if (e.candidate) {
      var c = null;
      try { c = e.candidate.toJSON ? e.candidate.toJSON() : { candidate: e.candidate.candidate, sdpMid: e.candidate.sdpMid, sdpMLineIndex: e.candidate.sdpMLineIndex, usernameFragment: e.candidate.usernameFragment }; } catch (err) { c = null; }
      if (c && c.candidate) transferSignalSend({ type: "ice", candidate: c });
    }
  };
  pc.onconnectionstatechange = function() {
    if (!transferSession || transferSession !== s || s.pc !== pc) return;
    var st = pc.connectionState;
    if (st === "failed") {
      transferSetConnectedUI(false);
      transferSetStatus("点对点连接失败（可能受网络/NAT 限制，处于同一 Wi-Fi 时更容易直连）", "bad");
    } else if (st === "disconnected") {
      if (!s.dc || s.dc.readyState !== "open") transferSetStatus("连接中断，正在重试…", "");
    }
  };
  if (isOfferer) {
    var ch;
    try { ch = pc.createDataChannel("transfer", { ordered: true }); } catch (e) { transferSetStatus("无法创建数据通道: " + (e.message || e), "bad"); return; }
    transferSetupChannel(ch);
    pc.createOffer().then(function(offer) {
      return pc.setLocalDescription(offer);
    }).then(function() {
      if (!transferSession || transferSession !== s || s.pc !== pc) return;
      transferSignalSend({ type: "offer", sdp: pc.localDescription.sdp });
    }).catch(function(err) {
      if (transferSession === s) transferSetStatus("创建连接失败: " + (err.message || err), "bad");
    });
  } else {
    pc.ondatachannel = function(e) { transferSetupChannel(e.channel); };
  }
}

function transferHandleSignal(msg) {
  var s = transferSession;
  if (!s || !msg || typeof msg !== "object") return;
  var type = msg.type;
  if (type === "peer-joined") {
    if (!s.dc || s.dc.readyState !== "open") transferSetStatus(s.role === "host" ? "对方已进入房间，正在建立连接…" : "正在连接对方…", "");
    return;
  }
  if (type === "peer-left") {
    if (!s.dc || s.dc.readyState !== "open") { transferSetConnectedUI(false); transferSetStatus("对方已离开房间", "bad"); }
    return;
  }
  if (type === "offer") {
    if (s.role !== "host" || typeof msg.sdp !== "string") return;
    if (!s.pc) transferNewPeer(false);
    var pc = s.pc;
    if (!pc || pc.signalingState !== "stable") return;
    pc.setRemoteDescription({ type: "offer", sdp: msg.sdp })
      .then(function() { return transferFlushRemoteCandidates(); })
      .then(function() { return pc.createAnswer(); })
      .then(function(answer) { return pc.setLocalDescription(answer); })
      .then(function() {
        if (!transferSession || transferSession !== s || s.pc !== pc) return;
        transferSignalSend({ type: "answer", sdp: pc.localDescription.sdp });
      })
      .catch(function(err) { if (transferSession === s) transferSetStatus("建立连接失败: " + (err.message || err), "bad"); });
    return;
  }
  if (type === "answer") {
    if (s.role !== "guest" || !s.pc || typeof msg.sdp !== "string") return;
    if (s.pc.signalingState !== "have-local-offer") return;
    s.pc.setRemoteDescription({ type: "answer", sdp: msg.sdp })
      .then(function() { return transferFlushRemoteCandidates(); })
      .catch(function(err) { if (transferSession === s) transferSetStatus("建立连接失败: " + (err.message || err), "bad"); });
    return;
  }
  if (type === "ice" && msg.candidate && msg.candidate.candidate) {
    if (!s.pc || !s.pc.remoteDescription) { s.remoteCandidates.push(msg.candidate); return; }
    try { s.pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(function() {}); } catch (e) {}
  }
}

function transferFlushRemoteCandidates() {
  var s = transferSession;
  if (!s || !s.pc) return Promise.resolve();
  var list = s.remoteCandidates || [];
  s.remoteCandidates = [];
  var pc = s.pc;
  return list.reduce(function(p, c) {
    return p.then(function() {
      if (!transferSession || transferSession !== s || s.pc !== pc) return null;
      try { return pc.addIceCandidate(new RTCIceCandidate(c)).catch(function() {}); } catch (e) { return null; }
    });
  }, Promise.resolve());
}

function transferSetupChannel(dc) {
  var s = transferSession;
  if (!s) return;
  if (s.dc && s.dc !== dc) { try { s.dc.close(); } catch (e) {} }
  s.dc = dc;
  try { dc.binaryType = "arraybuffer"; } catch (e) {}
  try { dc.bufferedAmountLowThreshold = TRANSFER_BUFFER_LOW; } catch (e) {}
  var onOpen = function() {
    if (!transferSession || transferSession !== s || s.dc !== dc) return;
    if (s.pollTimer) { clearTimeout(s.pollTimer); s.pollTimer = null; }
    transferSetStatus("已连接，可以开始互传文件", "ok");
    transferSetConnectedUI(true);
    showToast("设备已连接", "success");
  };
  dc.onopen = onOpen;
  dc.onmessage = function(ev) { if (transferSession === s && s.dc === dc) transferOnChannelMessage(ev); };
  dc.onclose = function() {
    if (!transferSession || transferSession !== s || s.dc !== dc) return;
    transferSetConnectedUI(false);
    transferSetStatus("连接已断开，请离开房间后重新创建", "bad");
    if (s.ackWaiters) { for (var k in s.ackWaiters) { try { s.ackWaiters[k].resolve(false); } catch (e) {} } s.ackWaiters = {}; }
  };
  dc.onerror = function() {};
  if (dc.readyState === "open") onOpen();
}

// 互传进度共用顶部存储进度条：发送 / 接收开始时把「存储」滚成「传输」，结束后滚回并恢复存储用量
function transferBeginReceiveBar(s) {
  if (s.receiveBarTimer) { clearTimeout(s.receiveBarTimer); s.receiveBarTimer = null; }
  if (!s.receiveBarActive) { s.receiveBarActive = true; beginTransferBar(); }
}
function transferEndReceiveBarSoon(s) {
  if (s.receiveBarTimer) clearTimeout(s.receiveBarTimer);
  s.receiveBarTimer = setTimeout(function() {
    s.receiveBarTimer = null;
    if (transferSession !== s) return;
    if (s.receiveBarActive) { s.receiveBarActive = false; endTransferBar(); }
    var act = document.getElementById("transferActivity");
    if (act && !transferSending) act.classList.add("hidden");
  }, 1600);
}
function transferSetProgress(sent, total, label) {
  var pct = total > 0 ? Math.max(0, Math.min(100, Math.floor(sent / total * 100))) : 100;
  setTransferPercent(pct);
  var act = document.getElementById("transferActivity");
  if (act) act.classList.remove("hidden");
  var txt = document.getElementById("transferProgressText");
  if (txt) txt.textContent = (label || "") + (total > 0 ? " · " + pct + "%" : "");
}

function transferWaitAck(s, id, timeoutMs) {
  return new Promise(function(resolve) {
    var done = false;
    var finish = function(val) { if (done) return; done = true; clearTimeout(timer); if (s.ackWaiters && s.ackWaiters[id]) delete s.ackWaiters[id]; resolve(val); };
    var timer = setTimeout(function() { finish(false); }, timeoutMs);
    if (!s.ackWaiters) s.ackWaiters = {};
    s.ackWaiters[id] = { resolve: function(val) { finish(val === true); } };
  });
}

function transferWaitDrain(dc, s) {
  return new Promise(function(resolve, reject) {
    if (!transferSession || transferSession !== s || s.dc !== dc || dc.readyState !== "open") { reject(new Error("连接已断开")); return; }
    var done = false;
    var finish = function() {
      if (done) return; done = true;
      try { dc.removeEventListener("bufferedamountlow", finish); } catch (e) {}
      clearTimeout(timer);
      resolve();
    };
    var timer = setTimeout(finish, 120);
    try { dc.addEventListener("bufferedamountlow", finish); } catch (e) {}
  });
}

async function transferSendOne(s, file) {
  var dc = s.dc;
  if (!dc || dc.readyState !== "open") throw new Error("连接已断开");
  if (file.size > TRANSFER_MAX_FILE) throw new Error("单个文件超过 4GB，浏览器内存可能不足");
  var id = "f" + (++transferSeq) + "_" + Date.now();
  var name = (file && file.name) ? String(file.name) : "未命名文件";
  dc.send(JSON.stringify({ t: "meta", id: id, name: name, size: file.size, mime: file.type || "" }));
  var offset = 0;
  transferSetProgress(0, file.size, "正在发送 " + name);
  while (offset < file.size) {
    if (!transferSession || transferSession !== s || s.dc !== dc || dc.readyState !== "open") throw new Error("连接已断开");
    if (dc.bufferedAmount > TRANSFER_BUFFER_HIGH) { await transferWaitDrain(dc, s); continue; }
    var buf = await file.slice(offset, offset + TRANSFER_CHUNK_SIZE).arrayBuffer();
    if (!transferSession || transferSession !== s || s.dc !== dc || dc.readyState !== "open") throw new Error("连接已断开");
    if (dc.bufferedAmount > TRANSFER_BUFFER_HIGH) { await transferWaitDrain(dc, s); continue; }
    dc.send(buf);
    offset += buf.byteLength;
    transferSetProgress(offset, file.size, "正在发送 " + name);
  }
  dc.send(JSON.stringify({ t: "file-end", id: id }));
  await transferWaitAck(s, id, 20000);
  transferSetProgress(file.size, file.size, "已发送 " + name);
}

async function transferSendFiles(fileList) {
  var s = transferSession;
  if (!s || !s.dc || s.dc.readyState !== "open") { showToast("还没有连接到对方", "info"); return; }
  if (transferSending) { showToast("正在发送中，请稍候", "info"); return; }
  var files = Array.prototype.slice.call(fileList || []);
  if (!files.length) return;
  transferSending = true;
  var done = 0;
  beginTransferBar();
  try {
    for (var i = 0; i < files.length; i++) {
      await transferSendOne(s, files[i]);
      done++;
    }
    if (transferSession === s) showToast("已发送 " + done + " 个文件", "success");
  } catch (err) {
    if (transferSession === s) showToast("发送失败: " + ((err && err.message) || err), "error");
  } finally {
    endTransferBar();
    transferSending = false;
    if (transferSession === s) {
      if (done > 0) {
        setTimeout(function() {
          if (transferSession === s && !transferSending) {
            var act = document.getElementById("transferActivity");
            if (act) act.classList.add("hidden");
          }
        }, 2200);
      } else {
        var act0 = document.getElementById("transferActivity");
        if (act0) act0.classList.add("hidden");
      }
    }
  }
}

function transferAddReceived(name, blob) {
  var s = transferSession;
  if (!s) return;
  var wrap = document.getElementById("transferReceivedWrap");
  var list = document.getElementById("transferReceivedList");
  if (!wrap || !list) return;
  wrap.classList.remove("hidden");
  var url = URL.createObjectURL(blob);
  s.urls.push(url);
  var row = document.createElement("div");
  row.className = "transfer-file-row";
  var ic = document.createElement("span");
  ic.className = "transfer-file-icon";
  ic.setAttribute("aria-hidden", "true");
  ic.innerHTML = transferFileSvg();
  var meta = document.createElement("div");
  meta.className = "transfer-file-meta";
  var nameEl = document.createElement("span");
  nameEl.className = "transfer-received-name";
  nameEl.textContent = name;
  var sizeEl = document.createElement("span");
  sizeEl.className = "transfer-received-size";
  sizeEl.textContent = formatSize(blob.size);
  meta.appendChild(nameEl); meta.appendChild(sizeEl);
  var a = document.createElement("a");
  a.className = "btn btn-outline btn-sm";
  a.href = url;
  a.setAttribute("download", name);
  a.textContent = "保存文件";
  row.appendChild(ic); row.appendChild(meta); row.appendChild(a);
  list.appendChild(row);
  var countEl = document.getElementById("transferReceivedCount");
  if (countEl) countEl.textContent = list.children.length + " 个文件";
  // 接收完成后自动替用户点一次下载；浏览器拦截自动下载时，右侧「保存文件」按钮仍可手动保存
  setTimeout(function() {
    if (!transferSession || transferSession !== s) return;
    try { a.click(); } catch (e) {}
  }, 80);
}

function transferOnChannelMessage(ev) {
  var s = transferSession;
  if (!s) return;
  if (typeof ev.data === "string") {
    var msg = null;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.t === "meta") {
      var size = Number(msg.size);
      if (!isFinite(size) || size < 0 || size > TRANSFER_MAX_FILE) { showToast("对方发来的文件信息异常", "error"); s.incoming = null; if (s.receiveBarActive) transferEndReceiveBarSoon(s); return; }
      var fname = String(msg.name || "未命名文件").slice(0, 240);
      s.incoming = { id: String(msg.id || ""), name: fname, size: size, mime: String(msg.mime || "").slice(0, 120), chunks: [], received: 0 };
      transferBeginReceiveBar(s);
      transferSetProgress(0, size, "正在接收 " + fname);
      return;
    }
    if (msg.t === "file-end") {
      var inc = s.incoming;
      if (!inc || inc.id !== String(msg.id || "")) return;
      s.incoming = null;
      if (inc.received !== inc.size) { showToast("文件接收不完整，请重试", "error"); if (s.receiveBarActive) transferEndReceiveBarSoon(s); return; }
      var blob = new Blob(inc.chunks, { type: inc.mime || "application/octet-stream" });
      transferAddReceived(inc.name, blob);
      try { s.dc.send(JSON.stringify({ t: "ack", id: inc.id })); } catch (e) {}
      transferSetProgress(inc.size, inc.size, "已接收 " + inc.name);
      showToast("已收到 " + inc.name, "success");
      transferEndReceiveBarSoon(s);
      return;
    }
    if (msg.t === "ack") {
      var aid = String(msg.id || "");
      var w = s.ackWaiters && s.ackWaiters[aid];
      if (w) { delete s.ackWaiters[aid]; w.resolve(true); }
      return;
    }
    return;
  }
  var inc2 = s.incoming;
  if (!inc2) return;
  if (!(ev.data instanceof ArrayBuffer)) return;
  if (inc2.received + ev.data.byteLength > inc2.size) { showToast("接收数据超出文件声明大小", "error"); s.incoming = null; if (s.receiveBarActive) transferEndReceiveBarSoon(s); return; }
  inc2.chunks.push(ev.data);
  inc2.received += ev.data.byteLength;
  transferSetProgress(inc2.received, inc2.size, "正在接收 " + inc2.name);
}

  `);

  // ===== 文档预览（PDF / Markdown / docx）=====
  // 外部库按需懒加载：单文件部署不引入第三方 <script>，只有真的打开文档预览时才去 CDN 取
  js += block(String.raw`
var PREVIEW_LIBS = {
  pdf: ["https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js"],
  md: ["https://cdn.jsdelivr.net/npm/marked@12.0.2/marked.min.js"],
  docx: ["https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js", "https://cdn.jsdelivr.net/npm/mammoth@1.7.0/mammoth.browser.min.js"],
  text: ["https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/highlight.min.js"]
};
var previewLibCache = {};
function loadScriptOnce(url) {
  if (previewLibCache[url]) return previewLibCache[url];
  previewLibCache[url] = new Promise(function(resolve, reject) {
    var s = document.createElement("script");
    s.src = url; s.async = true;
    s.onload = function() { resolve(); };
    s.onerror = function() { previewLibCache[url] = null; reject(new Error("资源加载失败：" + url.split("/").pop())); };
    document.head.appendChild(s);
  });
  return previewLibCache[url];
}
function prefetchPreviewLib(kind) {
  var urls = PREVIEW_LIBS[kind] || [];
  if (kind === "text" && !document.getElementById("hljs-theme")) {
    // highlight.js 的暗色主题样式，跟脚本一起懒加载（加载失败也不影响纯文本预览）
    var lk = document.createElement("link");
    lk.id = "hljs-theme"; lk.rel = "stylesheet";
    lk.href = "https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github-dark.min.css";
    document.head.appendChild(lk);
  }
  return urls.reduce(function(p, u) { return p.then(function() { return loadScriptOnce(u); }); }, Promise.resolve());
}
// 取原始字节：走已经带好权限的预览 URL，不再单独开后门接口
function fetchPreviewBytes(url) {
  return fetch(url, { credentials: "same-origin" }).then(function(r) {
    if (!r.ok) throw new Error("读取文件失败（HTTP " + r.status + "）");
    return r.arrayBuffer();
  });
}
function renderPreviewFallback(el, err) {
  el.innerHTML = "";
  var msg = document.createElement("p");
  msg.style.cssText = "font-size:13px;color:#8c8c8c;margin:0;";
  msg.textContent = "无法预览：" + ((err && err.message) || "未知错误") + "（可下载后用本地应用打开）";
  el.appendChild(msg);
}
function renderDocPreview(el, kind, url, fileName) {
  el.innerHTML = "解析中…";
  var job = kind === "pdf" ? renderPdfPreview(el, url) : (kind === "md" ? renderMarkdownPreview(el, url) : renderDocxPreview(el, url));
  job.catch(function(e) { renderPreviewFallback(el, e); });
}
function renderPdfPreview(el, url) {
  var mod = window["pdfjs-dist/build/pdf"] || window.pdfjsLib;
  if (!mod) throw new Error("PDF 组件未就绪");
  mod.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
  return mod.getDocument({ url: url, withCredentials: true }).promise.then(function(pdf) {
    var total = pdf.numPages;
    var st = { page: 1, zoom: 1, rendering: false, again: false };
    el.innerHTML = "";
    el.style.textAlign = "left";

    var bar = document.createElement("div");
    bar.className = "pdf-bar";
    bar.innerHTML = '<button type="button" class="pdf-btn" data-pdf="prev" aria-label="上一页">‹</button>' +
      '<span class="pdf-info"><input type="number" class="pdf-page-input" id="pdfPageInput" min="1" max="' + total + '" value="1" aria-label="页码"> / <span id="pdfPageTotal">' + total + '</span></span>' +
      '<button type="button" class="pdf-btn" data-pdf="next" aria-label="下一页">›</button>' +
      '<span class="pdf-spacer"></span>' +
      '<button type="button" class="pdf-btn" data-pdf="out" aria-label="缩小">−</button>' +
      '<span class="pdf-zoom" id="pdfZoomLabel">100%</span>' +
      '<button type="button" class="pdf-btn" data-pdf="in" aria-label="放大">＋</button>';
    el.appendChild(bar);

    var stage = document.createElement("div");
    stage.className = "pdf-stage";
    var canvas = document.createElement("canvas");
    canvas.className = "pdf-canvas";
    stage.appendChild(canvas);
    el.appendChild(stage);

    var pageInput = bar.querySelector(".pdf-page-input");
    var zoomLabel = bar.querySelector("#pdfZoomLabel");
    var btnPrev = bar.querySelector('[data-pdf="prev"]');
    var btnNext = bar.querySelector('[data-pdf="next"]');

    function syncBar() {
      pageInput.value = st.page;
      zoomLabel.textContent = Math.round(st.zoom * 100) + "%";
      btnPrev.disabled = st.page <= 1;
      btnNext.disabled = st.page >= total;
    }

    function paint() {
      if (st.rendering) { st.again = true; return; }
      st.rendering = true;
      syncBar();
      pdf.getPage(st.page).then(function(page) {
        var base = page.getViewport({ scale: 1 });
        var avail = Math.min(el.clientWidth ? el.clientWidth - 32 : 640, 760);
        var fit = Math.max(0.2, avail / base.width);
        var vp = page.getViewport({ scale: fit * st.zoom });
        var dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.floor(vp.width * dpr);
        canvas.height = Math.floor(vp.height * dpr);
        canvas.style.width = Math.floor(vp.width) + "px";
        canvas.style.height = Math.floor(vp.height) + "px";
        return page.render({ canvasContext: canvas.getContext("2d"), viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null }).promise;
      }).then(function() {
        st.rendering = false;
        if (st.again) { st.again = false; paint(); }
      }).catch(function(e) {
        st.rendering = false;
        renderPreviewFallback(el, e);
      });
    }

    function go(n) {
      n = Math.max(1, Math.min(total, n | 0));
      if (n === st.page) { syncBar(); return; }
      st.page = n;
      paint();
    }

    bar.addEventListener("click", function(e) {
      var b = e.target && e.target.closest ? e.target.closest("[data-pdf]") : null;
      if (!b) return;
      var act = b.getAttribute("data-pdf");
      if (act === "prev") go(st.page - 1);
      else if (act === "next") go(st.page + 1);
      else if (act === "in") { st.zoom = Math.min(3, st.zoom + 0.25); paint(); }
      else if (act === "out") { st.zoom = Math.max(0.5, st.zoom - 0.25); paint(); }
    });
    pageInput.addEventListener("change", function() {
      var n = parseInt(pageInput.value, 10);
      if (!n || n < 1) n = 1;
      if (n > total) n = total;
      go(n);
    });

    paint();
  });
}
function renderMarkdownPreview(el, url) {
  if (typeof window.marked === "undefined") throw new Error("Markdown 组件未就绪");
  return fetchPreviewBytes(url).then(function(buf) {
    var text = new TextDecoder("utf-8").decode(new Uint8Array(buf));
    var renderer = new window.marked.Renderer();
    // 不渲染原始 HTML：markdown 里夹带的 <script>/<img onerror> 一律当纯文本显示
    renderer.html = function(t) { var d = document.createElement("div"); d.textContent = (t && t.text) || ""; return d.innerHTML; };
    var raw = window.marked.parse(text, { renderer: renderer, gfm: true, breaks: false });
    el.innerHTML = raw;
    el.querySelectorAll("a").forEach(function(a) { a.setAttribute("rel", "noopener noreferrer"); a.setAttribute("target", "_blank"); });
  });
}
  `);
  // HTML 预览：两种模式
  //   源码模式 —— 取回源码后转义显示在 <pre> 里，绝不执行
  //   运行模式 —— 塞进 sandbox iframe 内执行。sandbox 只给 allow-scripts，不给 allow-same-origin，
  //              于是 iframe 变成独立源：拿不到父页面 cookie/DOM，也不能跳转顶层页面
  js += block(String.raw`
function renderHtmlPreview(el, url, fileName, mode) {
  if (!el) return;
  el.innerHTML = "<span style=\"color:#8c8c8c\">加载中…</span>";
  fetchPreviewBytes(url).then(function(buf) {
    var src = new TextDecoder("utf-8").decode(buf);
    if (mode === "run") {
      // 运行模式：iframe 用 srcDoc 注入，sandbox 隔离
      el.innerHTML = "";
      var frame = document.createElement("iframe");
      frame.className = "html-run-frame";
  `);
  js += '      frame.setAttribute("sandbox", "allow-scripts");\n';   // 刻意不给 allow-same-origin / allow-top-navigation
  js += block(String.raw`
      frame.setAttribute("referrerpolicy", "no-referrer");
      frame.srcdoc = src;
      el.appendChild(frame);
    } else {
      // 源码模式：整体转义后放进 <pre>，只做展示
      var pre = document.createElement("pre");
      pre.className = "html-src";
      pre.textContent = src;   // textContent 天然不解析标签
      el.innerHTML = "";
      el.appendChild(pre);
    }
  }).catch(function(e) { renderPreviewFallback(el, e); });
}

function renderDocxPreview(el, url) {
  if (typeof window.mammoth === "undefined") throw new Error("Word 组件未就绪");
  return fetchPreviewBytes(url).then(function(buf) {
    return window.mammoth.convertToHtml({ arrayBuffer: buf });
  }).then(function(res) {
    // mammoth 会把文档里的超链接等转成 HTML；这里只保留一个安全的子集
    var tpl = document.createElement("div");
    tpl.innerHTML = res.value || "";
    var allowed = { P:1, BR:1, STRONG:1, B:1, EM:1, I:1, U:1, H1:1, H2:1, H3:1, H4:1, H5:1, H6:1, UL:1, OL:1, LI:1, TABLE:1, THEAD:1, TBODY:1, TR:1, TD:1, TH:1, BLOCKQUOTE:1, CODE:1, PRE:1, SPAN:1, DIV:1, A:1, IMG:1, HR:1, SUP:1, SUB:1 };
    (function strip(node) {
      var kids = Array.prototype.slice.call(node.children || []);
      kids.forEach(function(c) {
        if (!allowed[c.tagName]) { c.replaceWith(document.createTextNode(c.textContent || "")); return; }
        Array.prototype.slice.call(c.attributes || []).forEach(function(at) {
          var n = at.name.toLowerCase();
          var safe = (c.tagName === "A" && n === "href" && /^https?:/i.test(at.value)) || n === "colspan" || n === "rowspan" || n === "class";
          if (!safe) c.removeAttribute(at.name);
        });
        strip(c);
      });
    })(tpl);
    el.innerHTML = tpl.innerHTML;
    el.querySelectorAll("a").forEach(function(a) { a.setAttribute("rel", "noopener noreferrer"); a.setAttribute("target", "_blank"); });
  });
}

// ===== 纯文本 / 代码预览 =====
var TEXT_PREVIEW_MAX = 1024 * 1024;
var TEXT_HL_MAX = 200 * 1024;
var TEXT_EXTS = ["txt","text","log","json","jsonc","js","mjs","cjs","jsx","ts","tsx","css","scss","less","xml","yaml","yml","toml","ini","conf","cfg","env","sh","bash","zsh","ps1","bat","cmd","py","rb","go","rs","java","kt","c","h","cpp","hpp","cc","cs","php","sql","csv","tsv","lock","vue","svelte","graphql","proto","gitignore","dockerfile","makefile"];
function isTextLikeFile(fileName, fileType) {
  if (/^text\//.test(fileType) && !/text\/(html|markdown)/.test(fileType)) return true;
  var ext = (String(fileName || "").split(".").pop() || "").toLowerCase();
  return TEXT_EXTS.indexOf(ext) >= 0;
}
// 文本解码：UTF-8 严格解码，失败退 gb18030（预览与 TXT 阅读器共用）
function decodeTxtBytes(buf) {
  var bytes = new Uint8Array(buf);
  var text = "";
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch (eUtf8) {
    try { text = new TextDecoder("gb18030").decode(bytes); }
    catch (eGb) { text = new TextDecoder("utf-8").decode(bytes); }
  }
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  return text;
}

function renderTextPreview(el, url, fileName) {
  return fetchPreviewBytes(url).then(function(buf) {
    var text = decodeTxtBytes(buf);
    var pre = document.createElement("pre");
    pre.className = "text-src";
    var code = document.createElement("code");
    code.textContent = text;
    pre.appendChild(code);
    el.innerHTML = "";
    el.appendChild(pre);
    if (window.hljs && buf.byteLength <= TEXT_HL_MAX) {
      try {
        var ext = (String(fileName || "").split(".").pop() || "").toLowerCase();
        if (ext && window.hljs.getLanguage(ext)) code.className = "language-" + ext;
        window.hljs.highlightElement(code);
      } catch (eHl) { /* 高亮失败就保持纯文本 */ }
    }
  }).catch(function(e) { renderPreviewFallback(el, e); });
}

// ===== TXT 阅读器（全屏阅读模式：字号 / 主题 / 章节目录 / 进度记忆）=====
var TXT_READER_FONT_MIN = 14, TXT_READER_FONT_MAX = 28;
var TXT_CHAPTER_RE = /^\s{0,12}(第\s*[0-9０-９零〇一二两三四五六七八九十百千万]+\s*[章回节卷部篇集]|Chapter\s+\d+|CHAPTER\s+\d+|序章|楔子|尾声|后记|番外)([\s:：、.．\-].*)?$/;
var txtReaderState = { open: false, posKey: "", chapters: [], fontSize: 18, theme: "dark" };
var txtReaderScrollTimer = null;

function txtReaderPrefs() {
  var out = { fontSize: 18, theme: "dark" };
  try {
    var o = JSON.parse(localStorage.getItem("txtReaderPrefs") || "{}");
    if (o && typeof o.fontSize === "number" && o.fontSize >= TXT_READER_FONT_MIN && o.fontSize <= TXT_READER_FONT_MAX) out.fontSize = Math.round(o.fontSize);
    if (o && (o.theme === "dark" || o.theme === "sepia" || o.theme === "light")) out.theme = o.theme;
  } catch (e) {}
  return out;
}
function txtReaderSavePrefs() {
  try { localStorage.setItem("txtReaderPrefs", JSON.stringify({ fontSize: txtReaderState.fontSize, theme: txtReaderState.theme })); } catch (e) {}
}
function txtReaderPosKey(key) { return "txtReaderPos:" + (key || ""); }

function txtReaderApplyPrefs() {
  var d = document.getElementById("txtReader");
  if (!d) return;
  var content = document.getElementById("txtReaderContent");
  if (content) content.style.fontSize = txtReaderState.fontSize + "px";
  d.setAttribute("data-theme", txtReaderState.theme);
  var btns = d.querySelectorAll("[data-reader-theme]");
  for (var i = 0; i < btns.length; i++) btns[i].classList.toggle("on", btns[i].getAttribute("data-reader-theme") === txtReaderState.theme);
  var lab = document.getElementById("txtReaderFontLabel");
  if (lab) lab.textContent = txtReaderState.fontSize + "px";
}
function txtReaderSetFont(n) {
  txtReaderState.fontSize = Math.min(TXT_READER_FONT_MAX, Math.max(TXT_READER_FONT_MIN, n));
  txtReaderApplyPrefs();
  txtReaderSavePrefs();
}
function txtReaderSetTheme(t) {
  if (t !== "dark" && t !== "sepia" && t !== "light") return;
  txtReaderState.theme = t;
  txtReaderApplyPrefs();
  txtReaderSavePrefs();
}

// 把文本切成「开头 + 各章节」；识别不到 2 个以上章节标题就整篇当一段
function splitTxtChapters(text) {
  var lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  var marks = [];
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (line && line.length <= 60 && TXT_CHAPTER_RE.test(line)) marks.push({ line: i, title: line });
  }
  if (marks.length < 2) return { lines: lines, chapters: [] };
  var chapters = [];
  if (marks[0].line > 0) chapters.push({ title: "开头", from: 0, to: marks[0].line });
  for (var k = 0; k < marks.length; k++) {
    chapters.push({ title: marks[k].title, from: marks[k].line, to: k + 1 < marks.length ? marks[k + 1].line : lines.length });
  }
  return { lines: lines, chapters: chapters };
}

function txtReaderJumpChapter(idx) {
  var sc = document.getElementById("txtReaderScroll");
  var sec = document.getElementById("txtReaderChapterSec" + idx);
  if (!sc || !sec) return;
  var top = sec.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop - 12;
  sc.scrollTop = Math.max(0, top);
}

function txtReaderOnScroll() {
  var sc = document.getElementById("txtReaderScroll");
  if (!sc) return;
  var max = sc.scrollHeight - sc.clientHeight;
  var pct = max > 0 ? Math.min(100, Math.max(0, Math.round(sc.scrollTop / max * 100))) : 100;
  var fill = document.getElementById("txtReaderProgressFill");
  var lab = document.getElementById("txtReaderPct");
  if (fill) fill.style.width = pct + "%";
  if (lab) lab.textContent = pct + "%";
  var sel = document.getElementById("txtReaderChapter");
  if (sel && !sel.disabled && txtReaderState.chapters.length) {
    var secs = document.querySelectorAll("#txtReaderContent .txt-chapter");
    var cur = 0, base = sc.getBoundingClientRect().top;
    for (var i = 0; i < secs.length; i++) {
      if (secs[i].getBoundingClientRect().top - base <= 40) cur = i; else break;
    }
    sel.value = String(cur);
  }
  if (txtReaderScrollTimer) clearTimeout(txtReaderScrollTimer);
  txtReaderScrollTimer = setTimeout(function() {
    try { localStorage.setItem(txtReaderPosKey(txtReaderState.posKey), JSON.stringify({ pct: pct, at: Date.now() })); } catch (e) {}
  }, 300);
}

function ensureTxtReaderDom() {
  if (document.getElementById("txtReader")) return;
  var d = document.createElement("div");
  d.id = "txtReader";
  d.className = "txt-reader hidden";
  d.setAttribute("role", "dialog");
  d.setAttribute("aria-modal", "true");
  d.setAttribute("aria-label", "TXT 阅读器");
  d.innerHTML = '<div class="txt-reader-bar">' +
      '<span class="txt-reader-title" id="txtReaderTitle"></span>' +
      '<span class="txt-reader-spacer"></span>' +
      '<select class="txt-reader-chapter" id="txtReaderChapter" aria-label="章节目录"></select>' +
      '<button type="button" class="txt-reader-btn" id="txtReaderFontDec" title="减小字号" aria-label="减小字号">A−</button>' +
      '<span class="txt-reader-fontlabel" id="txtReaderFontLabel"></span>' +
      '<button type="button" class="txt-reader-btn" id="txtReaderFontInc" title="增大字号" aria-label="增大字号">A+</button>' +
      '<button type="button" class="txt-reader-btn" data-reader-theme="dark" title="深色">深色</button>' +
      '<button type="button" class="txt-reader-btn" data-reader-theme="sepia" title="护眼">护眼</button>' +
      '<button type="button" class="txt-reader-btn" data-reader-theme="light" title="浅色">浅色</button>' +
      '<button type="button" class="txt-reader-btn" id="txtReaderClose" title="关闭（Esc）">✕ 关闭</button>' +
    '</div>' +
    '<div class="txt-reader-scroll" id="txtReaderScroll" tabindex="0"><div class="txt-reader-page"><article class="txt-reader-content" id="txtReaderContent"></article></div></div>' +
    '<div class="txt-reader-foot"><span class="txt-reader-progress"><i id="txtReaderProgressFill"></i></span><span id="txtReaderPct">0%</span></div>';
  document.body.appendChild(d);
  document.getElementById("txtReaderClose").addEventListener("click", closeTxtReader);
  document.getElementById("txtReaderFontDec").addEventListener("click", function() { txtReaderSetFont(txtReaderState.fontSize - 2); });
  document.getElementById("txtReaderFontInc").addEventListener("click", function() { txtReaderSetFont(txtReaderState.fontSize + 2); });
  var tbs = d.querySelectorAll("[data-reader-theme]");
  for (var i = 0; i < tbs.length; i++) tbs[i].addEventListener("click", function() { txtReaderSetTheme(this.getAttribute("data-reader-theme")); });
  document.getElementById("txtReaderScroll").addEventListener("scroll", txtReaderOnScroll);
  document.getElementById("txtReaderChapter").addEventListener("change", function() {
    var v = this.value;
    if (v !== "") txtReaderJumpChapter(Number(v));
  });
  document.addEventListener("keydown", function(e) {
    if (txtReaderState.open && e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeTxtReader(); }
  }, true);
}

function renderTxtReaderText(text) {
  var content = document.getElementById("txtReaderContent");
  var sel = document.getElementById("txtReaderChapter");
  if (!content) return;
  var parsed = splitTxtChapters(text);
  txtReaderState.chapters = parsed.chapters;
  content.innerHTML = "";
  content.style.fontSize = txtReaderState.fontSize + "px";
  if (parsed.chapters.length) {
    sel.disabled = false;
    sel.innerHTML = "";
    for (var i = 0; i < parsed.chapters.length; i++) {
      var ch = parsed.chapters[i];
      var sec = document.createElement("section");
      sec.className = "txt-chapter";
      sec.id = "txtReaderChapterSec" + i;
      if (ch.title !== "开头") {
        var h = document.createElement("h2");
        h.className = "txt-chapter-title";
        h.textContent = ch.title;
        sec.appendChild(h);
      }
      var body = document.createElement("div");
      body.textContent = parsed.lines.slice(ch.from + (ch.title !== "开头" ? 1 : 0), ch.to).join("\n");
      sec.appendChild(body);
      content.appendChild(sec);
      var opt = document.createElement("option");
      opt.value = String(i);
      opt.textContent = ch.title;
      sel.appendChild(opt);
    }
    sel.value = "0";
  } else {
    content.textContent = text;
    sel.disabled = true;
    sel.innerHTML = '<option value="">无章节</option>';
  }
  var sc = document.getElementById("txtReaderScroll");
  sc.scrollTop = 0;
  var saved = null;
  try { saved = JSON.parse(localStorage.getItem(txtReaderPosKey(txtReaderState.posKey)) || "null"); } catch (e) {}
  if (saved && typeof saved.pct === "number" && saved.pct > 0) {
    requestAnimationFrame(function() {
      var max = sc.scrollHeight - sc.clientHeight;
      sc.scrollTop = Math.max(0, Math.round(max * saved.pct / 100));
      txtReaderOnScroll();
    });
  } else {
    txtReaderOnScroll();
  }
}

function openTxtReader(url, name, posKey) {
  ensureTxtReaderDom();
  var prefs = txtReaderPrefs();
  txtReaderState.fontSize = prefs.fontSize;
  txtReaderState.theme = prefs.theme;
  txtReaderState.posKey = posKey || name || "";
  var d = document.getElementById("txtReader");
  var title = document.getElementById("txtReaderTitle");
  if (title) title.textContent = name || "TXT 阅读器";
  var content = document.getElementById("txtReaderContent");
  content.textContent = "加载中…";
  var sel = document.getElementById("txtReaderChapter");
  sel.disabled = true;
  sel.innerHTML = "";
  d.classList.remove("hidden");
  document.body.style.overflow = "hidden";
  txtReaderState.open = true;
  txtReaderApplyPrefs();
  fetchPreviewBytes(url).then(function(buf) {
    if (!txtReaderState.open) return;
    renderTxtReaderText(decodeTxtBytes(buf));
  }).catch(function(e) {
    content.textContent = "加载失败：" + ((e && e.message) || e);
  });
}

function closeTxtReader() {
  var d = document.getElementById("txtReader");
  if (!d || !txtReaderState.open) return;
  var sc = document.getElementById("txtReaderScroll");
  if (sc) {
    var max = sc.scrollHeight - sc.clientHeight;
    var pct = max > 0 ? Math.max(0, Math.round(sc.scrollTop / max * 100)) : 0;
    try { localStorage.setItem(txtReaderPosKey(txtReaderState.posKey), JSON.stringify({ pct: pct, at: Date.now() })); } catch (e) {}
  }
  txtReaderState.open = false;
  d.classList.add("hidden");
  document.body.style.overflow = "";
  var content = document.getElementById("txtReaderContent");
  if (content) content.textContent = "";
}

// ===== 图片灯箱（点击放大 / 滚轮缩放 / 左右切换 / 旋转 / Esc 关闭）=====
var lightboxState = { items: [], index: 0, scale: 1, rot: 0, x: 0, y: 0 };

function lightboxImageItems() {
  var out = [];
  if (typeof currentFiles !== "undefined" && currentFiles && currentFiles.length) {
    for (var i = 0; i < currentFiles.length; i++) {
      var f = currentFiles[i];
      if (!f || f.type === "folder") continue;
      var nm = f.name || f.key || "";
      if (/\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i.test(nm)) {
        var u = withSrc("/api/file/" + encodeURIComponent(f.key));
        out.push({ name: nm, url: u + (u.indexOf("?") >= 0 ? "&" : "?") + "inline=1" });
      }
    }
  }
  return out;
}

function ensureLightboxDom() {
  if (document.getElementById("lightbox")) return;
  var d = document.createElement("div");
  d.id = "lightbox";
  d.className = "lightbox hidden";
  d.innerHTML = '<div class="lightbox-top"><span id="lightboxName"></span><button type="button" class="lightbox-btn" id="lightboxClose" aria-label="关闭">✕</button></div>' +
    '<img id="lightboxImg" alt="">' +
    '<button type="button" class="lightbox-nav lightbox-prev" id="lightboxPrev" aria-label="上一张">‹</button>' +
    '<button type="button" class="lightbox-nav lightbox-next" id="lightboxNext" aria-label="下一张">›</button>' +
    '<div class="lightbox-bar"><button type="button" class="lightbox-btn" id="lightboxZoomOut" aria-label="缩小">−</button>' +
    '<span id="lightboxZoomLabel">100%</span>' +
    '<button type="button" class="lightbox-btn" id="lightboxZoomIn" aria-label="放大">＋</button>' +
    '<button type="button" class="lightbox-btn" id="lightboxRotate">⟳ 旋转</button>' +
    '<span id="lightboxCount"></span></div>';
  document.body.appendChild(d);
  var img = document.getElementById("lightboxImg");
  document.getElementById("lightboxClose").addEventListener("click", closeLightbox);
  document.getElementById("lightboxPrev").addEventListener("click", function() { lightboxStep(-1); });
  document.getElementById("lightboxNext").addEventListener("click", function() { lightboxStep(1); });
  document.getElementById("lightboxZoomIn").addEventListener("click", function() { lightboxZoom(1.2); });
  document.getElementById("lightboxZoomOut").addEventListener("click", function() { lightboxZoom(1 / 1.2); });
  document.getElementById("lightboxRotate").addEventListener("click", function() { lightboxState.rot = (lightboxState.rot + 90) % 360; lightboxApply(); });
  d.addEventListener("click", function(e) { if (e.target === d) closeLightbox(); });
  img.addEventListener("wheel", function(e) { e.preventDefault(); lightboxZoom(e.deltaY < 0 ? 1.15 : 1 / 1.15); }, { passive: false });
  img.addEventListener("dblclick", function() { lightboxZoom(lightboxState.scale < 2 ? 2 : 0.5); });
  // 放大后可以拖动查看：pointer 事件平移（不是 HTML5 拖拽 → 不会触发全局的 drop 上传）
  img.draggable = false;   // 关掉 <img> 的原生拖拽（否则 Chrome 会带出 image 文件走 document drop → uploadFiles）
  img.addEventListener("dragstart", function(e) { e.preventDefault(); });
  var lbDrag = null;
  img.addEventListener("pointerdown", function(e) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (lightboxState.scale <= 1.001) return;   // 没放大时不平移（仍可双击放大）
    lbDrag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: lightboxState.x, oy: lightboxState.y };
    try { img.setPointerCapture(e.pointerId); } catch (err) {}
    img.classList.add("dragging");
  });
  img.addEventListener("pointermove", function(e) {
    if (!lbDrag || e.pointerId !== lbDrag.id) return;
    lightboxState.x = lbDrag.ox + (e.clientX - lbDrag.sx);
    lightboxState.y = lbDrag.oy + (e.clientY - lbDrag.sy);
    lightboxApply();
  });
  function endLightboxDrag(e) {
    if (!lbDrag) return;
    try { img.releasePointerCapture(lbDrag.id); } catch (err) {}
    lbDrag = null;
    img.classList.remove("dragging");
  }
  img.addEventListener("pointerup", endLightboxDrag);
  img.addEventListener("pointercancel", endLightboxDrag);
  img.addEventListener("lostpointercapture", function() { lbDrag = null; img.classList.remove("dragging"); });
}

// 把平移限制在「放大后的图还能看到」的范围内（防止把图拖丢）
function lightboxClampPan() {
  var img = document.getElementById("lightboxImg");
  if (!img) return;
  if (lightboxState.scale <= 1.001) { lightboxState.x = 0; lightboxState.y = 0; return; }
  var w = img.clientWidth || 0, h = img.clientHeight || 0;
  if (!w || !h) return;
  var rad = (lightboxState.rot || 0) * Math.PI / 180;
  var c = Math.abs(Math.cos(rad)), sn = Math.abs(Math.sin(rad));
  var bw = (w * c + h * sn) * lightboxState.scale;   // 旋转+缩放后的外接盒
  var bh = (w * sn + h * c) * lightboxState.scale;
  var mx = Math.max(0, (bw - window.innerWidth) / 2);
  var my = Math.max(0, (bh - window.innerHeight) / 2);
  if (lightboxState.x > mx) lightboxState.x = mx; else if (lightboxState.x < -mx) lightboxState.x = -mx;
  if (lightboxState.y > my) lightboxState.y = my; else if (lightboxState.y < -my) lightboxState.y = -my;
}

function lightboxApply() {
  var img = document.getElementById("lightboxImg");
  if (!img) return;
  lightboxClampPan();
  img.classList.toggle("zoomed", lightboxState.scale > 1.001);
  img.style.transform = "translate(" + lightboxState.x + "px, " + lightboxState.y + "px) scale(" + lightboxState.scale + ") rotate(" + lightboxState.rot + "deg)";
  document.getElementById("lightboxZoomLabel").textContent = Math.round(lightboxState.scale * 100) + "%";
  var it = lightboxState.items[lightboxState.index] || {};
  document.getElementById("lightboxName").textContent = it.name || "";
  var multi = lightboxState.items.length > 1;
  document.getElementById("lightboxPrev").style.display = multi ? "" : "none";
  document.getElementById("lightboxNext").style.display = multi ? "" : "none";
  document.getElementById("lightboxCount").textContent = multi ? (lightboxState.index + 1) + " / " + lightboxState.items.length : "";
}

function lightboxShow(i) {
  var it = lightboxState.items[i];
  if (!it) return;
  lightboxState.index = i;
  lightboxState.scale = 1;
  lightboxState.rot = 0;
  lightboxState.x = 0;
  lightboxState.y = 0;
  var img = document.getElementById("lightboxImg");
  img.src = it.url;
  img.alt = it.name || "";
  img.style.transform = "";
  lightboxApply();
}

function lightboxZoom(f) {
  lightboxState.scale = Math.max(0.2, Math.min(8, lightboxState.scale * f));
  lightboxApply();
}

function lightboxStep(d) {
  var n = lightboxState.items.length;
  if (n < 2) return;
  lightboxShow((lightboxState.index + d + n) % n);
}

function openLightbox(srcUrl, fileName, allowList) {
  ensureLightboxDom();
  var items = allowList ? lightboxImageItems() : [];
  var idx = -1;
  for (var i = 0; i < items.length; i++) { if (items[i].name === fileName) { idx = i; break; } }
  if (idx < 0) { items = [{ name: fileName || "", url: srcUrl }]; idx = 0; }
  lightboxState.items = items;
  document.getElementById("lightbox").classList.remove("hidden");
  document.body.style.overflow = "hidden";
  lightboxShow(idx);
}

function closeLightbox() {
  var d = document.getElementById("lightbox");
  if (!d) return;
  d.classList.add("hidden");
  document.body.style.overflow = "";
  lightboxState.x = 0;
  lightboxState.y = 0;
  var img = document.getElementById("lightboxImg");
  if (img) { img.src = ""; img.style.transform = ""; img.classList.remove("dragging", "zoomed"); }
}

document.addEventListener("keydown", function(e) {
  var d = document.getElementById("lightbox");
  if (!d || d.classList.contains("hidden")) return;
  if (e.key === "Escape") { e.preventDefault(); closeLightbox(); }
  else if (e.key === "ArrowLeft") { e.preventDefault(); lightboxStep(-1); }
  else if (e.key === "ArrowRight") { e.preventDefault(); lightboxStep(1); }
  else if (e.key === "+" || e.key === "=") { e.preventDefault(); lightboxZoom(1.25); }
  else if (e.key === "-") { e.preventDefault(); lightboxZoom(1 / 1.25); }
  else if (e.key === "0") { e.preventDefault(); lightboxState.scale = 1; lightboxState.rot = 0; lightboxApply(); }
});

function renderDetailView(info, key, isShared) {
  var fileName = info.fileName || info.key.split("/").pop();
  var fileSize = info.fileSize || info.size || 0;
  var fileType = info.fileType || info.type || "unknown";
  var isImage = /^image\//.test(fileType);
  var isVideo = /^video\//.test(fileType);
  var isAudio = /^audio\//.test(fileType) || /\.(mp3|wav|flac|aac|ogg|m4a|opus)$/i.test(fileName);
  var fileKey = info.fileKey || key;
  var downloadUrl;
  if (isShared) {
    downloadUrl = "/api/share/" + key + "/file";
  } else if (currentUser) {
    // 带上当前显示源：同一路径可能在多个源各有一份，用户看到的是哪个源就下哪个
    downloadUrl = withSrc("/api/file/" + encodeURIComponent(fileKey));
  } else {
    downloadUrl = "/api/public/file/" + encodeURIComponent(fileKey);
  }
  // 预览用 URL：登录态走 inline，避免 attachment 头
  var previewUrl = (!isShared && currentUser)
    ? downloadUrl + (downloadUrl.indexOf("?") >= 0 ? "&" : "?") + "inline=1"
    : downloadUrl;
  var isPdf = /\.pdf$/i.test(fileName) || fileType === "application/pdf";
  var isMarkdown = /\.(md|markdown)$/i.test(fileName) || /markdown/.test(fileType);
  var isDocx = /\.docx$/i.test(fileName) || /wordprocessingml\.document/.test(fileType);
  var isHtml = /\.(html?|xhtml)$/i.test(fileName) || /text\/html/.test(fileType);
  var isText = isTextLikeFile(fileName, fileType);
  // 文档太大就不自动预览（避免卡住浏览器），仍可下载
  var DOC_PREVIEW_MAX = 10 * 1024 * 1024;
  var DOCX_PREVIEW_MAX = 5 * 1024 * 1024;
  var hasDocPreview = ((isPdf || isMarkdown) && fileSize <= DOC_PREVIEW_MAX) || (isDocx && fileSize <= DOCX_PREVIEW_MAX);

  var html = '<div class="detail-card">';
  html += '<h2 style="margin-bottom:16px;color:#e6e6e6;word-break:break-all;">' + escapeHtml(fileName) + '</h2>';

  // Preview
  if (isImage) {
    html += '<div class="detail-preview"><img id="detailImage" draggable="false" src="' + previewUrl + '" alt="preview" style="cursor:zoom-in;" title="点击放大" onerror="this.parentElement.innerHTML=\'<p style=color:#8c8c8c>无法预览</p>\'"></div>';
  } else if (isVideo) {
    html += '<div class="detail-preview mp-host">' + buildMediaPlayerHtml("video", previewUrl, fileName) + '</div>';
  } else if (isAudio) {
    html += '<div class="detail-preview mp-host">' + buildMediaPlayerHtml("audio", previewUrl, fileName) + '</div>';
  } else if (hasDocPreview && isPdf) {
    html += '<div id="docPreview" class="detail-preview doc-preview" style="text-align:left;padding:12px 16px;color:#8c8c8c;font-size:13px;">加载预览中…</div>';
  } else if (hasDocPreview && isMarkdown) {
    html += '<div id="docPreview" class="detail-preview doc-preview" style="text-align:left;padding:12px 16px;color:#8c8c8c;font-size:13px;">加载预览中…</div>';
  } else if (hasDocPreview && isDocx) {
    html += '<div id="docPreview" class="detail-preview doc-preview" style="text-align:left;padding:12px 16px;color:#8c8c8c;font-size:13px;">加载预览中…</div>';
  } else if (isHtml) {
  `);
  // HTML 预览：两种模式 —— 源码（转义后展示）/ 运行（沙箱 iframe 内执行）
  js += block(String.raw`
    html += '<div class="html-preview-modes">';
    html += '<label class="pv-opt"><input type="radio" name="htmlPreviewMode" value="source" id="pvModeSource">源码模式</label>';
    html += '<label class="pv-opt"><input type="radio" name="htmlPreviewMode" value="run" id="pvModeRun">运行模式</label>';
    html += '</div>';
    html += '<div id="htmlPreview" class="detail-preview doc-preview" style="text-align:left;padding:12px 16px;color:#8c8c8c;font-size:13px;">加载中…</div>';
  } else if (isText) {
    if (fileSize > TEXT_PREVIEW_MAX) {
      html += '<div class="detail-preview" style="padding:32px 16px;color:#8c8c8c;">' + getFileIcon(fileName, 64);
      html += '<p style="margin-top:12px;font-size:13px;">文本较大（' + formatSize(fileSize) + '，预览上限 1 MB），可直接下载查看</p></div>';
    } else {
      html += '<div id="textPreview" class="detail-preview text-preview" style="text-align:left;color:#8c8c8c;font-size:13px;">加载中…</div>';
    }
  } else if ((isPdf || isMarkdown || isDocx) && !hasDocPreview) {
    // 超出预览体积上限：给出明确说明，而不是静默退化成图标
    html += '<div class="detail-preview" style="padding:32px 16px;color:#8c8c8c;">' + getFileIcon(fileName, 64);
    html += '<p style="margin-top:12px;font-size:13px;">文件较大（' + formatSize(fileSize) + '），为免浏览器卡顿不自动预览，可直接下载查看</p></div>';
  } else {
    html += '<div class="detail-preview" style="padding:40px;color:#8c8c8c;">' + getFileIcon(fileName, 64) + '</div>';
  }

  // Info（左侧类型 / 大小 / 时间 / 分享者；右侧是脱敏后的存储源类别）
  html += '<div class="detail-facts">';
  html += '<div class="detail-info">';
  html += '<span class="label">类型</span><span class="value">' + escapeHtml(getFileTypeLabel(fileName)) + '</span>';
  html += '<span class="label">大小</span><span class="value">' + formatSize(fileSize) + '</span>';
  if (info.uploaded || info.created) { html += '<span class="label">时间</span><span class="value">' + formatDate(info.uploaded || info.created) + '</span>'; }
  if (info.createdBy) { html += '<span class="label">分享者</span><span class="value">' + escapeHtml(info.createdBy) + '</span>'; }
  html += '</div>';
  if (info.storageLabel) {
    html += '<div class="detail-storage" title="只显示存储服务类型，不公开存储位置与凭据">';
    html += '<span class="detail-storage-label">存储源</span>';
    html += '<span class="detail-storage-value">' + detailStorageLogo(info.storageProvider) + '<span>' + escapeHtml(info.storageLabel) + '</span></span>';
    html += '</div>';
  }
  html += '</div>';

  // Download button
  html += '<a class="btn btn-primary" href="' + downloadUrl + '" download data-size="' + (Number(fileSize) || 0) + '" data-name="' + escapeAttr(fileName) + '" style="margin-bottom:16px;">' + menuIcon("download") + '下载</a>';
  if (isText && fileSize <= TEXT_PREVIEW_MAX) {
    html += '<button class="btn btn-outline" id="openTxtReaderBtn" type="button" style="margin-bottom:16px;margin-left:8px;" title="全屏阅读（字号 / 主题 / 章节目录 / 进度记忆）">' + menuIcon("book") + '阅读模式</button>';
  }
  if (currentRole === "admin" && !isShared && info.src) {
    html += '<button class="btn btn-outline" id="detailDeliverBtn" type="button" style="margin-bottom:16px;margin-left:8px;" title="由服务器把这个文件投递到另一个存储源，不经过本机">' + menuIcon("deliver") + '跨源投递</button>';
  }

  // Share section (only for logged-in users viewing their own files)
  if (!isShared && currentUser && fileKey) {
    html += '<div class="share-section">';
    html += '<p style="font-size:14px;color:#8c8c8c;margin-bottom:8px;">分享此文件</p>';
    html += '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">';
    html += '<select id="shareExpiry" aria-label="分享有效期">';
    html += '<option value="1">1 小时</option><option value="24" selected>1 天</option>';
    html += '<option value="168">7 天</option><option value="720">30 天</option><option value="0">永久有效</option>';
    html += '</select>';
    html += '<label style="display:inline-flex;align-items:center;gap:5px;font-size:13px;color:#c9c9c9;cursor:pointer;white-space:nowrap;user-select:none;"><input type="checkbox" id="sharePasscodeChk" style="cursor:pointer;margin:0;order:2;">需提取码</label>';
    html += '<input type="text" id="shareCustomId" placeholder="自定义链接（可选，如 my-report）" maxlength="64" spellcheck="false" style="padding:6px 8px;background:#131313;border:1px solid #4a4a4a;border-radius:4px;color:#e6e6e6;font-size:13px;width:220px;">';
    html += '<button class="btn btn-outline btn-sm" id="genShareBtn" data-key="' + escapeAttr(fileKey) + '">生成分享链接</button>';
    html += '</div>';
    html += '<div id="shareResult" style="margin-top:8px;"></div>';
    html += '</div>';
  }

  html += '</div>';
  document.getElementById("detailContent").innerHTML = html;
  enhanceSelects(document.getElementById("detailContent"));
  if (isVideo || isAudio) { initMediaPlayers(document.getElementById("detailContent")); }
  // 文档预览（PDF / Markdown / docx）：按需加载外部库，单文件部署无需第三方脚本引入
  if (hasDocPreview) {
    var dp = document.getElementById("docPreview");
    var docKind = isPdf ? "pdf" : (isMarkdown ? "md" : "docx");
    if (dp) { prefetchPreviewLib(docKind).then(function() { renderDocPreview(dp, docKind, previewUrl, fileName); }).catch(function(e) { renderPreviewFallback(dp, e); }); }
  }
  // 纯文本 / 代码预览：highlight.js 尽力而为，加载失败也照样显示纯文本
  if (isText) {
    var tp = document.getElementById("textPreview");
    if (tp) prefetchPreviewLib("text").catch(function() { return null; }).then(function() { return renderTextPreview(tp, previewUrl, fileName); });
  }
  var detailImg = document.getElementById("detailImage");
  if (detailImg) detailImg.addEventListener("click", function() { openLightbox(previewUrl, fileName, !isShared && !!currentUser); });
  var txtReaderBtn = document.getElementById("openTxtReaderBtn");
  if (txtReaderBtn) txtReaderBtn.addEventListener("click", function() { openTxtReader(previewUrl, fileName, fileKey); });
  var detailDeliverBtn = document.getElementById("detailDeliverBtn");
  if (detailDeliverBtn) detailDeliverBtn.addEventListener("click", function() { openDeliverDialog(fileKey, info.src); });
  `);
  // HTML 预览：默认源码模式；切换单选按钮时重渲染
  js += block(String.raw`
  if (isHtml) {
    var hp = document.getElementById("htmlPreview");
    var modeRadios = document.querySelectorAll('input[name="htmlPreviewMode"]');
    var setMode = function(mode) { renderHtmlPreview(hp, previewUrl, fileName, mode); };
    if (hp) {
      var srcRadio = document.getElementById("pvModeSource");
      srcRadio.checked = true;   // 源码模式为默认（不执行任何脚本）
      setMode("source");
      modeRadios.forEach(function(r) {
        r.addEventListener("change", function() { if (r.checked) setMode(r.value); });
      });
    }
  }
  var gsb = document.getElementById("genShareBtn");
  if (gsb) gsb.addEventListener("click", function() { createShareLink(gsb.getAttribute("data-key")); });
}

var selectedExpiryHours = 24;

function createShareLink(fileKey) {
  var sel = document.getElementById("shareExpiry");
  var expireHours = sel ? parseInt(sel.value, 10) || 0 : selectedExpiryHours;
  if (sel && sel.value === "0") expireHours = 0;
  var btn = document.getElementById("genShareBtn");
  btn.disabled = true;
  btn.textContent = "生成中...";
  apiFetch("/api/share", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: fileKey, expireHours: selectedExpiryHours, autoPasscode: document.getElementById("sharePasscodeChk").checked, customId: (document.getElementById("shareCustomId") || {}).value || "" }) })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.success) {
        var fullUrl = window.location.origin + data.url;
        var expiryText = "";
        if (data.expiresAt) {
          var d = new Date(data.expiresAt);
          expiryText = "（有效期至 " + d.getFullYear() + "-" + pad(d.getMonth()+1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + "）";
        } else {
          expiryText = "（永久有效）";
        }
        var pcText = data.hasPasscode ? '<div style="font-size:12px;color:var(--accent);margin-top:4px;">提取码：<b>' + escapeHtml(data.passcode) + '</b>（请一并告知对方）</div>' : "";
        document.getElementById("shareResult").innerHTML = '<div class="share-link-box"><input type="text" value="' + fullUrl + '" readonly id="shareLinkInput"><button class="btn btn-primary btn-sm" onclick="copyShareLink()">复制</button></div><div style="font-size:12px;color:#8c8c8c;margin-top:4px;">' + expiryText + '</div>' + pcText;
        var ci = document.getElementById("shareCustomId");
    if (ci) ci.value = "";
    showToast("分享链接已生成", "success");
      } else {
        showToast("生成失败: " + (data.error || "未知错误"), "error");
      }
    })
    .finally(function() { btn.disabled = false; btn.textContent = "生成分享链接"; });
}

function copyShareLink() {
  var input = document.getElementById("shareLinkInput");
  if (!input) return;
  input.select();
  document.execCommand("copy");
  showToast("已复制到剪贴板", "success");
}

function buildMediaPlayerHtml(kind, src, fileName) {
  var isAudio = kind === "audio";
  var playSvg = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14z"/></svg>';
  var volSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';
  var fsSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>';
  var checkSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg>';
  var speeds = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
  var speedItems = "";
  for (var i = 0; i < speeds.length; i++) {
    var sp = speeds[i];
    var spLabel = sp + "×";
    speedItems += '<button type="button" class="mp-speed-item' + (sp === 1 ? ' is-selected' : '') + '" data-speed="' + sp + '" role="menuitemradio" aria-checked="' + (sp === 1 ? 'true' : 'false') + '"><span>' + spLabel + '</span>' + checkSvg + '</button>';
  }
  if (isAudio) {
    speedItems += '<div class="mp-speed-note">切换下方「可变调」可随倍速同步升降音高</div>';
  }
  var out = '<div class="mp-player ' + (isAudio ? 'mp-audio' : 'mp-video') + '" data-mp-kind="' + kind + '">';
  if (isAudio) {
    out += '<div class="mp-audio-head">';
    out += '<div class="mp-audio-art">' + getFileIcon(fileName, 48) + '</div>';
    out += '<div class="mp-audio-meta"><span class="mp-audio-badge mp-rate-badge">1×</span><span class="mp-audio-badge mp-pitch-badge">不变调</span></div>';
    out += '</div>';
    out += '<audio preload="metadata" playsinline src="' + src + '"></audio>';
  } else {
    out += '<div class="mp-video-stage">';
    out += '<video preload="metadata" playsinline src="' + src + '"></video>';
    out += '<button type="button" class="mp-center-btn" data-mp-act="toggle" aria-label="播放">' + playSvg + '</button>';
    out += '</div>';
  }
  out += '<div class="mp-controls">';
  out += '<div class="mp-progress" role="slider" tabindex="0" aria-label="播放进度" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0" aria-valuetext="0:00">';
  out += '<div class="mp-track"><div class="mp-buf"></div><div class="mp-fill"></div><div class="mp-thumb"></div></div>';
  out += '<div class="mp-hover-tip" aria-hidden="true">0:00</div>';
  out += '</div>';
  out += '<div class="mp-row">';
  out += '<div class="mp-group">';
  out += '<button type="button" class="mp-btn mp-icon-btn mp-play-btn" data-mp-act="toggle" aria-label="播放" title="播放 / 暂停（空格）">' + playSvg + '</button>';
  out += '<span class="mp-time"><span class="mp-cur">0:00</span><span class="mp-sep">/</span><span class="mp-dur">0:00</span></span>';
  out += '</div>';
  out += '<div class="mp-group">';
  if (isAudio) {
    out += '<button type="button" class="mp-btn mp-pill-btn mp-pitch-btn" data-mp-act="pitch" aria-pressed="false" title="开启后倍速播放将同步改变音高（类似磁带变速）">不变调</button>';
  }
  out += '<div class="mp-speed-wrap">';
  out += '<button type="button" class="mp-btn mp-pill-btn mp-speed-btn" data-mp-act="speed-menu" aria-haspopup="menu" aria-expanded="false" title="播放倍速">1×</button>';
  out += '<div class="mp-speed-menu" role="menu" aria-label="播放倍速">' + speedItems + '</div>';
  out += '</div>';
  out += '<div class="mp-vol-wrap">';
  out += '<button type="button" class="mp-btn mp-icon-btn mp-mute-btn" data-mp-act="mute" aria-label="静音" title="静音">' + volSvg + '</button>';
  out += '<div class="mp-vol" role="slider" tabindex="0" aria-label="音量" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100"><div class="mp-vol-track"><div class="mp-vol-fill"></div><div class="mp-vol-thumb"></div></div></div>';
  out += '</div>';
  if (!isAudio) {
    out += '<button type="button" class="mp-btn mp-icon-btn mp-fs-btn" data-mp-act="fs" aria-label="全屏" title="全屏">' + fsSvg + '</button>';
  }
  out += '</div>';
  out += '</div>';
  out += '</div>';
  out += '</div>';
  return out;
}

function formatMediaTime(sec) {
  sec = Number(sec);
  if (!isFinite(sec) || sec < 0) sec = 0;
  var s = Math.floor(sec);
  var h = Math.floor(s / 3600);
  var m = Math.floor((s % 3600) / 60);
  var r = s % 60;
  var rStr = r < 10 ? "0" + r : String(r);
  if (h > 0) return h + ":" + (m < 10 ? "0" + m : String(m)) + ":" + rStr;
  return m + ":" + rStr;
}

function applyMediaPitch(media, preserve) {
  try { media.preservesPitch = preserve; } catch (e) {}
  try { media.mozPreservesPitch = preserve; } catch (e) {}
  try { media.webkitPreservesPitch = preserve; } catch (e) {}
}

var mpKeyHandler = null;
var mpDocClickHandler = null;

function stopActiveMediaPlayers() {
  document.querySelectorAll(".mp-player video, .mp-player audio").forEach(function(m) {
    try { m.pause(); } catch (e) {}
  });
  if (mpKeyHandler) { document.removeEventListener("keydown", mpKeyHandler); mpKeyHandler = null; }
  if (mpDocClickHandler) { document.removeEventListener("click", mpDocClickHandler); mpDocClickHandler = null; }
}

function initMediaPlayers(root) {
  if (!root) return;
  stopActiveMediaPlayers();
  var players = root.querySelectorAll(".mp-player");
  if (!players.length) return;
  var playSvg = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14z"/></svg>';
  var pauseSvg = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4.5" width="4.5" height="15" rx="1.2"/><rect x="13.5" y="4.5" width="4.5" height="15" rx="1.2"/></svg>';
  var volOnSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';
  var volMuteSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';
  var fsEnterSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>';
  var fsExitSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3"/></svg>';

  var primary = players[0];
  var primaryMedia = primary.querySelector("video, audio");

  players.forEach(function(player) {
    var isAudio = player.getAttribute("data-mp-kind") === "audio";
    var media = player.querySelector("video, audio");
    if (!media) return;
    var stage = player.querySelector(".mp-video-stage");
    var playBtn = player.querySelector(".mp-play-btn");
    var centerBtn = player.querySelector(".mp-center-btn");
    var curEl = player.querySelector(".mp-cur");
    var durEl = player.querySelector(".mp-dur");
    var prog = player.querySelector(".mp-progress");
    var bufBar = player.querySelector(".mp-buf");
    var fillBar = player.querySelector(".mp-fill");
    var thumb = player.querySelector(".mp-thumb");
    var tip = player.querySelector(".mp-hover-tip");
    var speedBtn = player.querySelector(".mp-speed-btn");
    var speedMenu = player.querySelector(".mp-speed-menu");
    var pitchBtn = player.querySelector(".mp-pitch-btn");
    var rateBadge = player.querySelector(".mp-rate-badge");
    var pitchBadge = player.querySelector(".mp-pitch-badge");
    var muteBtn = player.querySelector(".mp-mute-btn");
    var volBar = player.querySelector(".mp-vol");
    var volFill = player.querySelector(".mp-vol-fill");
    var volThumb = player.querySelector(".mp-vol-thumb");
    var fsBtn = player.querySelector(".mp-fs-btn");

    var preservePitch = true;
    var idleTimer = null;
    var dragging = false;
    var volDragging = false;
    var lastVol = 1;
    applyMediaPitch(media, true);

    function syncPlayState() {
      var playing = !media.paused && !media.ended;
      player.classList.toggle("is-playing", playing);
      if (playBtn) {
        playBtn.innerHTML = playing ? pauseSvg : playSvg;
        playBtn.setAttribute("aria-label", playing ? "暂停" : "播放");
      }
      if (centerBtn) {
        centerBtn.innerHTML = playing ? pauseSvg : playSvg;
        centerBtn.setAttribute("aria-label", playing ? "暂停" : "播放");
      }
      if (!playing) {
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
        player.classList.remove("is-idle");
      } else {
        bumpIdle();
      }
    }

    function bumpIdle() {
      if (isAudio) return;
      player.classList.remove("is-idle");
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      if (!media.paused && !media.ended && !dragging && !(speedMenu && speedMenu.classList.contains("is-open"))) {
        idleTimer = setTimeout(function() {
          if (!media.paused && !media.ended && !dragging && !(speedMenu && speedMenu.classList.contains("is-open"))) {
            player.classList.add("is-idle");
          }
        }, 2500);
      }
    }

    function syncProgress() {
      var dur = isFinite(media.duration) && media.duration > 0 ? media.duration : 0;
      var cur = isFinite(media.currentTime) ? media.currentTime : 0;
      var pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
      if (fillBar) fillBar.style.width = pct.toFixed(3) + "%";
      if (thumb) thumb.style.left = pct.toFixed(3) + "%";
      if (curEl) curEl.textContent = formatMediaTime(cur);
      if (durEl) durEl.textContent = formatMediaTime(dur);
      if (prog) {
        prog.setAttribute("aria-valuemax", String(Math.floor(dur)));
        prog.setAttribute("aria-valuenow", String(Math.floor(cur)));
        prog.setAttribute("aria-valuetext", formatMediaTime(cur) + " / " + formatMediaTime(dur));
      }
      if (bufBar && dur > 0 && media.buffered && media.buffered.length > 0) {
        var end = media.buffered.end(media.buffered.length - 1);
        bufBar.style.width = Math.max(0, Math.min(100, (end / dur) * 100)).toFixed(2) + "%";
      }
    }

    function syncVolume() {
      var v = media.muted ? 0 : media.volume;
      var pct = Math.max(0, Math.min(100, Math.round(v * 100)));
      if (volFill) volFill.style.width = pct + "%";
      if (volThumb) volThumb.style.left = pct + "%";
      if (muteBtn) {
        muteBtn.innerHTML = v <= 0.001 ? volMuteSvg : volOnSvg;
        muteBtn.setAttribute("aria-label", v <= 0.001 ? "取消静音" : "静音");
      }
      if (volBar) volBar.setAttribute("aria-valuenow", String(pct));
    }

    function togglePlay() {
      if (media.paused || media.ended) {
        var p = media.play();
        if (p && p.catch) p.catch(function() {});
      } else {
        media.pause();
      }
    }

    function ratioFromEvent(el, clientX) {
      var rect = el.getBoundingClientRect();
      if (!rect.width) return 0;
      return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    }

    function seekToRatio(ratio) {
      var dur = isFinite(media.duration) && media.duration > 0 ? media.duration : 0;
      if (!dur) return;
      media.currentTime = ratio * dur;
      syncProgress();
    }

    function updateTip(ratio) {
      if (!tip) return;
      var dur = isFinite(media.duration) && media.duration > 0 ? media.duration : 0;
      tip.textContent = formatMediaTime(ratio * dur);
      tip.style.left = (ratio * 100).toFixed(2) + "%";
      tip.classList.add("is-visible");
    }

    function closeSpeedMenu() {
      if (!speedMenu) return;
      speedMenu.classList.remove("is-open");
      if (speedBtn) speedBtn.setAttribute("aria-expanded", "false");
      bumpIdle();
    }

    if (playBtn) playBtn.addEventListener("click", function(e) { e.stopPropagation(); togglePlay(); });
    if (centerBtn) centerBtn.addEventListener("click", function(e) { e.stopPropagation(); togglePlay(); });
    if (stage) {
      stage.addEventListener("click", function(e) {
        if (e.target.closest(".mp-controls")) return;
        togglePlay();
      });
      stage.addEventListener("dblclick", function(e) {
        if (e.target.closest(".mp-controls")) return;
        if (fsBtn) fsBtn.click();
      });
    }

    if (prog) {
      prog.addEventListener("pointerdown", function(e) {
        dragging = true;
        prog.classList.add("is-dragging");
        try { prog.setPointerCapture(e.pointerId); } catch (err) {}
        var r = ratioFromEvent(prog, e.clientX);
        seekToRatio(r);
        updateTip(r);
        bumpIdle();
      });
      prog.addEventListener("pointermove", function(e) {
        var r = ratioFromEvent(prog, e.clientX);
        updateTip(r);
        if (dragging) seekToRatio(r);
        bumpIdle();
      });
      var endDrag = function() {
        if (!dragging) return;
        dragging = false;
        prog.classList.remove("is-dragging");
        bumpIdle();
      };
      prog.addEventListener("pointerup", endDrag);
      prog.addEventListener("pointercancel", endDrag);
      prog.addEventListener("pointerleave", function() {
        if (!dragging && tip) tip.classList.remove("is-visible");
      });
      prog.addEventListener("keydown", function(e) {
        var dur = isFinite(media.duration) && media.duration > 0 ? media.duration : 0;
        if (!dur) return;
        var step = e.shiftKey ? 15 : 5;
        if (e.key === "ArrowLeft") { e.preventDefault(); media.currentTime = Math.max(0, media.currentTime - step); syncProgress(); }
        else if (e.key === "ArrowRight") { e.preventDefault(); media.currentTime = Math.min(dur, media.currentTime + step); syncProgress(); }
        else if (e.key === "Home") { e.preventDefault(); media.currentTime = 0; syncProgress(); }
        else if (e.key === "End") { e.preventDefault(); media.currentTime = dur; syncProgress(); }
      });
    }

    if (volBar) {
      var applyVolEvent = function(clientX) {
        var r = ratioFromEvent(volBar, clientX);
        media.muted = r <= 0.001;
        media.volume = r;
        if (r > 0.01) lastVol = r;
        syncVolume();
      };
      volBar.addEventListener("pointerdown", function(e) {
        volDragging = true;
        try { volBar.setPointerCapture(e.pointerId); } catch (err) {}
        applyVolEvent(e.clientX);
      });
      volBar.addEventListener("pointermove", function(e) {
        if (volDragging) applyVolEvent(e.clientX);
      });
      var endVol = function() { volDragging = false; };
      volBar.addEventListener("pointerup", endVol);
      volBar.addEventListener("pointercancel", endVol);
      volBar.addEventListener("keydown", function(e) {
        if (e.key === "ArrowLeft" || e.key === "ArrowDown") { e.preventDefault(); media.muted = false; media.volume = Math.max(0, media.volume - 0.1); syncVolume(); }
        else if (e.key === "ArrowRight" || e.key === "ArrowUp") { e.preventDefault(); media.muted = false; media.volume = Math.min(1, media.volume + 0.1); syncVolume(); }
      });
    }

    if (muteBtn) {
      muteBtn.addEventListener("click", function() {
        if (media.muted || media.volume <= 0.001) {
          media.muted = false;
          media.volume = lastVol > 0.05 ? lastVol : 1;
        } else {
          lastVol = media.volume;
          media.muted = true;
        }
        syncVolume();
      });
    }

    if (speedBtn && speedMenu) {
      speedBtn.addEventListener("click", function(e) {
        e.stopPropagation();
        var willOpen = !speedMenu.classList.contains("is-open");
        speedMenu.classList.toggle("is-open", willOpen);
        speedBtn.setAttribute("aria-expanded", willOpen ? "true" : "false");
        bumpIdle();
      });
      speedMenu.querySelectorAll(".mp-speed-item").forEach(function(item) {
        item.addEventListener("click", function(e) {
          e.stopPropagation();
          var rate = Number(item.getAttribute("data-speed")) || 1;
          media.playbackRate = rate;
          applyMediaPitch(media, preservePitch);
          speedBtn.textContent = rate + "×";
          if (rateBadge) {
            rateBadge.textContent = rate + "×";
            rateBadge.classList.toggle("is-accent", rate !== 1);
          }
          speedMenu.querySelectorAll(".mp-speed-item").forEach(function(other) {
            var active = other === item;
            other.classList.toggle("is-selected", active);
            other.setAttribute("aria-checked", active ? "true" : "false");
          });
          closeSpeedMenu();
        });
      });
    }

    if (pitchBtn) {
      pitchBtn.addEventListener("click", function() {
        preservePitch = !preservePitch;
        applyMediaPitch(media, preservePitch);
        var allowPitch = !preservePitch;
        pitchBtn.classList.toggle("is-active", allowPitch);
        pitchBtn.setAttribute("aria-pressed", allowPitch ? "true" : "false");
        pitchBtn.textContent = allowPitch ? "可变调" : "不变调";
        if (pitchBadge) {
          pitchBadge.textContent = allowPitch ? "可变调" : "不变调";
          pitchBadge.classList.toggle("is-accent", allowPitch);
        }
      });
    }

    if (fsBtn) {
      fsBtn.addEventListener("click", function() {
        var fsEl = document.fullscreenElement || document.webkitFullscreenElement;
        if (fsEl) {
          if (document.exitFullscreen) document.exitFullscreen();
          else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
        } else {
          if (player.requestFullscreen) player.requestFullscreen().catch(function() {});
          else if (player.webkitRequestFullscreen) player.webkitRequestFullscreen();
        }
      });
      var onFsChange = function() {
        var active = (document.fullscreenElement || document.webkitFullscreenElement) === player;
        fsBtn.innerHTML = active ? fsExitSvg : fsEnterSvg;
        fsBtn.setAttribute("aria-label", active ? "退出全屏" : "全屏");
      };
      document.addEventListener("fullscreenchange", onFsChange);
      document.addEventListener("webkitfullscreenchange", onFsChange);
    }

    if (!isAudio) {
      player.addEventListener("pointermove", bumpIdle);
      player.addEventListener("pointerleave", function() {
        if (!media.paused && !media.ended && !dragging && !(speedMenu && speedMenu.classList.contains("is-open"))) {
          player.classList.add("is-idle");
        }
      });
    }

    media.addEventListener("play", syncPlayState);
    media.addEventListener("pause", syncPlayState);
    media.addEventListener("ended", syncPlayState);
    media.addEventListener("timeupdate", syncProgress);
    media.addEventListener("loadedmetadata", syncProgress);
    media.addEventListener("progress", syncProgress);
    media.addEventListener("volumechange", syncVolume);
    syncPlayState();
    syncProgress();
    syncVolume();
  });

  mpDocClickHandler = function(e) {
    if (e.target && e.target.closest && e.target.closest(".mp-speed-wrap")) return;
    document.querySelectorAll(".mp-speed-menu.is-open").forEach(function(m) {
      m.classList.remove("is-open");
      var btn = m.parentElement && m.parentElement.querySelector(".mp-speed-btn");
      if (btn) btn.setAttribute("aria-expanded", "false");
    });
  };
  document.addEventListener("click", mpDocClickHandler);

  mpKeyHandler = function(e) {
    if (!primary.isConnected || !primaryMedia) return;
    if (e.key === "Escape") {
      document.querySelectorAll(".mp-speed-menu.is-open").forEach(function(m) { m.classList.remove("is-open"); });
      return;
    }
    var tag = e.target && e.target.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (e.target && e.target.isContentEditable)) return;
    if (e.key === " " || e.code === "Space") {
      if (document.getElementById("detailView").classList.contains("hidden")) return;
      e.preventDefault();
      if (primaryMedia.paused || primaryMedia.ended) {
        var p = primaryMedia.play();
        if (p && p.catch) p.catch(function() {});
      } else {
        primaryMedia.pause();
      }
    }
  };
  document.addEventListener("keydown", mpKeyHandler);
}

function hideDetailView() {
  stopActiveMediaPlayers();
  setPublicPageChrome(false);
  document.getElementById("detailView").classList.add("hidden");
  document.getElementById("mainContent").classList.remove("hidden");
  // Restore toolbar
  document.querySelectorAll(".toolbar").forEach(function(el) { el.style.display = ""; });
  if (currentUser && !window.location.hash.startsWith("#file/") && !window.location.hash.startsWith("#share/")) {
    loadFiles(currentPrefix);
  }
}

  `);
  // Back button for detail view
  js += block(String.raw`
document.getElementById("detailBackBtn").addEventListener("click", function() {
  // 只改 hash，交给 handleHashChange 统一路由。这里若再调一次 hideDetailView，
  // 会连跑两次 loadFiles，列表就播两遍入场动画（看起来"跳两下"）。
  if (!currentUser) {
    window.location.hash = "";
    showLogin();
  } else if (window.location.hash) {
    window.location.hash = "";
  } else {
    hideDetailView();
  }
});

  `);
  // ===== Event Listeners =====
  js += block(String.raw`
function setupLoginListeners() {
  document.getElementById("loginBtn").addEventListener("click", handleLogin);
  document.getElementById("loginPassword").addEventListener("keydown", function(e) {
    if (e.key === "Enter") handleLogin();
  });
  document.getElementById("loginUsername").addEventListener("keydown", function(e) {
    if (e.key === "Enter") document.getElementById("loginPassword").focus();
  });
  document.getElementById("passkeyLoginBtn").addEventListener("click", passkeyLogin);
  document.getElementById("loginUsername").addEventListener("input", onUsernameInput);
}

function setupEventListeners() {
  `);
  // Logout
  js += '  document.getElementById("logoutBtn").addEventListener("click", handleLogout);\n';
  // 文件请求页右上角的「登录」入口：清掉 #request/ hash 后进登录页（登录成功后落回文件列表）
  js += block(String.raw`
  document.getElementById("headerLoginBtn").addEventListener("click", function() {
    window.location.hash = "";
    showLogin();
  });
  `);

  // Admin
  js += block(String.raw`
  document.getElementById("adminBtn").addEventListener("click", showAdminModal);
  document.getElementById("hashGenBtn").addEventListener("click", onGenerateAdminHash);
  document.getElementById("hashRevertBtn").addEventListener("click", revertAdminHash);
  document.getElementById("appearanceSaveBtn").addEventListener("click", saveAppearanceSettings);
  document.getElementById("appearanceResetBtn").addEventListener("click", resetAppearanceSettings);
  document.getElementById("displayModeSeg").addEventListener("change", function(e) {
    var t = e.target;
    if (!t || t.name !== "displayMode") return;
    applyAppearance({ displayMode: t.value });
    queueGlassPrefsSave();
  });
  document.getElementById("notificationStyleSeg").addEventListener("change", function(e) {
    var t = e.target;
    if (!t || t.name !== "notificationStyle") return;
    applyAppearance({ notificationStyle: t.value });
    queueGlassPrefsSave();
    showToast(t.value === "island" ? "已切换为岛型模式" : "已切换为默认模式", "success");
  });
  document.getElementById("notifyPreviewBtn").addEventListener("click", function() {
    showToast("已上传", "success");
  });
  document.getElementById("glassThickness").addEventListener("input", function() {
    applyAppearance({ glassThickness: Number(this.value) });
  });
  document.getElementById("glassThickness").addEventListener("change", function() {
    applyAppearance({ glassThickness: Number(this.value) });
    queueGlassPrefsSave();
  });
  document.getElementById("siteIconPickBtn").addEventListener("click", function() {
    document.getElementById("siteIconFile").click();
  });
  document.getElementById("siteIconFile").addEventListener("change", function() {
    var f = this.files && this.files[0];
    if (!f) return;
    var img = document.getElementById("siteIconPreview");
    if (img) img.src = URL.createObjectURL(f);
    document.getElementById("siteIconSaveBtn").style.display = "";
  });
  document.getElementById("siteIconSaveBtn").addEventListener("click", uploadSiteIcon);
  document.getElementById("siteIconResetBtn").addEventListener("click", resetSiteIcon);
  document.getElementById("webdavSaveBtn").addEventListener("click", saveWebdavSettings);
  document.getElementById("webdavMainSrc").addEventListener("change", webdavRowBadges);
  document.getElementById("webdavPathList").addEventListener("input", function(e) {
    var inp = e.target && e.target.closest ? e.target.closest(".wd-path-input") : null;
    if (!inp) return;
    var row = inp.closest(".wd-path-row");
    var full = row ? row.querySelector(".wd-path-full") : null;
    if (full) full.textContent = window.location.origin + (inp.value || "");
  });
  document.getElementById("webdavPathList").addEventListener("click", function(e) {
    var btn = e.target && e.target.closest ? e.target.closest(".wd-copy-btn") : null;
    if (!btn) return;
    var row = btn.closest(".wd-path-row");
    var inp = row ? row.querySelector(".wd-path-input") : null;
    var url = window.location.origin + ((inp && inp.value) || "");
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(function() { showToast("链接已复制：" + url, "success"); }).catch(function() { showToast(url, "info"); });
    } else { showToast(url, "info"); }
  });
  document.getElementById("accentSwatches").addEventListener("click", function(e) {
    var dot = e.target.closest(".accent-dot");
    if (!dot) return;
    var hexEl = document.getElementById("accentHex");
    if (hexEl) hexEl.value = dot.getAttribute("data-color");
    applyAppearance({ accent: dot.getAttribute("data-color") });
  });
  document.getElementById("accentHex").addEventListener("input", function() {
    var v = (this.value || "").trim().toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(v)) return;
    applyAppearance({ accent: v });
  });
  document.getElementById("hashGenCopyBtn").addEventListener("click", copyGeneratedHash);
  document.getElementById("adminCloseBtn").addEventListener("click", hideAdminModal);
  document.addEventListener("keydown", function(e) {
    if (e.key !== "Escape") return;
    var overlay = document.getElementById("adminModal");
    if (overlay && overlay.style.display !== "none") hideAdminModal();
    var sharesOverlay = document.getElementById("mySharesModal");
    if (sharesOverlay && sharesOverlay.style.display !== "none") hideMySharesModal();
  });
  document.getElementById("addUserBtn").addEventListener("click", handleAddUser);
  `);

  // 设备互传入口
  js += '  document.getElementById("transferBtn").addEventListener("click", function() { window.location.hash = "#transfer"; });\n';
  // File request modal
  js += '  document.getElementById("requestBtn").addEventListener("click", showRequestModal);\n';
  js += '  document.getElementById("reqCloseBtn").addEventListener("click", hideRequestModal);\n';
  js += '  document.getElementById("reqCreateBtn").addEventListener("click", createRequestLink);\n';

  // 我的分享（所有登录用户都可用）
  js += '  document.getElementById("mySharesBtn").addEventListener("click", showMySharesModal);\n';
  js += '  document.getElementById("mySharesCloseBtn").addEventListener("click", hideMySharesModal);\n';
  js += block(String.raw`
  document.getElementById("mySharesList").addEventListener("click", function(e) {
    var t = e.target && e.target.closest ? e.target.closest("button") : null;
    if (!t) return;
    if (t.hasAttribute("data-sharecopy")) { copyShareUrl(t.getAttribute("data-sharecopy")); return; }
    if (t.hasAttribute("data-sharedelete")) { deleteMyShare(t.getAttribute("data-sharedelete")); return; }
  });
  `);

  // 搜索
  js += block(String.raw`
  document.getElementById("searchInput").addEventListener("input", onSearchInput);
  document.getElementById("searchInput").addEventListener("keydown", function(e) {
    if (e.key === "Escape") { clearSearch(); this.blur(); }
  });
  document.getElementById("searchClearBtn").addEventListener("click", clearSearch);
  `);

  // 通行密钥已并入设置面板
  js += '  document.getElementById("passkeyRegisterBtn").addEventListener("click", registerPasskey);\n';

  // File operations
  js += block(String.raw`
  var fileInput = document.getElementById("fileInput");
  fileInput.addEventListener("change", function(e) {
    if (e.target.files.length > 0) {
      uploadFiles(e.target.files);
      e.target.value = "";
    }
  });
  var folderInput = document.getElementById("folderInput");
  document.getElementById("folderUploadBtn").addEventListener("click", chooseFolderUpload);
  folderInput.addEventListener("change", function(e) {
    var fs = e.target.files;
    openFolderUploadPicker(fs || []);
    e.target.value = "";
  });
  document.getElementById("zipDownloadBtn").addEventListener("click", zipSelectedFilesDownload);
  document.getElementById("selectAllFilesBtn").addEventListener("click", toggleSelectAllFiles);
  document.getElementById("folderSelectAllBtn").addEventListener("click", toggleFolderUploadSelectAll);
  document.getElementById("folderUploadCancelBtn").addEventListener("click", hideFolderUploadModal);
  document.getElementById("folderUploadConfirmBtn").addEventListener("click", confirmFolderUpload);
  document.getElementById("folderUploadList").addEventListener("change", function(e) {
    var cb = e.target && e.target.closest ? e.target.closest(".fu-cb") : null;
    if (cb) onFolderUploadCheckChange(cb);
  });

  `);

  js += block(String.raw`
  document.getElementById("refreshBtn").addEventListener("click", function() {
    loadFiles(currentPrefix);
    // fresh：绕过服务端 5 分钟缓存；restart：数字从 0 再滚一遍
    loadStorage({ fresh: true, restart: true });
  });
  `);

  js += '  document.getElementById("newFolderBtn").addEventListener("click", function() {\n';
  js += '    showNewFolderModal();\n';
  js += '  });\n';

  // Delete modal
  js += '  document.getElementById("deleteCancelBtn").addEventListener("click", hideDeleteModal);\n';
  js += '  document.getElementById("deleteConfirmBtn").addEventListener("click", confirmDelete);\n';

  // New folder modal
  js += block(String.raw`
  document.getElementById("newFolderCancelBtn").addEventListener("click", hideNewFolderModal);
  document.getElementById("newFolderConfirmBtn").addEventListener("click", createFolder);
  document.getElementById("newFolderInput").addEventListener("keydown", function(e) {
    if (e.key === "Enter") createFolder();
  });
  `);

  // Rename / Move modal
  js += block(String.raw`
  document.getElementById("renameCancelBtn").addEventListener("click", hideRenameModal);
  document.getElementById("renameConfirmBtn").addEventListener("click", confirmRename);
  document.getElementById("moveCancelBtn").addEventListener("click", hideMoveDialog);
  document.getElementById("moveConfirmBtn").addEventListener("click", confirmMove);
  document.getElementById("deliverCancelBtn").addEventListener("click", hideDeliverDialog);
  document.getElementById("deliverConfirmBtn").addEventListener("click", confirmDeliverFile);
  document.addEventListener("keydown", function(e) {
    if (e.key !== "Escape") return;
    var ov = document.getElementById("deliverModal");
    if (ov && ov.style.display !== "none") hideDeliverDialog();
  });
  document.getElementById("movePath").addEventListener("click", function(e) {
    var a = e.target.closest("a[data-jump]");
    if (!a) return;
    e.preventDefault();
    movePickerPath = a.getAttribute("data-jump");
    loadMoveFolders();
  });
  document.getElementById("moveFolderList").addEventListener("click", function(e) {
    var b = e.target.closest(".move-folder");
    if (!b || b.disabled) return;
    movePickerPath = b.getAttribute("data-path");
    loadMoveFolders();
  });
  document.getElementById("renameInput").addEventListener("keydown", function(e) {
    if (e.key === "Enter") confirmRename();
  });
  `);

  js += '}\n';

  // ===== Admin functions =====
  js += block(String.raw`
function showAdminModal() {
  var overlay = document.getElementById("adminModal");
  overlay.classList.remove("closing");
  overlay.style.display = "flex";
  var last = "users";
  try { last = localStorage.getItem("settingsPane") || "users"; } catch (e) {}
  switchSettingsPane(last);
  loadSettings();
}
  `);

  js += block(String.raw`
// 统一的弹层开/关：关的时候先播 160ms 退场（fadeOut + popOut），播完再真正 display:none。
// 所有 *Modal 都走这两个函数，避免某个"取消"按钮把窗口瞬间抹掉、和别的弹层观感不一致。
function openModalOverlay(el) {
  if (!el) return;
  clearTimeout(el._closeTimer);
  el.classList.remove("closing");
  el.style.display = "flex";
}

function closeModalOverlay(el, after) {
  if (!el) return;
  clearTimeout(el._closeTimer);
  if (reducedMotion()) {          // 减弱动态效果下不延时，直接关
    el.style.display = "none";
    if (after) after();
    return;
  }
  el.classList.add("closing");
  el._closeTimer = setTimeout(function() {
    el.classList.remove("closing");
    el.style.display = "none";
    if (after) after();
  }, 170);
}

function hideAdminModal() {
  closeModalOverlay(document.getElementById("adminModal"));
}

  `);
  // ===== 设置面板：分栏切换 =====
  js += block(String.raw`
function switchSettingsPane(name) {
  var panes = { users: "paneUsers", files: "paneFiles", storage: "paneStorage", webdav: "paneWebdav", appearance: "paneAppearance", security: "paneSecurity", passkeys: "panePasskeys" };
  // 不同分栏内容高度不同：先量旧高度、换完再补给目标高度，让面板平滑长/缩而不是跳
  var panel = document.querySelector(".settings-panel");
  var fromH = 0;
  if (panel && panel.offsetParent !== null) {
    fromH = panel.getBoundingClientRect().height;
    if (fromH > 0) panel.style.height = fromH + "px";
  }
  Object.keys(panes).forEach(function(k) {
    var el = document.getElementById(panes[k]);
    if (el) el.classList.toggle("hidden", k !== name);
  });
  var btns = document.querySelectorAll(".settings-nav-btn");
  for (var i = 0; i < btns.length; i++) {
    btns[i].classList.toggle("active", btns[i].getAttribute("data-pane") === name);
  }
  // 分栏切换的入场动画：先摘掉再触发一次，卡片按顺序错峰
  var pane = document.getElementById(panes[name]);
  if (pane) {
    pane.classList.remove("pane-in");
    void pane.offsetWidth;
    pane.classList.add("pane-in");
    var cards = pane.querySelectorAll(".card");
    for (var j = 0; j < cards.length; j++) cards[j].style.setProperty("--i", String(j));
  }
  try { localStorage.setItem("settingsPane", name); } catch (e) {}
  if (fromH > 0) {
    panel.style.height = "auto";
    var toH = panel.getBoundingClientRect().height;
    panel.style.height = fromH + "px";
    void panel.offsetHeight;
    panel.style.height = toH + "px";
    setTimeout(function() {
      panel.style.height = "";
    }, 320);
  }
  if (name === "users") loadUserList();
  if (name === "files") loadAdminFileList();
  if (name === "security") renderHashGenerator();
  if (name === "passkeys") loadPasskeyList();
  if (name === "appearance") renderAppearancePane();
  if (name === "webdav") renderWebdavPane();
}

  `);
  // ===== 设置面板：拉取 /api/admin/settings =====
  js += block(String.raw`
var settingsCache = null;
function loadSettings() {
  fetch("/api/admin/settings", { credentials: "same-origin", cache: "no-store" })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      settingsCache = data;
      renderStoragePane(data.storage || {});
      renderSecurityStatus(data.security || {});
      renderHashGenerator();
      renderWebdavPane();
      renderAppearancePane();
    })
    .catch(function() {});
}
function renderStoragePane(st) {
  storageSettings = st || { sources: [], viewSrc: "r2" };
  renderStorageSourceList();
  if (!editingSourceId) resetS3Form();
}

var storageSettings = null;
var editingSourceId = "";   // "" = 正在「添加」；否则是正在编辑的源 id

// 存储源 provider logo（simpleicons 的 Cloudflare / Backblaze / MinIO 路径；AWS、通用 S3 用字标本）
var SRC_LOGO_PATHS = {
  cloudflare: "M16.5088 16.8447c.1475-.5068.0908-.9707-.1553-1.3154-.2246-.3164-.6045-.499-1.0615-.5205l-8.6592-.1123a.1559.1559 0 0 1-.1333-.0713c-.0283-.042-.0351-.0986-.021-.1553.0278-.084.1123-.1484.2036-.1562l8.7359-.1123c1.0351-.0489 2.1601-.8868 2.5537-1.9136l.499-1.3013c.0215-.0561.0293-.1128.0147-.168-.5625-2.5463-2.835-4.4453-5.5499-4.4453-2.5039 0-4.6284 1.6177-5.3876 3.8614-.4927-.3658-1.1187-.5625-1.794-.499-1.2026.119-2.1665 1.083-2.2861 2.2856-.0283.31-.0069.6128.0635.894C1.5683 13.171 0 14.7754 0 16.752c0 .1748.0142.3515.0352.5273.0141.083.0844.1475.1689.1475h15.9814c.0909 0 .1758-.0645.2032-.1553l.12-.4268zm2.7568-5.5634c-.0771 0-.1611 0-.2383.0112-.0566 0-.1054.0415-.127.0976l-.3378 1.1744c-.1475.5068-.0918.9707.1543 1.3164.2256.3164.6055.498 1.0625.5195l1.8437.1133c.0557 0 .1055.0263.1329.0703.0283.043.0351.1074.0214.1562-.0283.084-.1132.1485-.204.1553l-1.921.1123c-1.041.0488-2.1582.8867-2.5527 1.914l-.1406.3585c-.0283.0713.0215.1416.0986.1416h6.5977c.0771 0 .1474-.0489.169-.126.1122-.4082.1757-.837.1757-1.2803 0-2.6025-2.125-4.727-4.7344-4.727",
  backblaze: "M9.3108.0003c.6527 1.3502 1.5666 4.0812-1.3887 7.1738-1.8096 1.8796-3.078 3.8487-2.3496 6.0644.3642 1.1037 1.1864 2.5079 2.8867 2.7852.6107.1008 1.3425-.0006 1.7403-.1406 2.4538-.8544 2.098-3.4138 1.5546-5.0469-.07-.2129-.1915-.7333-.2363-.9238-.3726-1.6023.776-2.6562 1.129-3.8047.028-.0925.0534-.1819.0702-.2715.042-.21.067-.423.0781-.6387 0-1.8264-.9882-2.6303-1.7754-3.5996C10.1794.5643 9.3107.0003 9.3107.0003Zm6.2754 6.0175s-.709.3366-1.2188.8829c-.4454.4818-.8635.8789-1.2949 1.8593-.028.14-.0518.2863-.0742.4375-.2325 1.6416 1.1473 3.1446.7187 5.1895-.112.535-.3554.7123-.7812 1.6367-.5098 1.1065-.383 2.588.3594 3.5293.6723.8488 1.879 1.2321 3.0527.9492 2.1065-.5042 3.0646-2.2822 2.8965-4.2851-.1317-1.58-.8154-2.7536-2.754-4.961-.9607-1.0925-1.6072-2.409-1.5624-3.4062.1373-1.2074.6582-1.832.6582-1.832zM4.8928 15.1936c-.0222.0145-.0439.0614-.0586.1602a.0469.0469 0 0 1-.0059.0195v.01c-.1148.5406-.1649 1.823.1153 2.9687.353 1.4427 1.4175 3.902 4.412 5.129 2.5184 1.0336 5.718.5411 7.8497-1.627.5294-.5435.408-.4897-.4883-.2012v-.002c-1.1121.3558-3.5182.5463-4.7676-1-1.5239-1.8852-.4302-3.3633-1.3574-3.1504-3.6164.8348-5.2667-1.4657-5.5469-2.1016-.0023-.002-.0857-.2487-.1523-.205z",
  minio: "M13.2072.006c-.6216-.0478-1.2.1943-1.6211.582a2.15 2.15 0 0 0-.0938 3.0352l3.4082 3.5507a3.042 3.042 0 0 1-.664 4.6875l-.463.2383V7.2853a15.4198 15.4198 0 0 0-8.0174 10.4862v.0176l6.5487-3.3281v7.621L13.7794 24V13.6817l.8965-.4629a4.4432 4.4432 0 0 0 1.2207-7.0292l-3.371-3.5254a.7489.7489 0 0 1 .037-1.0547.7522.7522 0 0 1 1.0567.0371l.4668.4863-.006.0059 4.0704 4.2441a.0566.0566 0 0 0 .082 0 .06.06 0 0 0 0-.0703l-3.1406-5.1425-.1484.1425.1484-.1445C14.4945.3926 13.8287.0538 13.2072.006Zm-.9024 9.8652v2.9941l-4.1523 2.1484a13.9787 13.9787 0 0 1 2.7676-3.9277 14.1784 14.1784 0 0 1 1.3847-1.2148z"
};
// 按 S3 endpoint 域名判定提供商；内置 R2 固定 Cloudflare
function storageProviderInfo(s) {
  if (!s) return { key: "s3", name: "S3" };
  if (s.type === "r2" || s.builtin || s.id === "r2") return { key: "cloudflare", name: "Cloudflare R2" };
  var host = "";
  try { host = new URL(String(s.endpoint || "")).hostname.toLowerCase(); } catch (e) { host = String(s.endpoint || "").toLowerCase(); }
  if (host.indexOf("cloudflarestorage.com") >= 0) return { key: "cloudflare", name: "Cloudflare R2" };
  if (host.indexOf("amazonaws.com") >= 0 || host.indexOf("aws.amazon.com") >= 0) return { key: "aws", name: "Amazon S3" };
  if (host.indexOf("backblazeb2.com") >= 0) return { key: "backblaze", name: "Backblaze B2" };
  if (host.indexOf("minio") >= 0) return { key: "minio", name: "MinIO" };
  return { key: "s3", name: "S3 兼容存储" };
}
function storageProviderLogoSvg(p) {
  if (p.key === "aws") return '<svg viewBox="0 0 48 28" aria-hidden="true"><text x="4" y="16" font-family="Arial,Helvetica,sans-serif" font-size="18" font-weight="700" fill="currentColor">aws</text><path d="M6 22c10 3.4 22 3.2 32-1.2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M35 18.6l6 1.8-4.7 4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  if (p.key === "s3") return '<svg viewBox="0 0 40 28" aria-hidden="true"><text x="3" y="21" font-family="Arial,Helvetica,sans-serif" font-size="20" font-weight="800" fill="currentColor">S3</text></svg>';
  return '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="' + (SRC_LOGO_PATHS[p.key] || "") + '"/></svg>';
}
// 详情页存储源标识：key 只来自服务端的提供商类别（cloudflare / aws / backblaze / minio / s3），
// 没有 key（如源已被删除的旧文件）时只显示文字标签，不渲染空 logo。
function detailStorageLogo(key) {
  if (key !== "aws" && key !== "s3" && !(SRC_LOGO_PATHS && SRC_LOGO_PATHS[key])) return "";
  return '<span class="detail-storage-logo" aria-hidden="true">' + storageProviderLogoSvg({ key: key }) + '</span>';
}
function renderStorageSourceList() {
  var box = document.getElementById("storageSourceList");
  if (!box) return;
  var st = storageSettings || {};
  var srcs = st.sources || [];
  if (!srcs.length) {
    box.innerHTML = '<div class="src-empty">正在读取…</div>';
    return;
  }
  var html = "";
  for (var i = 0; i < srcs.length; i++) {
    var s = srcs[i];
    var usable = s.usable !== false;
    var prov = storageProviderInfo(s);
    var bits = [];
    bits.push((s.files || 0) + " 个文件");
    bits.push(formatSize(s.bytes || 0));
    if (s.type === "s3") {
      if (s.bucket) bits.push(s.bucket);
    }
    html += '<div class="src-item">' +
      '<div class="src-main">' +
        '<div class="src-name">' + escapeHtml(s.name || s.id) +
          '<span class="src-badge">' + (s.type === "r2" ? "内置 R2" : "S3") + '</span>' +
          (usable ? "" : '<span class="src-badge bad">不可用</span>') +
          (st.viewSrc === s.id ? '<span class="src-badge on">当前显示</span>' : '') +
        '</div>' +
        '<div class="src-meta">' + escapeHtml(bits.join(" · ")) + '</div>' +
      '</div>' +
      '<div class="src-actions">' +
        (s.builtin
          ? ''
          : '<button class="btn btn-outline btn-sm src-edit" data-src="' + escapeAttr(s.id) + '">编辑</button>' +
            '<button class="btn btn-outline btn-sm src-del" data-src="' + escapeAttr(s.id) + '">删除</button>') +
      '</div>' +
      '<span class="src-logo logo-' + prov.key + '" title="' + escapeAttr(prov.name) + '" aria-hidden="true">' +
        storageProviderLogoSvg(prov) +
      '</span>' +
    '</div>';
  }
  box.innerHTML = html;
}

function storageSourceById(id) {
  var srcs = (storageSettings && storageSettings.sources) || [];
  for (var i = 0; i < srcs.length; i++) if (srcs[i].id === id) return srcs[i];
  return null;
}

function settingsMsg(text, cls) {
  if (!text) return;
  showToast(String(text), cls === "bad" ? "error" : (cls === "ok" ? "success" : "info"));
}

function resetS3Form() {
  editingSourceId = "";
  var ids = ["s3Name", "s3Endpoint", "s3Region", "s3Bucket", "s3AccessKey", "s3SecretKey"];
  for (var i = 0; i < ids.length; i++) {
    var el = document.getElementById(ids[i]);
    if (el) el.value = "";
  }
  var ak = document.getElementById("s3AccessKey");
  if (ak) ak.placeholder = "";
  var ps = document.getElementById("s3PathStyle");
  if (ps) ps.checked = true;
  var title = document.getElementById("s3FormTitle");
  if (title) title.textContent = "添加 S3 存储源";
  var save = document.getElementById("storageSaveBtn");
  if (save) save.textContent = "保存存储源";
  var cancel = document.getElementById("storageCancelBtn");
  if (cancel) cancel.classList.add("hidden");
}

function editStorageSource(id) {
  var s = storageSourceById(id);
  if (!s || s.type !== "s3") return;
  editingSourceId = id;
  var set = function(elId, v) {
    var el = document.getElementById(elId);
    if (el) el.value = v == null ? "" : String(v);
  };
  set("s3Name", s.name || "");
  set("s3Endpoint", s.endpoint || "");
  set("s3Region", s.region || "");
  set("s3Bucket", s.bucket || "");
  set("s3AccessKey", "");
  set("s3SecretKey", "");
  var ak = document.getElementById("s3AccessKey");
  if (ak) ak.placeholder = s.accessKeyId ? ("已保存：" + s.accessKeyId + "（留空沿用）") : "";
  var ps = document.getElementById("s3PathStyle");
  if (ps) ps.checked = s.pathStyle !== false;
  var title = document.getElementById("s3FormTitle");
  if (title) title.textContent = "编辑存储源：" + (s.name || s.id);
  var save = document.getElementById("storageSaveBtn");
  if (save) save.textContent = "保存修改";
  var cancel = document.getElementById("storageCancelBtn");
  if (cancel) cancel.classList.remove("hidden");
  settingsMsg("正在编辑「" + (s.name || s.id) + "」，Secret 留空表示沿用已保存的密钥", "");
}

function postStorageSetting(payload) {
  return fetch("/api/admin/settings/storage", {
    method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  }).then(function(r) { return r.json().then(function(d) { return { status: r.status, data: d }; }); });
}

function saveStorageSettings() {
  var payload = {
    action: "save-source",
    name: document.getElementById("s3Name").value.trim(),
    endpoint: document.getElementById("s3Endpoint").value.trim(),
    region: document.getElementById("s3Region").value.trim(),
    bucket: document.getElementById("s3Bucket").value.trim(),
    accessKeyId: document.getElementById("s3AccessKey").value.trim(),
    secretAccessKey: document.getElementById("s3SecretKey").value,
    pathStyle: document.getElementById("s3PathStyle").checked
  };
  if (editingSourceId) payload.id = editingSourceId;
  settingsMsg("保存中…");
  postStorageSetting(payload)
    .then(function(res) {
      if (res.status !== 200) throw new Error(res.data.error || "保存失败");
      var nm = (res.data.source && res.data.source.name) || "存储源";
      settingsMsg("已保存存储源：" + nm + "。要上传到这里，请在主页右上角切换到它。", "ok");
      resetS3Form();
      loadSettings();
      loadStorage({ fresh: true, restart: true });
    })
    .catch(function(e) { settingsMsg(e.message || "保存失败", "bad"); });
}

function deleteStorageSource(id) {
  var s = storageSourceById(id);
  if (!s) return;
  var okToGo = window.confirm("删除存储源「" + (s.name || id) + "」？\n\n" +
    "已存在这个源上的文件不会被删除（桶里的字节和 D1 记录都保留），只是界面不再列出它们。\n" +
    "如果之后想再访问，请用同样的 Endpoint / 桶名重新添加（id 会变，无法自动认回旧记录）。");
  if (!okToGo) return;
  settingsMsg("删除中…");
  postStorageSetting({ action: "delete-source", id: id })
    .then(function(res) {
      if (res.status !== 200) throw new Error(res.data.error || "删除失败");
      settingsMsg("已删除存储源。它在列表里不再可见" +
        (res.data.orphanFiles ? "；该源上还有 " + res.data.orphanFiles + " 条文件记录（已保留，未删除）" : ""), "ok");
      if (editingSourceId === id) resetS3Form();
      loadSettings();
      loadStorage({ fresh: true, restart: true });
    })
    .catch(function(e) { settingsMsg(e.message || "删除失败", "bad"); });
}

function testStorageConnection() {
  var payload = {
    endpoint: document.getElementById("s3Endpoint").value.trim(),
    region: document.getElementById("s3Region").value.trim(),
    bucket: document.getElementById("s3Bucket").value.trim(),
    accessKeyId: document.getElementById("s3AccessKey").value.trim(),
    secretAccessKey: document.getElementById("s3SecretKey").value,
    pathStyle: document.getElementById("s3PathStyle").checked
  };
  if (editingSourceId) payload.id = editingSourceId;   // 让服务端回退到已保存的密钥
  settingsMsg("测试中…");
  fetch("/api/admin/settings/storage/test", {
    method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data && data.ok) settingsMsg(data.message + "（" + data.latencyMs + "ms）", "ok");
      else settingsMsg("连接失败：" + ((data && data.error) || "未知错误"), "bad");
    })
    .catch(function(e) { settingsMsg("连接失败：" + (e.message || "网络错误"), "bad"); });
}

// 存储面板里的事件：全部走委托，避免把源名拼进 onclick 属性
(function bindStoragePane() {
  var list = document.getElementById("storageSourceList");
  if (!list) return;
  list.addEventListener("click", function(ev) {
    var t = ev.target;
    if (!t || !t.getAttribute) return;
    var edit = t.getAttribute("data-src");
    if (!edit) return;
    if (t.classList.contains("src-edit")) { editStorageSource(edit); return; }
    if (t.classList.contains("src-del")) { deleteStorageSource(edit); return; }
  });
  var saveBtn = document.getElementById("storageSaveBtn");
  if (saveBtn) saveBtn.addEventListener("click", saveStorageSettings);
  var testBtn = document.getElementById("storageTestBtn");
  if (testBtn) testBtn.addEventListener("click", testStorageConnection);
  var cancelBtn = document.getElementById("storageCancelBtn");
  if (cancelBtn) cancelBtn.addEventListener("click", function() {
    resetS3Form();
    settingsMsg("已取消编辑", "");
  });
})();
function renderSecurityStatus(sec) {
  var el = document.getElementById("securityStatus");
  if (!el) return;
  var signing = sec.tokenSecretSet ? "TOKEN_SECRET" : "ADMIN_PASSWORD 派生";
  el.innerHTML =
    "会话签名材料：<b>" + signing + "</b><br>" +
    "管理员密码哈希：<b>" + (!sec.adminPasswordHashed
      ? "未设置（走明文比对）"
      : (sec.adminHashSource === "env" ? "已设置（环境变量 ADMIN_PASSWORD_HASH）" : "已设置（面板内，存在 D1）")) + "</b><br>" +
    "Turnstile 人机验证：<b>" + (sec.turnstileOn ? "已启用" : "未配置（登录时跳过）") + "</b>";
}

// ===== 外观：主题色 + 标题 =====
// 服务端已经把值烘进 HTML（登录页要能显示），这里只负责改完即时预览与保存
var APPEARANCE_DEFAULT = { accent: "#f5923e", title: "Fireank Drive", subtitle: "powered by Fireank", displayMode: "default", glassThickness: 50, notificationStyle: "default" };

function lightenHex(hex, pct) {
  var n = parseInt(hex.slice(1), 16);
  function mix(c) { return Math.round(c + (255 - c) * pct); }
  return "#" + [mix((n >> 16) & 255), mix((n >> 8) & 255), mix(n & 255)]
    .map(function(x) { return x.toString(16).padStart(2, "0"); }).join("");
}

function darkenHex(hex, pct) {
  var n = parseInt(hex.slice(1), 16);
  function mix(c) { return Math.round(c * (1 - pct)); }
  return "#" + [mix((n >> 16) & 255), mix((n >> 8) & 255), mix(n & 255)]
    .map(function(x) { return x.toString(16).padStart(2, "0"); }).join("");
}

// 选中圈跟着当前颜色走（否则换了蓝色，圈还留在橙色上）
function markAccentDots(accent) {
  var want = String(accent || "").toLowerCase();
  var dots = document.querySelectorAll("#accentSwatches .accent-dot");
  for (var i = 0; i < dots.length; i++) {
    dots[i].classList.toggle("on", (dots[i].getAttribute("data-color") || "").toLowerCase() === want);
  }
}

function glassThicknessLabel(t) {
  var n = typeof t === "number" && isFinite(t) ? Math.round(t) : APPEARANCE_DEFAULT.glassThickness;
  var word = n < 25 ? "很通透" : n < 45 ? "偏薄" : n < 60 ? "适中" : n < 80 ? "偏厚" : "很厚实";
  return n + "% · " + word;
}

function syncGlassThicknessUI(t) {
  var range = document.getElementById("glassThickness");
  if (!range) return;
  var n = Math.round(Number(t));
  if (!isFinite(n)) n = APPEARANCE_DEFAULT.glassThickness;
  n = Math.max(0, Math.min(100, n));
  range.value = String(n);
  range.style.setProperty("--pct", n + "%");
  var val = document.getElementById("glassThicknessVal");
  if (val) val.textContent = glassThicknessLabel(n);
}

function syncGlassThicknessRow(mode) {
  var row = document.getElementById("glassThicknessRow");
  if (row) row.hidden = mode !== "glass";
}

function applyAppearance(a) {
  var root = document.documentElement;
  if (typeof a.notificationStyle === "string") {
    // 通知样式挂在 <html data-notification-style>；切换时清掉按旧样式显示中的通知，避免两种布局混在一起
    var ns = a.notificationStyle === "island" ? "island" : "default";
    if ((root.getAttribute("data-notification-style") || "default") !== ns) clearToastForStyleSwitch();
    root.setAttribute("data-notification-style", ns);
  }
  if (typeof a.displayMode === "string") {
    // 显示模式挂在 <html data-display-mode>，整套玻璃 CSS 由它开关
    var dm = a.displayMode === "glass" ? "glass" : "default";
    root.setAttribute("data-display-mode", dm);
    syncGlassThicknessRow(dm);
  }
  if (typeof a.glassThickness === "number" && isFinite(a.glassThickness)) {
    // 玻璃厚度：0–100 写进 --glass-t（CSS 里换算成各层 alpha 的倍率 --glass-d）
    var gt = Math.max(0, Math.min(100, Math.round(a.glassThickness)));
    root.style.setProperty("--glass-t", String(gt));
    syncGlassThicknessUI(gt);
  }
  if (a.accent) {
    var rgb = [1, 3, 5].map(function(i) { return parseInt(a.accent.slice(i, i + 2), 16); }).join(",");
    root.style.setProperty("--accent", a.accent);
    root.style.setProperty("--accent-2", lightenHex(a.accent, 0.18));
    root.style.setProperty("--accent-dark", darkenHex(a.accent, 0.14));
    root.style.setProperty("--accent-rgb", rgb);
    markAccentDots(a.accent);
  }
  if (typeof a.title === "string") {
    document.title = a.title;
    var ht = document.getElementById("headerTitle"); if (ht) ht.textContent = a.title;
    var lt = document.querySelector("#loginPage .login-card .logo");
    if (lt) {
      // logo 里第一个节点是 svg，文字是后面的 text 节点
      var svg = lt.querySelector("svg");
      lt.textContent = "";
      if (svg) lt.appendChild(svg);
      lt.appendChild(document.createTextNode(a.title));
    }
  }
  if (typeof a.subtitle === "string") {
    var sub = document.querySelector("#loginPage .login-card .subtitle");
    if (sub) sub.textContent = a.subtitle;
  }
}

function renderAppearancePane() {
  var a = (settingsCache && settingsCache.appearance) || APPEARANCE_DEFAULT;
  var hex = document.getElementById("accentHex");
  if (hex) hex.value = a.accent || APPEARANCE_DEFAULT.accent;
  var t = document.getElementById("siteTitle");
  if (t) t.value = a.title || APPEARANCE_DEFAULT.title;
  var sub = document.getElementById("siteSubtitle");
  if (sub) sub.value = a.subtitle == null ? "" : a.subtitle;
  var modeInputs = document.querySelectorAll("#displayModeSeg input[name='displayMode']");
  for (var mi = 0; mi < modeInputs.length; mi++) {
    modeInputs[mi].checked = modeInputs[mi].value === (a.displayMode === "glass" ? "glass" : "default");
  }
  var nsInputs = document.querySelectorAll("#notificationStyleSeg input[name='notificationStyle']");
  for (var ni = 0; ni < nsInputs.length; ni++) {
    nsInputs[ni].checked = nsInputs[ni].value === (a.notificationStyle === "island" ? "island" : "default");
  }
  syncGlassThicknessRow(a.displayMode === "glass" ? "glass" : "default");
  syncGlassThicknessUI(typeof a.glassThickness === "number" ? a.glassThickness : APPEARANCE_DEFAULT.glassThickness);
  markAccentDots(a.accent);
  // 站点图标：有自定义就带版本号，没有就取默认（带时间戳，避免被浏览器缓存住旧图）
  var iconVer = a.icon || "";
  var pv = document.getElementById("siteIconPreview");
  if (pv) pv.src = "/favicon?t=" + Date.now() + (iconVer ? "&v=" + encodeURIComponent(iconVer) : "");
  var iconSave = document.getElementById("siteIconSaveBtn");
  if (iconSave) iconSave.style.display = "none";
}

function uploadSiteIcon() {
  var input = document.getElementById("siteIconFile");
  var file = input && input.files && input.files[0];
  var btn = document.getElementById("siteIconSaveBtn");
  if (!file) return;
  showToast("正在上传站点图标…", "info");
  if (btn) btn.disabled = true;
  fetch("/api/admin/appearance/icon", {
    method: "POST", credentials: "same-origin",
    headers: { "Content-Type": file.type || "application/octet-stream" },
    body: file
  })
    .then(function(r) { return r.json().then(function(d) { return { status: r.status, data: d }; }); })
    .then(function(res) {
      if (res.status !== 200) throw new Error(res.data.error || "上传失败");
      // 图标是服务端拼进 HTML 的，刷新一次最省事
      showToast("站点图标已更新", "success");
      setTimeout(function() { location.reload(); }, 550);
    })
    .catch(function(e) {
      showToast(e.message || "上传失败", "error");
      if (btn) btn.disabled = false;
    });
}

function resetSiteIcon() {
  if (!confirm("恢复默认图标？")) return;
  fetch("/api/admin/appearance/icon", { method: "DELETE", credentials: "same-origin" })
    .then(function(r) { return r.json(); })
    .then(function(d) {
      if (d.success) { showToast("已恢复默认图标", "success"); setTimeout(function() { location.reload(); }, 550); }
      else showToast(d.error || "操作失败", "error");
    })
    .catch(function(e) {
      showToast("网络错误：" + e.message, "error");
    });
}

function readAppearanceInputs() {
  var hex = (document.getElementById("accentHex").value || "").trim().toLowerCase();
  var modeEl = document.querySelector("#displayModeSeg input[name='displayMode']:checked");
  var nsEl = document.querySelector("#notificationStyleSeg input[name='notificationStyle']:checked");
  var range = document.getElementById("glassThickness");
  var gt = range ? parseInt(range.value, 10) : APPEARANCE_DEFAULT.glassThickness;
  if (!isFinite(gt)) gt = APPEARANCE_DEFAULT.glassThickness;
  return {
    accent: hex,
    title: (document.getElementById("siteTitle").value || "").trim(),
    subtitle: (document.getElementById("siteSubtitle").value || "").trim(),
    displayMode: modeEl && modeEl.value === "glass" ? "glass" : "default",
    glassThickness: Math.max(0, Math.min(100, gt)),
    notificationStyle: nsEl && nsEl.value === "island" ? "island" : "default"
  };
}

function saveAppearanceSettings() {
  var btn = document.getElementById("appearanceSaveBtn");
  var body = readAppearanceInputs();
  if (!/^#[0-9a-f]{6}$/.test(body.accent)) { showToast("颜色要写成 #RRGGBB", "error"); return; }
  if (!body.title) { showToast("标题不能为空", "error"); return; }
  btn.disabled = true; btn.textContent = "保存中...";
  fetch("/api/admin/appearance", {
    method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (!data.success) throw new Error(data.error || "保存失败");
      if (!settingsCache) settingsCache = {};
      settingsCache.appearance = data.appearance;
      applyAppearance(data.appearance);
      showToast("外观已保存", "success");
    })
    .catch(function(err) { showToast(err.message || "保存失败", "error"); })
    .then(function() { btn.disabled = false; btn.textContent = "保存"; });
}

var glassPrefsSaving = false;
var glassPrefsQueued = false;

function currentGlassPrefs() {
  var modeEl = document.querySelector("#displayModeSeg input[name='displayMode']:checked");
  var nsEl = document.querySelector("#notificationStyleSeg input[name='notificationStyle']:checked");
  var range = document.getElementById("glassThickness");
  var t = range ? parseInt(range.value, 10) : APPEARANCE_DEFAULT.glassThickness;
  if (!isFinite(t)) t = APPEARANCE_DEFAULT.glassThickness;
  return {
    displayMode: modeEl && modeEl.value === "glass" ? "glass" : "default",
    glassThickness: Math.max(0, Math.min(100, t)),
    notificationStyle: nsEl && nsEl.value === "island" ? "island" : "default"
  };
}

// 显示模式 / 玻璃厚度 / 通知样式：点选、松开滑块即生效并自动保存（不用再点「保存」）。
// 只 POST 这几个偏好字段（/api/admin/appearance/prefs），不会动主题色和标题。
// 串行发送：上一次还没回来时，等它回来再用最新的选择补一次，避免旧请求把新值盖掉。
function queueGlassPrefsSave() {
  glassPrefsQueued = true;
  if (glassPrefsSaving) return;
  glassPrefsQueued = false;
  glassPrefsSaving = true;
  var desired = currentGlassPrefs();
  fetch("/api/admin/appearance/prefs", {
    method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(desired)
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (!data.success) throw new Error(data.error || "保存失败");
      if (!settingsCache) settingsCache = {};
      settingsCache.appearance = data.appearance;
      var now = currentGlassPrefs();
      if (now.displayMode === desired.displayMode && now.glassThickness === desired.glassThickness && now.notificationStyle === desired.notificationStyle) {
        applyAppearance({ displayMode: data.appearance.displayMode, glassThickness: data.appearance.glassThickness, notificationStyle: data.appearance.notificationStyle });
      }
    })
    .catch(function(err) {
      showToast(err.message || "保存失败", "error");
    })
    .then(function() {
      glassPrefsSaving = false;
      var now = currentGlassPrefs();
      if (glassPrefsQueued || now.displayMode !== desired.displayMode || now.glassThickness !== desired.glassThickness || now.notificationStyle !== desired.notificationStyle) {
        queueGlassPrefsSave();
      }
    });
}

function resetAppearanceSettings() {
  var hex = document.getElementById("accentHex");
  var t = document.getElementById("siteTitle");
  var sub = document.getElementById("siteSubtitle");
  if (hex) hex.value = APPEARANCE_DEFAULT.accent;
  if (t) t.value = APPEARANCE_DEFAULT.title;
  if (sub) sub.value = APPEARANCE_DEFAULT.subtitle;
  var modeInputs = document.querySelectorAll("#displayModeSeg input[name='displayMode']");
  for (var mi = 0; mi < modeInputs.length; mi++) modeInputs[mi].checked = modeInputs[mi].value === "default";
  var nsInputs = document.querySelectorAll("#notificationStyleSeg input[name='notificationStyle']");
  for (var ni = 0; ni < nsInputs.length; ni++) nsInputs[ni].checked = nsInputs[ni].value === "default";
  applyAppearance({ displayMode: "default", glassThickness: APPEARANCE_DEFAULT.glassThickness, notificationStyle: "default" });
  saveAppearanceSettings();
}

// ===== WebDAV 设置（设置 → WebDAV）=====
function renderWebdavPane() {
  var wd = (settingsCache && settingsCache.webdav) || { enabled: false, mainSrc: "r2", paths: {}, username: "", hasPassword: false };
  var sources = (settingsCache && settingsCache.storage && settingsCache.storage.sources) || [];
  var en = document.getElementById("webdavEnabled");
  if (en) en.checked = !!wd.enabled;
  var sel = document.getElementById("webdavMainSrc");
  if (sel) {
    // 这个 select 的选项是动态填的：先拆掉旧的 .nsel 副本，填完再重建，否则下拉里没有选项
    if (sel._nsel) {
      var oldWrap = sel._nsel.wrap;
      if (oldWrap && oldWrap.parentNode) oldWrap.parentNode.removeChild(oldWrap);
      sel._nsel = null;
      sel.classList.remove("nsel-native");
    }
    sel.innerHTML = "";
    sources.forEach(function(s) {
      var o = document.createElement("option");
      o.value = s.id;
      o.textContent = s.name || s.id;
      sel.appendChild(o);
    });
    sel.value = wd.mainSrc || (sources[0] && sources[0].id) || "r2";
    if (typeof upgradeSelect === "function") upgradeSelect(sel);
  }
  var list = document.getElementById("webdavPathList");
  if (list) {
    list.innerHTML = "";
    sources.forEach(function(s) {
      var row = document.createElement("div");
      row.className = "wd-path-row";
      row.setAttribute("data-src", s.id);
      var nm = document.createElement("span");
      nm.className = "wd-path-name";
      nm.textContent = s.name || s.id;
      row.appendChild(nm);
      var badge = document.createElement("span");
      badge.className = "src-badge wd-main-badge";
      badge.textContent = "主链接";
      if ((wd.mainSrc || "") === s.id) badge.classList.add("on");
      row.appendChild(badge);
      var inp = document.createElement("input");
      inp.type = "text";
      inp.className = "wd-path-input";
      inp.maxLength = 64;
      inp.spellcheck = false;
      inp.setAttribute("aria-label", "WebDAV 链接路径：" + (s.name || s.id));
      inp.value = (wd.paths && wd.paths[s.id]) || "";
      row.appendChild(inp);
      var copy = document.createElement("button");
      copy.type = "button";
      copy.className = "btn btn-outline btn-sm wd-copy-btn";
      copy.textContent = "复制链接";
      row.appendChild(copy);
      var full = document.createElement("span");
      full.className = "wd-path-full";
      full.textContent = window.location.origin + (inp.value || "");
      row.appendChild(full);
      list.appendChild(row);
    });
  }
  var un = document.getElementById("webdavUsername");
  if (un) un.value = wd.username || "";
  var pw = document.getElementById("webdavPassword");
  if (pw) { pw.value = ""; pw.placeholder = wd.hasPassword ? "留空 = 沿用已保存的密码" : "未设置自定义密码"; }
}

function webdavRowBadges() {
  var sel = document.getElementById("webdavMainSrc");
  var main = sel ? sel.value : "";
  var badges = document.querySelectorAll("#webdavPathList .wd-main-badge");
  for (var i = 0; i < badges.length; i++) {
    var row = badges[i].closest(".wd-path-row");
    badges[i].classList.toggle("on", !!row && row.getAttribute("data-src") === main);
  }
}

function collectWebdavPayload() {
  var paths = {};
  var rows = document.querySelectorAll("#webdavPathList .wd-path-row");
  for (var i = 0; i < rows.length; i++) {
    var src = rows[i].getAttribute("data-src");
    var inp = rows[i].querySelector(".wd-path-input");
    paths[src] = inp ? (inp.value || "").trim() : "";
  }
  return {
    enabled: !!(document.getElementById("webdavEnabled") || {}).checked,
    mainSrc: (document.getElementById("webdavMainSrc") || {}).value || "",
    paths: paths,
    username: (document.getElementById("webdavUsername").value || "").trim(),
    password: document.getElementById("webdavPassword").value || ""
  };
}

function saveWebdavSettings() {
  var btn = document.getElementById("webdavSaveBtn");
  var body = collectWebdavPayload();
  btn.disabled = true;
  fetch("/api/admin/settings/webdav", {
    method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  })
    .then(function(r) { return r.json().then(function(d) { return { status: r.status, data: d }; }); })
    .then(function(res) {
      if (res.status !== 200 || !res.data.success) throw new Error(res.data.error || "保存失败");
      if (!settingsCache) settingsCache = {};
      settingsCache.webdav = res.data.webdav;
      renderWebdavPane();
      showToast("WebDAV 设置已保存", "success");
    })
    .catch(function(e) {
      showToast(e.message || "保存失败", "error");
    })
    .then(function() { btn.disabled = false; });
}

  `);
  // ===== 管理员密码哈希生成器 =====
  // 一键：请求后端读出 env.ADMIN_PASSWORD 的当前值算哈希（后端会用校验函数自检后才返回）
  // 前端不含任何哈希算法，避免"两处实现漂移"——算法只有 worker 里那一份
  // 仅在「当前是 admin 且未设置 ADMIN_PASSWORD_HASH」时显示这张卡片
  js += block(String.raw`
function renderHashGenerator() {
  var sec = document.getElementById("hashGenSection");
  if (!sec) return;
  var src = adminSecurity ? adminSecurity.adminHashSource : null;
  // 环境变量里已经有了就整张卡片隐藏（那是运维在后台管的，面板不该插手）
  var show = (currentRole === "admin") && src !== "env";
  sec.classList.toggle("hidden", !show);
  if (!show) return;
  var applied = src === "d1";
  document.getElementById("hashGenBtn").classList.toggle("hidden", applied);
  document.getElementById("hashRevertBtn").classList.toggle("hidden", !applied);
  document.getElementById("hashGenApplied").classList.toggle("hidden", !applied);
}
function applyAdminHashState(source) {
  if (!adminSecurity) adminSecurity = {};
  adminSecurity.adminHashSource = source;
  adminSecurity.adminPasswordHashed = !!source;
  renderHashGenerator();
  renderSecurityStatus(adminSecurity);
}
function onGenerateAdminHash() {
  var btn = document.getElementById("hashGenBtn");
  btn.disabled = true; btn.textContent = "生成中...";
  fetch("/api/admin/hash-password", {
    method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ apply: true })
  })
    .then(function(r) { return r.json().then(function(d) { return { status: r.status, data: d }; }); })
    .then(function(res) {
      if (res.status !== 200 || !res.data.hash) throw new Error(res.data.error || "生成失败");
      document.getElementById("hashGenValue").value = res.data.hash;
      document.getElementById("hashGenResult").classList.remove("hidden");
      if (res.data.applied) {
        applyAdminHashState("d1");
        showToast("已启用哈希校验（立即生效）", "success");
      }
    })
    .catch(function(err) { showToast(err.message || "生成失败", "error"); })
    .then(function() { btn.disabled = false; btn.textContent = "生成并启用"; });
}
function revertAdminHash() {
  fetch("/api/admin/hash-password", {
    method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clear: true })
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (!data.success) throw new Error(data.error || "回退失败");
      applyAdminHashState(null);
      document.getElementById("hashGenResult").classList.add("hidden");
      showToast("已回退为明文校验", "success");
    })
    .catch(function(err) { showToast(err.message || "回退失败", "error"); });
}
function copyGeneratedHash() {
  var el = document.getElementById("hashGenValue");
  if (!el || !el.value) return;
  el.select();
  document.execCommand("copy");
  showToast("已复制到剪贴板", "success");
}

  `);
  // ===== File request management =====
  js += block(String.raw`
function showRequestModal() {
  openModalOverlay(document.getElementById("requestModal"));
  document.getElementById("reqFolder").value = currentPrefix || "";
  var rr = document.getElementById("reqResult");
  if (rr) rr.innerHTML = "";
  loadRequestList();
}

function hideRequestModal() {
  closeModalOverlay(document.getElementById("requestModal"));
}

function loadRequestList() {
  apiFetch("/api/requests")
    .then(function(r) { return r.json(); })
    .then(function(data) { renderRequestList(data.requests || []); })
    .catch(function(err) { document.getElementById("reqList").innerHTML = '<p style="color:#f85149;">加载失败: ' + escapeHtml(err.message) + '</p>'; });
}

function renderRequestList(requests) {
  var el = document.getElementById("reqList");
  if (requests.length === 0) {
    el.innerHTML = '<p style="color:#484f58;text-align:center;padding:16px;">暂无文件请求</p>';
    return;
  }
  var html = '<table class="user-table"><thead><tr><th>标题</th><th>目录</th><th>已收</th><th>过期</th><th>操作</th></tr></thead><tbody>';
  for (var i = 0; i < requests.length; i++) {
    var rq = requests[i];
    var expireStr = rq.expiresAt ? formatDate(rq.expiresAt) : "永久";
    html += '<tr>';
    html += '<td>' + escapeHtml(rq.title || "(无标题)") + '</td>';
    html += '<td style="max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="' + escapeAttr(rq.targetPrefix || "/") + '">' + escapeHtml(rq.targetPrefix || "/") + '</td>';
    html += '<td>' + (rq.fileCount || 0) + '</td>';
    html += '<td style="font-size:12px;color:#8b949e;">' + expireStr + '</td>';
    html += '<td><button class="btn btn-outline btn-sm" data-reqcopy="' + escapeAttr(rq.id) + '">复制链接</button> <button class="btn btn-danger btn-sm" data-reqdel="' + escapeAttr(rq.id) + '">删除</button></td>';
    html += '</tr>';
  }
  html += '</tbody></table>';
  el.innerHTML = html;
}

function createRequestLink() {
  var title = document.getElementById("reqTitle").value.trim();
  var folder = document.getElementById("reqFolder").value.trim();
  var expiry = document.getElementById("reqExpiry").value;
  apiFetch("/api/request", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: title, targetPrefix: folder, expireHours: parseInt(expiry) || 0, customId: (document.getElementById("reqCustomId") || {}).value || "", src: storageSrc })
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.success) {
        var fullUrl = window.location.origin + data.url;
        document.getElementById("reqTitle").value = "";
    var rci = document.getElementById("reqCustomId");
    if (rci) rci.value = "";
        // 链接放在独立的 #reqResult 里：随后 loadRequestList() 会重绘 #reqList，
        // 以前把链接插进 #reqList 顶部，会被这次重绘立刻冲掉（闪一下就没了）
        document.getElementById("reqResult").innerHTML = '<div class="share-link-box" style="margin:8px 0 14px;"><input type="text" value="' + escapeAttr(fullUrl) + '" readonly id="newReqLink"><button class="btn btn-primary btn-sm" onclick="copyRequestLink(\'newReqLink\')">复制</button></div>';
        showToast("请求链接已生成", "success");
        loadRequestList();
      } else {
        showToast(data.error || "创建失败", "error");
      }
    })
    .catch(function(err) { showToast("网络错误: " + err.message, "error"); });
}

function copyRequestLink(inputId) {
  var input = document.getElementById(inputId);
  if (!input) return;
  input.select();
  document.execCommand("copy");
  showToast("已复制到剪贴板", "success");
}

// ===== 我的分享：列表 / 复制链接 / 删除 =====（所有登录用户可用；管理员看到全部）
function showMySharesModal() {
  openModalOverlay(document.getElementById("mySharesModal"));
  loadMyShares();
}
function hideMySharesModal() {
  closeModalOverlay(document.getElementById("mySharesModal"));
}
function loadMyShares() {
  var el = document.getElementById("mySharesList");
  if (el) el.innerHTML = '<p class="share-manage-empty">加载中…</p>';
  apiFetch("/api/shares")
    .then(function(r) { return r.json(); })
    .then(function(data) { renderMyShares(data.shares || []); })
    .catch(function(err) {
      var box = document.getElementById("mySharesList");
      if (box) box.innerHTML = '<p class="share-manage-empty" style="color:#f85149;">加载失败: ' + escapeHtml(err.message || "网络错误") + '</p>';
    });
}
function renderMyShares(shares) {
  var el = document.getElementById("mySharesList");
  if (!el) return;
  if (!shares.length) {
    el.innerHTML = '<p class="share-manage-empty">还没有创建过分享链接。在文件详情页点击「生成分享链接」即可创建。</p>';
    return;
  }
  var now = Date.now();
  var html = '<table class="user-table share-manage-table"><thead><tr><th>文件</th><th>状态</th><th>浏览</th><th>下载</th><th>创建时间</th><th>操作</th></tr></thead><tbody>';
  for (var i = 0; i < shares.length; i++) {
    var s = shares[i] || {};
    var expMs = s.expiresAt ? new Date(s.expiresAt).getTime() : 0;
    var expired = !!(s.expiresAt && expMs && expMs < now);
    var status = expired ? '<span class="share-badge expired">已过期</span>' : '<span class="share-badge active">有效</span>';
    if (!expired && s.hasPasscode) status += '<span class="share-badge pass">需提取码</span>';
    var expiryTip = s.expiresAt ? ('有效期至 ' + formatDate(s.expiresAt)) : '永久有效';
    var fullUrl = window.location.origin + (s.url || ('/s/' + s.shareId));
    html += '<tr>';
    html += '<td class="share-manage-file"><div class="share-manage-name" title="' + escapeAttr(s.fileName || s.fileKey || '') + '">' + escapeHtml(s.fileName || s.fileKey || '(未知文件)') + '</div>';
    html += '<div class="share-manage-sub" title="' + escapeAttr(s.fileKey || '') + '">' + escapeHtml(s.createdBy || '') + ' · ' + escapeHtml(expiryTip) + '</div></td>';
    html += '<td>' + status + '</td>';
    html += '<td>' + (Number(s.views) || 0) + '</td>';
    html += '<td>' + (Number(s.downloads) || 0) + '</td>';
    html += '<td style="font-size:12px;color:#8b949e;">' + formatDate(s.created) + '</td>';
    html += '<td class="share-manage-ops"><button type="button" class="btn btn-outline btn-sm" data-sharecopy="' + escapeAttr(fullUrl) + '">复制链接</button> <button type="button" class="btn btn-danger btn-sm" data-sharedelete="' + escapeAttr(s.shareId) + '">删除</button></td>';
    html += '</tr>';
  }
  html += '</tbody></table>';
  el.innerHTML = html;
}
function copyShareUrl(url) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).then(function() { showToast("链接已复制", "success"); }).catch(function() { showToast(url, "info"); });
  } else { showToast(url, "info"); }
}
function deleteMyShare(shareId) {
  if (!shareId) return;
  apiFetch("/api/share/" + encodeURIComponent(shareId), { method: "DELETE" })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data && data.success) { showToast("分享已删除", "success"); loadMyShares(); }
      else showToast((data && data.error) || "删除失败", "error");
    })
    .catch(function(err) { showToast("删除失败: " + ((err && err.message) || "网络错误"), "error"); });
}

function loadUserList() {
  fetch("/api/admin/users", { credentials: "same-origin" })
    .then(function(r) {
      if (r.status === 401) { handleLogout(); return []; }
      return r.json();
    })
    .then(function(data) {
      renderUserTable(data.users || []);
    })
    .catch(function(err) {
      showToast("加载失败: " + err.message, "error");
    });
}
  `);

  js += block(String.raw`
function renderUserTable(users) {
  var html = '<table class="user-table"><thead><tr><th>用户名</th><th>角色</th><th>创建时间</th><th>操作</th></tr></thead><tbody>';
  if (users.length === 0) {
    html += '<tr><td colspan="4" class="empty-row">暂无普通用户，请在下方添加</td></tr>';
  } else {
    for (var i = 0; i < users.length; i++) {
      var u = users[i];
      var roleLabel = u.role === "admin" ? "管理员" : "用户";
      var createdStr = u.created ? formatDate(u.created) : "--";
      html += '<tr>';
      html += '<td>' + escapeHtml(u.username) + '</td>';
      html += '<td>' + roleLabel + '</td>';
      html += '<td style="font-size:12px;color:#8b949e;">' + createdStr + '</td>';
      html += '<td><button class="btn btn-danger btn-sm" data-user="' + escapeAttr(u.username) + '">删除</button></td>';
      html += '</tr>';
    }
  }
  html += '</tbody></table>';
  document.getElementById("adminUserTable").innerHTML = html;
}
  `);

  js += block(String.raw`
function handleAddUser() {
  var username = document.getElementById("newUsername").value.trim();
  var password = document.getElementById("newUserPassword").value;
  if (!username || !password) { showToast("请填写用户名和密码", "info"); return; }
  if (password.length < 4) { showToast("密码至少4位", "info"); return; }
  fetch("/api/admin/users", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: username, password: password }),
    credentials: "same-origin"
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.success) {
        showToast("用户 " + data.username + " 已添加", "success");
        document.getElementById("newUsername").value = "";
        document.getElementById("newUserPassword").value = "";
        loadUserList();
      } else {
        showToast(data.error || "添加失败", "error");
      }
    })
    .catch(function(err) {
      showToast("网络错误: " + err.message, "error");
    });
}
  `);

  js += block(String.raw`
function handleDeleteUser(username) {
  if (!confirm("确定要删除用户 “" + username + "” 吗？")) return;
  fetch("/api/admin/users", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: username }),
    credentials: "same-origin"
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.success) {
        showToast("用户 " + data.username + " 已删除", "success");
        loadUserList();
      } else {
        showToast("删除失败: " + (data.error || "未知错误"), "error");
      }
    });
}

// ===== Admin: File Management =====

function loadAdminFileList() {
  fetch("/api/admin/files", { credentials: "same-origin" })
    .then(function(r) { return r.json(); })
    .then(function(data) { renderAdminFileTable(data.files || []); })
    .catch(function(err) { document.getElementById("adminFileTable").innerHTML = '<p style="color:#f85149;">加载失败: ' + escapeHtml(err.message) + '</p>'; });
}

function renderAdminFileTable(files) {
  var html = "";
  if (files.length === 0) {
    html += '<p style="color:#484f58;text-align:center;padding:20px;">暂无文件记录（可能是旧文件未被元数据系统追踪，请重新上传）</p>';
  } else {
    html += '<table class="user-table"><thead><tr><th>文件路径</th><th>上传者</th><th>状态</th><th>操作</th></tr></thead><tbody>';
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      var statusLabel = f.published ? '<span style="color:#2ea043;">公开</span>' : '<span style="color:#8b949e;">私有</span>';
      var btnLabel = f.published ? "设为私有" : "设为公开";
      html += '<tr>';
      html += '<td style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="' + escapeAttr(f.key) + '">' + escapeHtml(f.key) + '</td>';
      html += '<td>' + escapeHtml(f.owner) + '</td>';
      html += '<td>' + statusLabel + '</td>';
      html += '<td><button class="btn btn-outline btn-sm" data-pubkey="' + escapeAttr(f.key) + '" data-pub="' + (!f.published) + '">' + btnLabel + '</button></td>';
      html += '</tr>';
    }
    html += '</tbody></table>';
  }
  document.getElementById("adminFileTable").innerHTML = html;
}

function togglePublish(key, publish) {
  fetch("/api/admin/files/publish", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: key, published: publish }),
    credentials: "same-origin"
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.success) {
        showToast(publish ? key + " 已设为公开" : key + " 已设为私有", "success");
        loadAdminFileList();
      } else {
        showToast("操作失败: " + (data.error || "未知错误"), "error");
      }
    });
}

  `);
  // ===== Global clicks =====
  js += block(String.raw`
function setupGlobalClicks() {
  document.addEventListener("click", function(e) {
    var menu = document.getElementById("contextMenu");
    if (!e.target.closest(".context-menu") && !e.target.closest(".file-row")) {
      menu.style.display = "none";
    }
    // Close action menus
    if (!e.target.closest(".action-menu") && !e.target.closest(".action-toggle")) {
      closeAllActionMenus();
    }
  });
}

function toggleActionMenu(event, btn) {
  event.stopPropagation();
  var menu = btn.nextElementSibling;
  var row = btn.closest(".file-row");
  if (row) row.classList.add("menu-open");
  // Close all other open menus
  document.querySelectorAll(".action-menu.open").forEach(function(m) { if (m !== menu) closeActionMenu(m); });
  if (menu.classList.contains("open")) { closeActionMenu(menu); return; }
  `);
  // 展开方向判定：先按"向下展开"试算，再量真实高度决定是否翻转。
  // 关键：menuH 必须在菜单处于「展开态」下测量才准确（收起态的 transform/opacity 会让某些浏览器
  // 报出不完整的高度），所以先摘 drop-up 归位、量完再决定，避免"偶尔不翻转"的随机表现。
  js += block(String.raw`
  menu.classList.remove("drop-up");
  menu.classList.add("open");
  var rect = btn.getBoundingClientRect();
  var menuH = menu.offsetHeight;
  var spaceBelow = window.innerHeight - rect.bottom;
  `);
  // 只有下方不够、且上方够，才翻转
  js += block(String.raw`
  if (spaceBelow < menuH + 16 && rect.top > menuH + 16) {
    menu.classList.add("drop-up");
  }
}

  `);
  // 关闭菜单：先摘 open 触发收起动画，动画结束后再摘 drop-up。
  // 若同一帧摘掉 drop-up，锚点会立刻从 bottom:100% 跳回 top:100%，表现为"闪一下向下再消失"
  js += block(String.raw`
function closeActionMenu(menu) {
  var row = menu.closest(".file-row");
  if (row) row.classList.remove("menu-open");
  menu.classList.remove("open");
  if (menu.classList.contains("drop-up")) {
    clearTimeout(menu._dropUpTimer);
    menu._dropUpTimer = setTimeout(function() { menu.classList.remove("drop-up"); }, 200);
  }
}
function closeAllActionMenus() {
  document.querySelectorAll(".action-menu.open").forEach(closeActionMenu);
}
  `);

  // ===== Delegated actions（避免在 HTML 属性里内联拼接用户数据，防文件名 XSS） =====
  js += block(String.raw`
  // ===== 自定义下拉：把原生 <select> 换成自己的组件 =====
  // 原生 select 的弹层由系统绘制，样式、动画、方向都无法控制，手机上是系统滚轮/半屏列表。
  // 这里保留原 <select> 作为值的来源（.value 读法不变、change 事件照常派发），
  // 只在它前面插一个可访问的 combobox 负责外观与交互。
function enhanceSelects(root) {
  var scope = root || document;
  var list = scope.querySelectorAll("select");
  for (var i = 0; i < list.length; i++) {
    if (!list[i]._nsel) upgradeSelect(list[i]);
  }
}

function upgradeSelect(sel) {
  var wrap = document.createElement("div");
  wrap.className = "nsel";
  wrap.innerHTML = '<button type="button" class="nsel-btn" aria-haspopup="listbox" aria-expanded="false">' +
      '<span class="nsel-text"></span>' +
      '<svg class="nsel-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>' +
    '</button><ul class="nsel-list" role="listbox"></ul>';
  var btn = wrap.querySelector(".nsel-btn");
  var ul = wrap.querySelector(".nsel-list");
  var text = wrap.querySelector(".nsel-text");
  for (var i = 0; i < sel.options.length; i++) {
    var li = document.createElement("li");
    li.className = "nsel-item";
    li.setAttribute("role", "option");
    li.setAttribute("data-value", sel.options[i].value);
    li.textContent = sel.options[i].textContent;
    ul.appendChild(li);
  }
  sel.classList.add("nsel-native");
  sel.parentNode.insertBefore(wrap, sel.nextSibling);
  sel._nsel = { wrap: wrap, btn: btn, list: ul, text: text, hl: -1 };
  btn.addEventListener("click", function(e) {
    e.stopPropagation();
    if (wrap.classList.contains("open")) closeNsel(); else openNsel(sel);
  });
  btn.addEventListener("keydown", function(e) {
    var open = wrap.classList.contains("open");
    if (e.key === "Escape") { if (open) { e.preventDefault(); closeNsel(); btn.focus(); } return; }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) { openNsel(sel); return; }
      moveNsel(sel, e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (!open) { openNsel(sel); }
      else { var idx = sel._nsel.hl >= 0 ? sel._nsel.hl : sel.selectedIndex; pickNsel(sel, idx); }
    } else if (e.key === "Tab") {
      if (open) closeNsel();
    }
  });
  ul.addEventListener("click", function(e) {
    var li = e.target.closest(".nsel-item");
    if (!li) return;
    e.stopPropagation();
    pickNsel(sel, Array.prototype.indexOf.call(ul.children, li));
  });
  syncNsel(sel);
}

function openNsel(sel) {
  closeNsel();
  var inst = sel._nsel;
  inst.wrap.classList.add("open");
  inst.btn.setAttribute("aria-expanded", "true");
  // .card 的入场动画会让每张卡自成层叠上下文 —— 打开时把宿主卡片抬起来，否则列表被下一张卡盖住
  var host = inst.wrap.closest ? inst.wrap.closest(".card") : null;
  if (host) { inst.host = host; host.classList.add("nsel-host-open"); }
  // 展开方向：下方空间不够且上方够，就往上弹（与 ⋯ 菜单同一套判断）
  inst.list.classList.remove("drop-up");
  var r = inst.btn.getBoundingClientRect();
  var h = inst.list.offsetHeight;
  var clipBottom = window.innerHeight;
  var sc = inst.wrap.closest ? inst.wrap.closest(".settings-content") : null;
  if (sc) clipBottom = Math.min(clipBottom, sc.getBoundingClientRect().bottom);
  if (clipBottom - r.bottom < h + 16 && r.top > h + 16) inst.list.classList.add("drop-up");
  inst.hl = sel.selectedIndex;
  highlightNsel(sel);
  nselOpen = sel;
}

function closeNsel() {
  if (!nselOpen) return;
  var inst = nselOpen._nsel;
  if (inst) {
    inst.wrap.classList.remove("open");
    if (inst.host) { inst.host.classList.remove("nsel-host-open"); inst.host = null; }
    inst.btn.setAttribute("aria-expanded", "false");
    for (var i = 0; i < inst.list.children.length; i++) inst.list.children[i].classList.remove("hl");
  }
  nselOpen = null;
}

function highlightNsel(sel) {
  var inst = sel._nsel;
  for (var i = 0; i < inst.list.children.length; i++) {
    inst.list.children[i].classList.toggle("hl", i === inst.hl);
  }
  var el = inst.list.children[inst.hl];
  if (el && el.scrollIntoView) el.scrollIntoView({ block: "nearest" });
}

function moveNsel(sel, delta) {
  var inst = sel._nsel;
  var n = inst.list.children.length;
  if (!n) return;
  inst.hl = (inst.hl + delta + n) % n;
  highlightNsel(sel);
}

function pickNsel(sel, idx) {
  var li = sel._nsel.list.children[idx];
  if (!li) { closeNsel(); return; }
  sel.value = li.getAttribute("data-value");
  syncNsel(sel);
  closeNsel();
  sel.dispatchEvent(new Event("change", { bubbles: true }));
  sel._nsel.btn.focus();
}

function syncNsel(sel) {
  var inst = sel._nsel;
  if (!inst) return;
  var idx = sel.selectedIndex;
  inst.text.textContent = idx >= 0 ? sel.options[idx].textContent : "";
  for (var i = 0; i < inst.list.children.length; i++) {
    inst.list.children[i].setAttribute("aria-selected", i === idx ? "true" : "false");
  }
}

document.addEventListener("click", function(e) {
  if (!nselOpen) return;
  if (!e.target.closest(".nsel")) closeNsel();
});

function setupDelegatedActions() {
  var main = document.getElementById("mainContent");
  main.addEventListener("click", function(e) {
    var link = e.target.closest(".js-open");
    if (link) {
      e.preventDefault();
      var row = link.closest(".file-row");
      if (!row) return;
      if (row.getAttribute("data-type") === "folder") loadFiles(row.getAttribute("data-key"));
      else showDetailView(row.getAttribute("data-key"), false);
      return;
    }
    var menuLink = e.target.closest(".action-menu a");
    if (menuLink) { setTimeout(closeAllActionMenus, 50); return; }
    var btn = e.target.closest("[data-action]");
    if (!btn) return;
    var row2 = btn.closest(".file-row");
    if (!row2) return;
    var key = row2.getAttribute("data-key");
    var isFolder = row2.getAttribute("data-type") === "folder";
    var act = btn.getAttribute("data-action");
    if (act === "toggle-menu") { toggleActionMenu(e, btn); return; }
    closeAllActionMenus();
    if (act === "open") { loadFiles(key); }
    else if (act === "rename") { showRenameModal(key, isFolder, "rename"); }
    else if (act === "move") { openMoveDialog(key, isFolder); }
    else if (act === "deliver") { openDeliverDialog(key, row2.getAttribute("data-src") || storageSrc); }
    else if (act === "delete") { deleteFile(key, isFolder); }
    else if (act === "preview") showDetailView(key, false);
  });
  main.addEventListener("change", function(e) {
    var cb = e.target;
    if (!cb || !cb.classList || !cb.classList.contains("file-select-cb")) return;
    if (zipBusy) return;
    var row = cb.closest ? cb.closest(".file-row") : null;
    if (!row) return;
    var key = row.getAttribute("data-key");
    if (cb.checked) zipSelectedFiles[key] = fileZipMetaFromRow(row);
    else delete zipSelectedFiles[key];
    syncFileSelectionUI();
  });
  `);
  // 触屏设备不弹自定义右键菜单（长按交给系统，操作统一走行内 ⋯ 菜单）；桌面右键正常打开
  js += block(String.raw`
  var lastTouchTs = 0;
  document.addEventListener("touchstart", function() { lastTouchTs = Date.now(); }, { passive: true, capture: true });
  main.addEventListener("contextmenu", function(e) {
    var row = e.target.closest(".file-row");
    if (!row) return;
    e.preventDefault();
    if (Date.now() - lastTouchTs < 1000) return;
    showContextMenu(e, row.getAttribute("data-key"), row.getAttribute("data-type") === "folder");
  });
  document.getElementById("contextMenu").addEventListener("click", function(e) {
    var el = e.target.closest("[data-ctx]");
    if (!el || !ctxTarget) {
      if (e.target.closest("a.menu-item")) setTimeout(hideContextMenu, 50); // 下载/预览由全局 a[download] 接管或默认行为处理
      return;
    }
    var act = el.getAttribute("data-ctx");
    var t = ctxTarget;
    hideContextMenu();
    if (act === "open") loadFiles(t.key);
    else if (act === "rename") showRenameModal(t.key, t.isFolder, "rename");
    else if (act === "move") openMoveDialog(t.key, t.isFolder);
    else if (act === "deliver") { var dit = findItem(t.key); openDeliverDialog(t.key, (dit && dit.src) || storageSrc); }
    else if (act === "delete") deleteFile(t.key, t.isFolder);
    else if (act === "preview") showDetailView(t.key, false);
  });
  document.getElementById("breadcrumb").addEventListener("click", function(e) {
    var a = e.target.closest(".bc-link");
    if (!a) return;
    e.preventDefault();
    loadFiles(a.getAttribute("data-prefix") || "");
  });
  document.getElementById("adminUserTable").addEventListener("click", function(e) {
    var b = e.target.closest("[data-user]");
    if (b) handleDeleteUser(b.getAttribute("data-user"));
  });
  document.getElementById("adminFileTable").addEventListener("click", function(e) {
    var b = e.target.closest("[data-pubkey]");
    if (b) togglePublish(b.getAttribute("data-pubkey"), b.getAttribute("data-pub") === "true");
  });
  document.getElementById("reqList").addEventListener("click", function(e) {
    var cp = e.target.closest("[data-reqcopy]");
    if (cp) {
      var input = document.createElement("input");
      input.value = window.location.origin + "/r/" + cp.getAttribute("data-reqcopy");
      document.body.appendChild(input);
      input.select();
      document.execCommand("copy");
      input.remove();
      showToast("已复制到剪贴板", "success");
      return;
    }
    var del = e.target.closest("[data-reqdel]");
    if (del) {
      var rid = del.getAttribute("data-reqdel");
      if (!confirm("确定要删除这个文件请求吗？链接将立即失效。")) return;
      apiFetch("/api/request/" + rid, { method: "DELETE" })
        .then(function(r) { return r.json(); })
        .then(function(data) {
          if (data.success) { showToast("已删除", "success"); loadRequestList(); }
          else { showToast("删除失败: " + (data.error || "未知错误"), "error"); }
        });
    }
  });
  document.getElementById("passkeyList").addEventListener("click", function(e) {
    var b = e.target.closest("[data-pkdel]");
    if (b) deletePasskey(b.getAttribute("data-pkdel"));
  });
  // 站内下载统一接管：走隐藏 iframe，主页面不发生导航（杜绝白屏）
  document.addEventListener("click", function(e) {
    var a = e.target.closest("a[download]");
    if (!a) return;
    var href = a.getAttribute("href") || "";
    if (href.charAt(0) !== "/") return;
    e.preventDefault();
    triggerDownload(href);
    showToast("已发起下载", "info");
  });
}
  `);

  js += block(String.raw`
function triggerDownload(url) {
  var f = document.getElementById("dlFrame");
  if (!f) {
    f = document.createElement("iframe");
    f.id = "dlFrame";
    f.style.display = "none";
    document.body.appendChild(f);
  }
  f.src = url;
}
  `);

  // ===== Drag & Drop =====
  js += block(String.raw`
function setupDragDrop() {
  var dropZone = document.getElementById("dropZone");
  if (!dropZone) return;
  var dragCounter = 0;
  `);
  // 只有在「文件列表页」才响应拖拽：预览页/分享页/文件请求页里 appPage 是隐藏的，
  // 拖拽框也在 appPage 内，若继续响应就会出现「有拖拽提示但看不见框」或拖进来误上传
  js += block(String.raw`
  function canDrop() {
    var app = document.getElementById("appPage");
    if (!app || app.classList.contains("hidden")) return false;
    // 详情页是 showDetailView() 直接切出来的（点文件名 .js-open → e.preventDefault()，hash 不变），
    // 所以不能只看 hash：detailView 可见 / mainContent 隐藏 时一律不接收拖拽上传。
    // 否则在详情里拖图片（如灯箱放大后的拖动）会被全局 drop 当成「拖入文件」上传。
    var dv = document.getElementById("detailView");
    if (dv && !dv.classList.contains("hidden")) return false;
    var mc = document.getElementById("mainContent");
    if (mc && mc.classList.contains("hidden")) return false;
    var h = window.location.hash || "";
    return !(h.indexOf("#file/") === 0 || h.indexOf("#share/") === 0 || h.indexOf("#request/") === 0 || h.indexOf("#transfer") === 0);
  }
  function clearZone() {
    dragCounter = 0;
    dropZone.classList.remove("active");
    dropZone.classList.remove("dragover");
    hideDropHint();
  }
  // 落点提示：告诉用户「松手会传到哪个目录」
  function showDropHint() {
    var el = document.getElementById("dropHint");
    var path = document.getElementById("dropHintPath");
    if (!el) return;
    if (path) path.textContent = currentPrefix ? currentPrefix.replace(/\/$/, "") : "根目录";
    el.classList.add("show");
  }
  function hideDropHint() {
    var el = document.getElementById("dropHint");
    if (el) el.classList.remove("show");
  }
  `);

  js += block(String.raw`
  document.addEventListener("dragenter", function(e) {
    e.preventDefault();
    if (!canDrop()) { clearZone(); return; }
    dragCounter++;
    dropZone.classList.add("active");
    showDropHint();
  });
  `);

  js += block(String.raw`
  document.addEventListener("dragleave", function(e) {
    e.preventDefault();
    dragCounter--;
    if (dragCounter <= 0) clearZone();
  });
  `);

  js += block(String.raw`
  document.addEventListener("dragover", function(e) {
    e.preventDefault();
    if (!canDrop()) return;
    dropZone.classList.add("dragover");
  });
  `);

  js += block(String.raw`
  document.addEventListener("drop", function(e) {
    e.preventDefault();
    var ok = canDrop();
    clearZone();
    if (!ok) return;
    if (e.dataTransfer && e.dataTransfer.files.length > 0) {
      uploadFiles(e.dataTransfer.files);
    }
  });
  // 切换页面时清掉可能残留的高亮
  window.addEventListener("hashchange", clearZone);
}
  `);

  // ===== API Calls =====
  js += block(String.raw`
function apiFetch(url, options) {
  options = options || {};
  options.credentials = "same-origin";
  return fetch(url, options).then(function(r) {
    if (r.status === 401) { handleLogout(); throw new Error("未登录"); }
    if (r.status === 403) { throw new Error("无操作权限"); }
    return r;
  });
}
  `);

  js += block(String.raw`
function loadFiles(prefix) {
  currentPrefix = prefix;
  selectedFile = null;
  exitSearchMode();
  clearFileSelection();
  var main = document.getElementById("mainContent");
  var seq = ++loadSeq;
  // 已有内容时不清空：等数据回来做「淡出 → 换内容 → 淡入」，避免闪一下 spinner
  var hasContent = !!main.querySelector(".file-list, .empty-state");
  if (!hasContent) {
    main.innerHTML = '<div class="loading"><div class="spinner"></div><p style="margin-top:16px;">加载中...</p></div>';
  }
  `);

  js += '  var params = new URLSearchParams();\n';
  js += '  if (prefix) params.set("prefix", prefix);\n';
  js += '  params.set("limit", "500");\n';
  js += '  params.set("src", storageSrc);   // 列表跟着进度条右边选的那个源走\n';

  js += block(String.raw`
  apiFetch("/api/files?" + params.toString())
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (seq !== loadSeq) return;
      // 存储源读不出来时别让人以为是「空目录」
      if (data && data.warning) showToast(data.warning, "bad");
      var swap = function() {
        currentFiles = data.folders.concat(data.files);
        renderBreadcrumb(prefix);
        if (currentFiles.length === 0) {
          renderEmpty();
        } else {
          renderFileList(currentFiles);
        }
      };
      if (hasContent) {
        // 先摘掉入场类，否则两条 animation 同时存在时后定义的 page-enter 会盖住离场动画
        main.classList.remove("page-enter");
        main.classList.add("page-leave");
        setTimeout(function() {
          if (seq !== loadSeq) return;
          main.classList.remove("page-leave");
          swap();
        }, 110);
      } else {
        swap();
      }
    })
    .catch(function(err) {
      main.classList.remove("page-leave");
      main.innerHTML = '<div class="empty-state"><div class="empty-icon">⚠</div><p>加载失败</p><div class="sub">' + escapeHtml(err.message) + '</div><button class="btn btn-outline btn-sm" style="margin-top:12px;" onclick="loadFiles(currentPrefix)">重试</button></div>';
    });
}
  `);

  js += block(String.raw`
function loadStorage(opts) {
  if (opts === true) opts = { fromUpload: true };   // 兼容旧调用 loadStorage(true)
  opts = opts || {};
  var url = "/api/storage?src=" + encodeURIComponent(storageSrc) + (opts.fresh ? "&fresh=1" : "");
  apiFetch(url)
    .then(function(r) { return r.json(); })
    .then(function(data) {
      // 本地记的源可能已被删：以服务端确认的当前源为准，后面的上传才不会带着失效的 src
      if (data.current && data.current !== storageSrc) setStorageSource(data.current);
      if (data.sources) renderStorageSources(data.sources, data.current || storageSrc);
      // 上传期间进度条归上传用，这里不抢
      if (barMode !== "storage") return;
      var pct = typeof data.percent === "number" ? data.percent : 0;
      var txt = document.getElementById("storageText");
      document.getElementById("storageBarFill").style.width = Math.min(100, pct) + "%";
      if (opts.fromUpload) {
        // 从「42%」滚回存储用量（整块滑一次，不做数字滚动）
        var used = typeof data.usedBytes === "number" ? data.usedBytes : null;
        storageShownBytes = used === null ? 0 : used;
        rollText(txt, used === null ? (data.usedFormatted + " / " + data.limitFormatted)
                                    : (formatSize(used) + " / " + data.limitFormatted));
      } else if (typeof data.usedBytes === "number") {
        // restart=1：手动刷新/切源时从 0 重新滚一遍，看得见「变了」
        animateStorageCount(data.usedBytes, data.limitFormatted, !!opts.restart);
      } else {
        rollText(txt, data.usedFormatted + " / " + data.limitFormatted);
      }
      // title 说明这个数字的来源
      if (data.currentType === "s3") {
        var s3Tip = "S3 用量（" + (data.currentName || data.current) + "）：按对象列表累加" +
          (data.s3Objects ? "（" + data.s3Objects + " 个对象）" : "");
        if (data.cached) s3Tip += "；5 分钟内缓存";
        if (data.truncated) s3Tip += "；对象过多，统计已截断";
        if (data.warning) s3Tip += "；" + data.warning;
        txt.title = s3Tip;
      } else if (data.source === "cloudflare") {
        var tip = "Cloudflare R2 存储统计" + (data.asOf ? "（截至 " + formatDate(data.asOf) + "）" : "");
        tip += "；按小时聚合，可能与刚传入的文件有出入";
        if (data.objectCount) tip += "；对象 " + data.objectCount + " 个";
        if (data.cached) tip += "；5 分钟内缓存";
        txt.title = tip;
      } else if (data.warning) {
        txt.title = data.warning;
        console.warn("[storage] " + data.warning);
      } else {
        txt.title = "本地累计计数（未配置 CF_ACCOUNT_ID / CF_API_TOKEN / R2_BUCKET_NAME）";
      }
    })
    .catch(function() {});
}

// 存储源切换：源多于一个时显示；选择记在 localStorage。
// storageSrc 是「当前显示哪个源」——列表、搜索、详情、下载都带它。
var storageSrc = "r2";
try {
  var savedSrc = localStorage.getItem("storageSrc");
  if (savedSrc) storageSrc = String(savedSrc);
} catch (e) {}

// 给 URL 补上当前源（分享页/公开页由服务端按分享记录取源，不用带）
function withSrc(url) {
  if (!url) return url;
  var sep = url.indexOf("?") >= 0 ? "&" : "?";
  return url + sep + "src=" + encodeURIComponent(storageSrc);
}

function setStorageSource(id) {
  storageSrc = String(id || "r2");
  try { localStorage.setItem("storageSrc", storageSrc); } catch (e) {}
}

// 切「显示源」：客户端立刻生效（后续请求都带 ?src=），管理员再顺手把 viewSrc 持久化，
// 这样刷新页面 / WebDAV 也跟着同一个源。
function switchStorageSource(id) {
  setStorageSource(id);
  loadStorage({ restart: true });
  loadFiles(currentPrefix);
  fetch("/api/admin/settings/storage", {
    method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "set-view", id: id })
  }).then(function(r) {
    // 普通用户没有管理员权限：忽略即可，客户端状态已经切过了
    if (r.status === 200 && settingsCache) loadSettings();
  }).catch(function() {});
}

function renderStorageSources(sources, current) {
  var wrap = document.getElementById("storageSrcWrap");
  var sel = document.getElementById("storageSrcSel");
  if (!wrap || !sel) return;
  var list = sources || [];
  var multi = list.length > 1;
  wrap.classList.toggle("hidden", !multi);
  if (!multi) return;
  var sig = list.map(function(s) { return s.id + ":" + s.label + ":" + (s.usable === false ? "0" : "1"); }).join("|");
  if (sel.dataset.sig !== sig) {
    // 选项变了才重建；重建前把旧的自定义下拉壳摘掉，避免叠两层
    if (sel._nsel && sel._nsel.wrap && sel._nsel.wrap.parentNode) sel._nsel.wrap.parentNode.removeChild(sel._nsel.wrap);
    sel._nsel = null;
    sel.removeAttribute("data-nsel");
    sel.classList.remove("nsel-native");
    sel.innerHTML = "";
    for (var i = 0; i < list.length; i++) {
      var o = document.createElement("option");
      o.value = list[i].id;
      o.textContent = list[i].label + (list[i].usable === false ? "（不可用）" : "");
      sel.appendChild(o);
    }
    sel.dataset.sig = sig;
    if (!sel._srcBound) {
      sel._srcBound = true;
      // 自定义下拉选完会派发 change，这里统一收口
      sel.addEventListener("change", function() {
        switchStorageSource(this.value);
      });
    }
    enhanceSelects(wrap);
  }
  var want = current;
  var known = list.some(function(s) { return s.id === want; });
  if (!known) want = list[0].id;
  if (sel.value !== want) sel.value = want;
  syncNsel(sel);
}

// ===== 用量条：平时显示存储，上传时切成进度，结束后滚回去 =====
var barMode = "storage";
var uploadBatches = 0;

// 两行滚动换字：旧的一行上移出、新的一行从下面顶上来（容器裁切 + 滚动时边缘渐隐与轻微运动模糊）。
// 逻辑值存在 el._rollText：滚动中途再次调用（比如上传秒完，存储→上传→存储）时，
// 先把上一次没播完的动画落定再开始新的，否则会卡在中间那行字上。
function rollText(el, text) {
  if (!el) return;
  var cur = el.querySelector(".rt-cur");
  var next = el.querySelector(".rt-next");
  if (!cur || !next) { el.textContent = text; return; }
  var current = el._rollText === undefined ? cur.textContent : el._rollText;
  if (current === text) return;
  if (el._digitTimer) { clearTimeout(el._digitTimer); el._digitTimer = null; }
  el._digitActive = false;
  if (el._rollTimer) { clearTimeout(el._rollTimer); el._rollTimer = null; }
  // 归位：把可能残留的半个动画收掉
  el.classList.remove("rolling");
  cur.style.transition = "none";
  next.style.transition = "none";
  cur.style.transform = "";
  next.style.transform = "";
  cur.style.opacity = "";
  next.style.opacity = "";
  cur.style.filter = "";
  next.style.filter = "";
  next.textContent = "";
  el.style.width = "";
  cur.textContent = current;
  void el.offsetWidth;
  cur.style.transition = "";
  next.style.transition = "";
  el._rollText = text;
  if (reducedMotion()) { cur.textContent = text; return; }
  var w1 = cur.offsetWidth;
  next.textContent = text;
  var w2 = next.offsetWidth;
  el.style.width = Math.max(w1, w2) + "px";
  if (el.id === "storageLabel") el.classList.add("rolling");
  next.style.transform = "translateY(-100%)";
  cur.style.transform = "translateY(-100%)";
  el._rollTimer = setTimeout(function() {
    el._rollTimer = null;
    cur.textContent = text;
    cur.style.transition = "none";
    next.style.transition = "none";
    cur.style.transform = "";
    next.style.transform = "";
    cur.style.opacity = "";
    next.style.opacity = "";
    cur.style.filter = "";
    next.style.filter = "";
    next.textContent = "";
    el.style.width = "";
    void el.offsetWidth;
    cur.style.transition = "";
    next.style.transition = "";
    el.classList.remove("rolling");
  }, 270);
}

// 立刻落定一个 rolltext 的文案（不播动画），同时清掉可能残留的整字滚动/逐位滚动状态
function setRollTextInstant(txt, text) {
  if (!txt) return;
  if (txt._rollTimer) { clearTimeout(txt._rollTimer); txt._rollTimer = null; }
  if (txt._digitTimer) { clearTimeout(txt._digitTimer); txt._digitTimer = null; }
  txt._digitActive = false;
  var cur = txt.querySelector(".rt-cur");
  var next = txt.querySelector(".rt-next");
  if (cur && next) {
    cur.style.transition = "none";
    next.style.transition = "none";
    cur.style.transform = "";
    next.style.transform = "";
    cur.style.opacity = "";
    next.style.opacity = "";
    cur.style.filter = "";
    next.style.filter = "";
    next.textContent = "";
    cur.textContent = text;
    txt.style.width = "";
    txt._rollText = text;
    void txt.offsetWidth;
    cur.style.transition = "";
    next.style.transition = "";
  } else {
    txt.textContent = text;
  }
  txt.classList.remove("rolling");
}

// 百分比数字逐位滚动：从右往左（个位 → 十位 → 百位），每位滚完下一位才开始。
var DIGIT_ROLL_MS = 150;
var DIGIT_ROLL_GAP = 20;
function rollDigits(el, text) {
  if (!el) return;
  text = String(text);
  var cur = el.querySelector(".rt-cur");
  if (!cur) { el.textContent = text; return; }
  var prev = el._rollText === undefined ? cur.textContent : el._rollText;
  if (prev === text) return;
  if (el._rollTimer) { clearTimeout(el._rollTimer); el._rollTimer = null; }
  if (el._digitTimer) { clearTimeout(el._digitTimer); el._digitTimer = null; }
  var next = el.querySelector(".rt-next");
  if (next) { next.style.transition = "none"; next.style.transform = ""; next.textContent = ""; next.style.transition = ""; }
  cur.style.transition = "none";
  cur.style.transform = "";
  if (reducedMotion() || !/^[0-9]+$/.test(String(prev)) || !/^[0-9]+$/.test(text)) {
    el._digitActive = false;
    el.style.width = "";
    cur.style.transition = "";
    cur.textContent = text;
    el._rollText = text;
    return;
  }
  var oldStr = String(prev);
  var newStr = text;
  var n = Math.max(oldStr.length, newStr.length);
  while (oldStr.length < n) oldStr = "0" + oldStr;
  while (newStr.length < n) newStr = "0" + newStr;
  var w1 = el.offsetWidth;
  var html = "";
  var maxDelay = 0;
  for (var i = 0; i < n; i++) {
    var fromRight = n - 1 - i;
    if (oldStr.charAt(i) === newStr.charAt(i)) {
      html += '<span class="d-col">' + newStr.charAt(i) + '</span>';
    } else {
      var delay = fromRight * (DIGIT_ROLL_MS + DIGIT_ROLL_GAP);
      if (delay > maxDelay) maxDelay = delay;
      html += '<span class="d-col"><span class="d-old" style="transition-delay:' + delay + 'ms">' + oldStr.charAt(i) + '</span><span class="d-new" style="transition-delay:' + delay + 'ms">' + newStr.charAt(i) + '</span></span>';
    }
  }
  el.style.width = "";
  cur.innerHTML = html;
  el._digitActive = true;
  el._rollText = text;
  var w2 = el.offsetWidth;
  el.style.width = Math.max(w1, w2) + "px";
  void cur.offsetWidth;
  cur.style.transition = "";
  var olds = cur.querySelectorAll(".d-old");
  var news = cur.querySelectorAll(".d-new");
  for (var j = 0; j < olds.length; j++) {
    olds[j].style.transform = "translateY(-100%)";
    news[j].style.transform = "translateY(-100%)";
  }
  el._digitTimer = setTimeout(function() {
    el._digitTimer = null;
    el._digitActive = false;
    el.style.width = "";
    cur.textContent = text;
    el._rollText = text;
  }, maxDelay + DIGIT_ROLL_MS + 30);
}

function setUploadBarTitle(t) {
  var bar = document.getElementById("storageBar");
  if (bar) bar.title = t || "";
}

function setUploadPercent(pct) {
  if (barMode !== "upload") return;
  var fill = document.getElementById("storageBarFill");
  if (fill) fill.style.width = Math.max(0, Math.min(100, pct)) + "%";
  // 只滚数字：百分号是独立的固定元素，不跟着上下滑动
  rollDigits(document.getElementById("storageText"), String(Math.round(pct)));
}

function beginUploadBar() {
  uploadBatches++;
  var bar = document.getElementById("storageBar");
  if (bar) bar.classList.add("uploading");
  barMode = "upload";
  rollText(document.getElementById("storageLabel"), "上传");
  // 从「102.9 MB / 1.0 GB」直接切到「0」：先硬切掉旧文案，免得百分比被撑成存储用量那么宽
  setRollTextInstant(document.getElementById("storageText"), "0");
  var pct = document.getElementById("storagePct");
  if (pct) pct.classList.remove("hidden");
  setUploadPercent(0);
}

function endUploadBar() {
  uploadBatches = Math.max(0, uploadBatches - 1);
  if (uploadBatches > 0) return;
  var bar = document.getElementById("storageBar");
  if (bar) { bar.classList.remove("uploading"); bar.title = ""; }
  barMode = "storage";
  var pctEl = document.getElementById("storagePct");
  if (pctEl) pctEl.classList.add("hidden");
  rollText(document.getElementById("storageLabel"), "存储");
  loadStorage(true);   // 重新取用量：数字滚回去、条也重新跑到用量占比
}

// ===== 下载进度条（复用顶部存储条：同一套 rollText 滚字 + fill 过渡动画）=====
var downloadCount = 0;
// 超过这个大小不做内存缓冲（fetch 流式读完再存 Blob 会把标签页撑爆），交回浏览器原生下载
var DOWNLOAD_STREAM_MAX = 256 * 1024 * 1024;

function beginDownloadBar() {
  downloadCount++;
  var bar = document.getElementById("storageBar");
  if (bar) bar.classList.add("downloading");
  barMode = "download";
  rollText(document.getElementById("storageLabel"), "下载");
  // 从「102.9 MB / 1.0 GB」直接切到「0」：先硬切掉旧文案（同 beginUploadBar）
  setRollTextInstant(document.getElementById("storageText"), "0");
  var pct = document.getElementById("storagePct");
  if (pct) pct.classList.remove("hidden");
  setDownloadPercent(0);
}

function setDownloadPercent(pct) {
  if (barMode !== "download") return;
  var fill = document.getElementById("storageBarFill");
  if (fill) fill.style.width = Math.max(0, Math.min(100, pct)) + "%";
  rollDigits(document.getElementById("storageText"), String(Math.round(pct)));
}

function endDownloadBar() {
  downloadCount = Math.max(0, downloadCount - 1);
  if (downloadCount > 0) return;
  var bar = document.getElementById("storageBar");
  if (bar) { bar.classList.remove("downloading"); bar.title = ""; }
  barMode = "storage";
  var pctEl = document.getElementById("storagePct");
  if (pctEl) pctEl.classList.add("hidden");
  rollText(document.getElementById("storageLabel"), "存储");
  loadStorage(true);
}

// ===== 打包下载进度条：文案「存储」→「合并」；结束后回存储 =====
var mergeCount = 0;
function beginMergeBar() {
  mergeCount++;
  var bar = document.getElementById("storageBar");
  if (bar) bar.classList.add("merging");
  barMode = "merge";
  rollText(document.getElementById("storageLabel"), "合并");
  setRollTextInstant(document.getElementById("storageText"), "0");
  var pct = document.getElementById("storagePct");
  if (pct) pct.classList.remove("hidden");
  setMergePercent(0);
}
function setMergePercent(pct) {
  if (barMode !== "merge") return;
  var fill = document.getElementById("storageBarFill");
  if (fill) fill.style.width = Math.max(0, Math.min(100, pct)) + "%";
  rollDigits(document.getElementById("storageText"), String(Math.round(pct)));
}
function endMergeBar() {
  mergeCount = Math.max(0, mergeCount - 1);
  if (mergeCount > 0) return;
  var bar = document.getElementById("storageBar");
  if (bar) { bar.classList.remove("merging"); bar.title = ""; }
  barMode = "storage";
  var pctEl = document.getElementById("storagePct");
  if (pctEl) pctEl.classList.add("hidden");
  rollText(document.getElementById("storageLabel"), "存储");
  loadStorage(true);
}

// ===== 设备互传进度条：与顶部存储进度条共用（存储 → 传输 → 存储）=====
var transferBarCount = 0;
function beginTransferBar() {
  transferBarCount++;
  var bar = document.getElementById("storageBar");
  if (bar) { bar.classList.add("transferring"); bar.title = "设备互传进度"; bar.style.display = ""; }
  barMode = "transfer";
  rollText(document.getElementById("storageLabel"), "传输");
  setRollTextInstant(document.getElementById("storageText"), "0");
  var pct = document.getElementById("storagePct");
  if (pct) pct.classList.remove("hidden");
  setTransferPercent(0);
}
function setTransferPercent(pct) {
  if (barMode !== "transfer") return;
  var v = Math.max(0, Math.min(100, Number(pct) || 0));
  var fill = document.getElementById("storageBarFill");
  if (fill) fill.style.width = v + "%";
  rollDigits(document.getElementById("storageText"), String(Math.round(v)));
}
function endTransferBar() {
  transferBarCount = Math.max(0, transferBarCount - 1);
  if (transferBarCount > 0) return;
  var bar = document.getElementById("storageBar");
  if (bar) { bar.classList.remove("transferring"); bar.title = ""; }
  barMode = "storage";
  var pctEl = document.getElementById("storagePct");
  if (pctEl) pctEl.classList.add("hidden");
  rollText(document.getElementById("storageLabel"), "存储");
  if (currentUser) {
    loadStorage(true);   // 取回存储用量：数字滚回用量、进度条重新跑到用量占比
  } else {
    // 访客没有存储用量可恢复：回到中性占位，而不是残留传输百分比
    setRollTextInstant(document.getElementById("storageText"), "—");
    var fill = document.getElementById("storageBarFill");
    if (fill) fill.style.width = "0%";
  }
}

function saveDownloadBlob(blob, filename) {
  var u = URL.createObjectURL(blob);
  var a = document.createElement("a");
  a.href = u;
  a.download = filename || "download";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  setTimeout(function() {
    try { URL.revokeObjectURL(u); } catch (e) {}
    if (a.parentNode) a.parentNode.removeChild(a);
  }, 4000);
}

// File System Access API（Chrome / Edge）：边下边写盘，大文件不进内存、没有 256MB 上限
// 注意：showSaveFilePicker 必须在用户手势的同步调用栈里发起 → 由 downloadWithProgress 同步转进来
function downloadViaFilePicker(url, filename, total) {
  var picker;
  try { picker = window.showSaveFilePicker({ suggestedName: filename || "download" }); }
  catch (e) {
    if (e && e.name === "AbortError") return;
    showToast("无法打开保存对话框：" + ((e && e.message) || e), "error");
    return;
  }
  picker.then(function(fileHandle) {
    beginDownloadBar();
    var writable = null;
    var received = 0;
    var totalBytes = total > 0 ? total : 0;
    return fetch(url, { credentials: "same-origin" }).then(function(resp) {
      if (resp.status === 401) { handleLogout(); throw new Error("登录已过期"); }
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      if (!totalBytes) {
        var len = parseInt(resp.headers.get("Content-Length") || "0", 10);
        if (len > 0) totalBytes = len;
      }
      return fileHandle.createWritable().then(function(w) {
        writable = w;
        if (!resp.body || !resp.body.getReader) {
          return resp.arrayBuffer().then(function(buf) { received = buf.byteLength; return w.write(buf); });
        }
        var reader = resp.body.getReader();
        function pump() {
          return reader.read().then(function(r) {
            if (r.done) return;
            received += r.value.length;
            if (totalBytes > 0) setDownloadPercent(Math.min(100, received / totalBytes * 100));
            return w.write(r.value).then(pump);
          });
        }
        return pump();
      });
    }).then(function() {
      return writable ? writable.close() : null;
    }).then(function() {
      if (totalBytes > 0) setDownloadPercent(100);
      showToast("下载完成：" + filename, "success");
      endDownloadBar();
    }).catch(function(e) {
      if (writable) { try { writable.abort(); } catch (e2) {} }
      showToast("下载失败：" + ((e && e.message) || "网络错误"), "error");
      endDownloadBar();
    });
  }).catch(function(e) {
    if (e && e.name === "AbortError") return;   // 用户取消保存
    showToast("下载失败：" + ((e && e.message) || "无法保存文件"), "error");
  });
}

function downloadWithProgress(url, filename, total) {
  if (!window.fetch || !window.ReadableStream) { window.location.href = url; return; }
  if (typeof window.showSaveFilePicker === "function") { downloadViaFilePicker(url, filename, total); return; }
  beginDownloadBar();
  var chunks = [];
  var received = 0;
  var totalBytes = total > 0 ? total : 0;
  fetch(url, { credentials: "same-origin" })
    .then(function(resp) {
      if (resp.status === 401) { handleLogout(); throw new Error("登录已过期"); }
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      if (!totalBytes) {
        var len = parseInt(resp.headers.get("Content-Length") || "0", 10);
        if (len > 0) totalBytes = len;
      }
      if (!resp.body || !resp.body.getReader) return resp.blob();
      var reader = resp.body.getReader();
      function pump() {
        return reader.read().then(function(r) {
          if (r.done) return new Blob(chunks);
          chunks.push(r.value);
          received += r.value.length;
          if (totalBytes > 0) setDownloadPercent(Math.min(100, received / totalBytes * 100));
          return pump();
        });
      }
      return pump();
    })
    .then(function(blob) {
      if (totalBytes > 0) setDownloadPercent(100);
      saveDownloadBlob(blob, filename);
      showToast("下载完成：" + filename, "success");
      endDownloadBar();
    })
    .catch(function(e) {
      showToast("下载失败：" + (e && e.message ? e.message : "网络错误"), "error");
      endDownloadBar();
    });
}

// 全局捕获阶段拦截所有指向 /api/ 的 <a download>：改成 fetch 流式读 + 进度条
document.addEventListener("click", function(e) {
  if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
  var a = e.target && e.target.closest ? e.target.closest("a[download]") : null;
  if (!a) return;
  var href = a.getAttribute("href") || "";
  if (href.indexOf("/api/") !== 0) return;
  var size = parseInt(a.getAttribute("data-size") || "0", 10) || 0;
  var canPicker = typeof window.showSaveFilePicker === "function";
  // 没有 File System Access API 的浏览器：超过 256MB 不拦，交回原生下载（避免内存缓冲）
  if (size > DOWNLOAD_STREAM_MAX && !canPicker) return;
  e.preventDefault();
  e.stopPropagation();
  var name = a.getAttribute("download") || a.getAttribute("data-name") || "";
  if (!name) {
    try { name = decodeURIComponent(href.split("?")[0].split("/").pop()); } catch (e2) { name = "download"; }
  }
  downloadWithProgress(href, name, size);
}, true);

function uploadFiles(fileList, uploadPrefix) {
  if (barMode === "merge") { showToast("正在打包下载，请稍后再上传", "info"); return; }
  var dest = uploadPrefix === undefined ? currentPrefix : uploadPrefix;
  var THRESHOLD = 95 * 1024 * 1024;
  // 单次 /api/upload 请求里所有小文件的总字节上限：留出 multipart 开销余量，避开 Workers 约 100MB 的请求体上限
  var SMALL_BATCH_BYTES = 80 * 1024 * 1024;
  var batches = [], cur = [], curBytes = 0, large = [];
  for (var i = 0; i < fileList.length; i++) {
    var f = fileList[i];
    var size = (f && f.size) || 0;
    if (size >= THRESHOLD) { large.push(f); continue; }
    if (cur.length > 0 && curBytes + size > SMALL_BATCH_BYTES) { batches.push(cur); cur = []; curBytes = 0; }
    // 80–95MB 的单文件即使独自一批也逼近请求体上限 → 也交给分片上传
    if (cur.length === 0 && size > SMALL_BATCH_BYTES) { large.push(f); continue; }
    cur.push(f);
    curBytes += size;
  }
  if (cur.length > 0) batches.push(cur);
  if (batches.length > 0) uploadSmallBatches(batches, dest);
  if (large.length > 0) uploadLargeFiles(large, 0, dest);
}

// 小文件按批串行上传：每批一个 FormData，进度条按总字节（已传完批次 + 当前批）推进，全部结束只刷新一次列表与用量
function uploadSmallBatches(batches, prefix) {
  var totalFiles = 0, totalBytes = 0;
  for (var b = 0; b < batches.length; b++) {
    totalFiles += batches[b].length;
    for (var k = 0; k < batches[b].length; k++) totalBytes += (batches[b][k].size || 0);
  }
  var uploadedFiles = 0, uploadedBytes = 0, done = false;
  beginUploadBar();
  setUploadBarTitle("正在上传 " + totalFiles + " 个文件" + (batches.length > 1 ? "（分 " + batches.length + " 批）" : ""));
  var finish = function(ok, errMsg) {
    if (done) return;
    done = true;
    if (uploadedFiles > 0) { loadFiles(currentPrefix); loadStorage(); }
    if (ok) showToast("已上传 " + uploadedFiles + " 个文件", "success");
    else showToast("上传失败: " + (errMsg || "未知错误"), "error");
    endUploadBar();
  };
  var sendNext = function(bi) {
    if (done) return;
    if (bi >= batches.length) { finish(true); return; }
    var batch = batches[bi];
    var batchBytes = 0;
    var formData = new FormData();
    for (var i = 0; i < batch.length; i++) { formData.append("file", batch[i]); batchBytes += (batch[i].size || 0); }
    if (prefix) formData.append("prefix", prefix);
    formData.append("src", storageSrc);   // 上传到主页当前显示的那个存储源
    var xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/upload");
    xhr.withCredentials = true;
    xhr.upload.addEventListener("progress", function(e) {
      if (e.lengthComputable && totalBytes > 0) {
        setUploadPercent(Math.round((uploadedBytes + e.loaded) / totalBytes * 100));
      }
    });
    xhr.addEventListener("load", function() {
      if (done) return;
      try {
        if (xhr.status === 401) { handleLogout(); finish(false, "登录已过期"); return; }
        var data = JSON.parse(xhr.responseText);
        if (data && data.success) {
          uploadedFiles += (data.uploaded || []).length;
          uploadedBytes += batchBytes;
          setUploadPercent(totalBytes > 0 ? Math.round(uploadedBytes / totalBytes * 100) : 100);
          sendNext(bi + 1);
        } else {
          finish(false, (data && data.error) || "未知错误");
        }
      } catch (err) {
        finish(false, err.message || "响应异常");
      }
    });
    xhr.addEventListener("error", function() { if (!done) finish(false, "网络错误"); });
    xhr.send(formData);
  };
  sendNext(0);
}
  `);

  // 大文件分片上传（≥25MB）：每片 50MB，绕过 Workers 100MB 请求体限制
  js += block(String.raw`
function uploadLargeFiles(list, idx, prefix) {
  if (idx === 0) beginUploadBar();
  if (idx >= list.length) { endUploadBar(); return; }
  var file = list[idx];
  setUploadBarTitle("正在上传 " + file.name + "（" + (idx + 1) + "/" + list.length + "）");
  setUploadPercent(0);
  uploadFileMultipart(file, prefix).then(function() {
    loadFiles(currentPrefix);
    uploadLargeFiles(list, idx + 1, prefix);
  }).catch(function() {
    // 失败原因由 uploadFileMultipart 统一提示（那里知道是不是网络问题、能不能续传）
    endUploadBar();
  });
}

// ===== 断点续传 =====
// 分片记录（uploadId + 已传片号）存在 localStorage，键里带 name/size/lastModified，
// 所以「重新选择同一个文件」就能接着传；命中时先问服务端已经收下哪些片。
var MPU_PREFIX = "mpu:";

function mpuKeyOf(file, prefix) {
  return MPU_PREFIX + (prefix || "") + "|" + file.name + "|" + file.size + "|" + (file.lastModified || 0) + "|" + storageSrc;
}
function mpuRead(k) { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch (e) { return null; } }
function mpuWrite(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
function mpuClear(k) { try { localStorage.removeItem(k); } catch (e) {} }

function pendingMpuRecords() {
  var out = [];
  try {
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (k && k.indexOf(MPU_PREFIX) === 0) out.push(k);
    }
  } catch (e) {}
  return out;
}

// 单片失败自动重试：300ms → 900ms → 2.7s
function retryAsync(fn, times) {
  var attempt = 0;
  function run() {
    return fn().catch(function (err) {
      attempt++;
      if (attempt >= times) throw err;
      return new Promise(function (r) { setTimeout(r, 300 * Math.pow(3, attempt - 1)); }).then(run);
    });
  }
  return run();
}

function uploadFileMultipart(file, prefix) {
  var CHUNK = 50 * 1024 * 1024;
  var total = Math.ceil(file.size / CHUNK);
  var recKey = mpuKeyOf(file, prefix);
  var state = null;

  function startFresh() {
    return apiFetch("/api/upload/multipart/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: file.name, prefix: prefix || "", contentType: file.type || "application/octet-stream", src: storageSrc })
    }).then(function (r) { return r.json(); }).then(function (data) {
      if (!data.success) throw new Error(data.error || "初始化失败");
      state = { key: data.key, uploadId: data.uploadId, done: {} };
      mpuWrite(recKey, { key: state.key, uploadId: state.uploadId, size: file.size, at: Date.now() });
    });
  }

  function resumeExisting() {
    var rec = mpuRead(recKey);
    if (!rec || !rec.uploadId) return Promise.resolve(false);
    return apiFetch("/api/upload/multipart/status?uploadId=" + encodeURIComponent(rec.uploadId))
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (res) {
        if (!res.ok || !res.d.success) throw new Error("gone");
        state = { key: res.d.key || rec.key, uploadId: rec.uploadId, done: {} };
        (res.d.parts || []).forEach(function (p) { state.done[p.partNumber] = p.etag; });
        var have = Object.keys(state.done).length;
        if (have > 0) showToast("继续上传 " + file.name + "：已传 " + have + "/" + total + " 片", "info");
        return have > 0;
      })
      .catch(function () { mpuClear(recKey); return false; });
  }

  function sendPart(n) {
    var start = (n - 1) * CHUNK;
    var end = Math.min(start + CHUNK, file.size);
    var chunk = file.slice(start, end);
    var chunkUrl = "/api/upload/multipart/part?key=" + encodeURIComponent(state.key) + "&uploadId=" + encodeURIComponent(state.uploadId) + "&partNumber=" + n;
    setUploadBarTitle("正在上传 " + file.name + "（第 " + n + "/" + total + " 片）");
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open("POST", chunkUrl);
      xhr.withCredentials = true;
      xhr.upload.addEventListener("progress", function (e) {
        if (!e.lengthComputable) return;
        setUploadPercent((((n - 1) + e.loaded / e.total) / total) * 100);
      });
      xhr.onload = function () {
        try {
          if (xhr.status === 401) { handleLogout(); reject(new Error("未登录")); return; }
          var partData = JSON.parse(xhr.responseText);
          if (!partData.success) { reject(new Error(partData.error || "分片上传失败")); return; }
          state.done[partData.partNumber] = partData.etag;
          resolve();
        } catch (e) { reject(e); }
      };
      xhr.onerror = function () { reject(new Error("网络错误")); };
      xhr.send(chunk);
    });
  }

  function uploadMissing() {
    var order = [];
    for (var i = 1; i <= total; i++) if (!state.done[i]) order.push(i);
    var idx = 0;
    function next() {
      if (idx >= order.length) return Promise.resolve();
      var n = order[idx++];
      return retryAsync(function () { return sendPart(n); }, 3).then(next);
    }
    return next();
  }

  function finish() {
    var parts = [];
    for (var i = 1; i <= total; i++) if (state.done[i]) parts.push({ partNumber: i, etag: state.done[i] });
    return apiFetch("/api/upload/multipart/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: state.key, uploadId: state.uploadId, parts: parts })
    }).then(function (r) { return r.json(); }).then(function (data) {
      if (!data.success) throw new Error(data.error || "完成失败");
      mpuClear(recKey);
    });
  }

  return resumeExisting().then(function (resumed) {
    if (!resumed) return startFresh();
  }).then(uploadMissing).then(finish).catch(function (err) {
    // 中断时保留 localStorage 记录，下次选同一个文件能接着传
    var msg = (err && err.message) || "上传失败";
    showToast("上传中断：" + escapeHtml(msg) + "，重新选择同一文件可续传", "error");
    throw err;
  });
}

// 页面加载后提醒还有未完成的上传（File 对象拿不到，只能等用户重新选同一个文件）
setTimeout(function () {
  try {
    if (typeof currentUser === "undefined" || !currentUser) return;
    var pend = pendingMpuRecords();
    if (pend.length) showToast("有 " + pend.length + " 个未完成的上传，重新选择同一文件即可续传", "info");
  } catch (e) {}
}, 2500);

  `);

  js += block(String.raw`
function deleteFile(key, isFolder) {
  if (!canDelete(findItem(key), isFolder)) { showToast("没有删除权限", "error"); return; }
  var msg = isFolder
    ? "确定要删除整个文件夹及其所有内容吗？此操作不可撤销。"
    : "确定要删除 “" + key.split("/").pop() + "” 吗？此操作不可撤销。";
  document.getElementById("deleteModalMsg").textContent = msg;
  openModalOverlay(document.getElementById("deleteModal"));
  document.getElementById("deleteConfirmBtn").onclick = function() {
    hideDeleteModal();
    apiFetch("/api/file/" + encodeURIComponent(key), { method: "DELETE" })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (data.success) {
          showToast("已删除", "success");
          loadFiles(currentPrefix);
          loadStorage();
        } else {
          showToast("删除失败: " + (data.error || "未知错误"), "error");
        }
      })
      .catch(function(err) {
        showToast("删除失败: " + err.message, "error");
      });
  };
}
  `);

  js += block(String.raw`
function createFolder() {
  var input = document.getElementById("newFolderInput");
  var name = input.value.trim();
  if (!name) { showToast("请输入文件夹名称", "error"); return; }
  if (/[\\/\\\\:*?"<>|]/.test(name)) { showToast("文件夹名称包含非法字符", "error"); return; }
  `);

  js += block(String.raw`
  hideNewFolderModal();
  apiFetch("/api/mkdir", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: name, prefix: currentPrefix, src: storageSrc })
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.success) {
        showToast("文件夹已创建", "success");
        loadFiles(currentPrefix);
      } else {
        showToast("创建失败: " + (data.error || "未知错误"), "error");
      }
    })
    .catch(function(err) {
      showToast("创建失败: " + err.message, "error");
    });
}
  `);

  // ===== Rename / Move =====
  js += block(String.raw`
function findItem(key) {
  for (var i = 0; i < currentFiles.length; i++) { if (currentFiles[i].key === key) return currentFiles[i]; }
  return null;
}
  `);

  js += block(String.raw`
function canModify(item) {
  if (!item) return false;
  if (currentRole === "admin") return true;
  return item.type === "file" && item.owner === currentUser;
}
  `);

  js += block(String.raw`
function canDelete(item, isFolder) {
  if (currentRole === "admin") return true;
  return !isFolder && item && item.owner === currentUser;
}
  `);

  js += block(String.raw`
function baseNameOf(key, isFolder) {
  var k = isFolder ? key.replace(/\/$/, "") : key;
  return k.split("/").pop();
}
  `);

  js += block(String.raw`
function parentOf(key, isFolder) {
  var k = isFolder ? key.replace(/\/$/, "") : key;
  var idx = k.lastIndexOf("/");
  return idx === -1 ? "" : k.slice(0, idx + 1);
}
  `);

  js += block(String.raw`
function showRenameModal(key, isFolder, mode) {
  renameTarget = { key: key, isFolder: isFolder, mode: mode };
  var title = document.getElementById("renameModalTitle");
  var hint = document.getElementById("renameModalHint");
  var input = document.getElementById("renameInput");
  if (mode === "rename") {
    title.textContent = isFolder ? "重命名文件夹" : "重命名文件";
    hint.textContent = key;
    input.value = baseNameOf(key, isFolder);
    input.placeholder = "新名称";
  } else {
    title.textContent = isFolder ? "移动文件夹" : "移动文件";
    hint.textContent = key + " → 输入目标目录（留空 = 根目录）";
    input.value = parentOf(key, isFolder);
    input.placeholder = "例如 docs/2026/ 或留空";
  }
  openModalOverlay(document.getElementById("renameModal"));
  setTimeout(function() { input.focus(); input.select(); }, 100);
}
  `);

  js += block(String.raw`
function hideRenameModal() {
  renameTarget = null;
  closeModalOverlay(document.getElementById("renameModal"));
}

var moveTarget = null;
var movePickerPath = "";

function openMoveDialog(key, isFolder) {
  moveTarget = { key: key, isFolder: isFolder };
  movePickerPath = currentPrefix || "";
  openModalOverlay(document.getElementById("moveModal"));
  loadMoveFolders();
}

function hideMoveDialog() {
  moveTarget = null;
  closeModalOverlay(document.getElementById("moveModal"));
}

// 文件夹不能移进自己或自己的子目录
function movePathBlocked(path) {
  if (!moveTarget || !moveTarget.isFolder) return false;
  var src = moveTarget.key;
  return path === src || path.indexOf(src) === 0;
}

function renderMovePath() {
  var parts = movePickerPath.split("/").filter(function(x) { return x; });
  var html = '<a href="#" data-jump="">我的文件</a>';
  var acc = "";
  for (var i = 0; i < parts.length; i++) {
    acc += parts[i] + "/";
    html += '<span class="sep">/</span><a href="#" data-jump="' + escapeAttr(acc) + '"' +
      (i === parts.length - 1 ? ' class="current"' : "") + '>' + escapeHtml(parts[i]) + '</a>';
  }
  document.getElementById("movePath").innerHTML = html;
}

function loadMoveFolders() {
  renderMovePath();
  var list = document.getElementById("moveFolderList");
  if (movePathBlocked(movePickerPath)) showToast("不能移动到自身或其内部", "info");
  list.innerHTML = '<div class="move-empty">加载中…</div>';
  var prefix = movePickerPath;
  apiFetch("/api/files?prefix=" + encodeURIComponent(prefix) + "&limit=500")
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (prefix !== movePickerPath) return;
      var folders = data.folders || [];
      if (!folders.length) {
        list.innerHTML = '<div class="move-empty">这里没有子文件夹</div>';
        return;
      }
      var html = "";
      for (var i = 0; i < folders.length; i++) {
        var f = folders[i];
        var blocked = movePathBlocked(f.key);
        html += '<button class="move-folder" data-path="' + escapeAttr(f.key) + '"' +
          (blocked ? ' disabled title="不能移动到自身内部"' : '') + '>' +
          '<span class="icon">' + getFolderIcon(18) + '</span>' +
          '<span>' + escapeHtml(f.name) + '</span></button>';
      }
      list.innerHTML = html;
    })
    .catch(function(e) {
      list.innerHTML = '<div class="move-empty">加载失败：' + escapeHtml(e.message) + '</div>';
    });
}

function confirmMove() {
  if (!moveTarget) return;
  if (movePathBlocked(movePickerPath)) { showToast("不能移动到自身或其内部", "info"); return; }
  var t = moveTarget;
  var newKey = movePickerPath + baseNameOf(t.key, t.isFolder) + (t.isFolder ? "/" : "");
  if (newKey === t.key) { showToast("已经在这个目录里了", "info"); return; }
  hideMoveDialog();
  callMove(t.key, newKey, t.isFolder, 0);
}

// ===== 跨源投递（管理员）：服务端直接复制 / 移动，不经过本机 =====
var deliverState = null;

function hideDeliverDialog() {
  deliverState = null;
  closeModalOverlay(document.getElementById("deliverModal"));
}

function openDeliverDialog(key, fromSrc) {
  if (currentRole !== "admin") return;
  if (!key) return;
  if (key.slice(-1) === "/") { showToast("跨源投递目前只支持单个文件", "info"); return; }
  fetch("/api/admin/settings", { credentials: "same-origin", cache: "no-store" })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (!data || !data.storage) throw new Error("读取存储源失败");
      settingsCache = data;
      storageSettings = data.storage;
      var sources = data.storage.sources || [];
      var fromId = fromSrc || storageSrc;
      var fromS = null, opts = [];
      for (var i = 0; i < sources.length; i++) {
        if (sources[i].id === fromId) fromS = sources[i];
        else if (sources[i].usable !== false) opts.push(sources[i]);
      }
      if (!fromS) { showToast("找不到来源存储源，请刷新列表后重试", "error"); return; }
      if (!opts.length) { showToast("没有其他可用的存储源，请先在设置里添加", "info"); return; }
      deliverState = { key: key, from: fromId };
      document.getElementById("deliverFileName").textContent = key;
      document.getElementById("deliverFromName").textContent = fromS.name || fromId;
      var slot = document.getElementById("deliverTargetSlot");
      var html = '<select id="deliverTo" aria-label="目标存储源">';
      for (var j = 0; j < opts.length; j++) {
        html += '<option value="' + escapeAttr(opts[j].id) + '">' + escapeHtml(opts[j].name || opts[j].id) + '</option>';
      }
      html += '</select>';
      slot.innerHTML = html;
      enhanceSelects(slot);
      document.getElementById("deliverKeep").checked = true;
      var btn = document.getElementById("deliverConfirmBtn");
      btn.disabled = false;
      btn.textContent = "开始投递";
      openModalOverlay(document.getElementById("deliverModal"));
    })
    .catch(function(e) { showToast((e && e.message) || "读取存储源失败", "error"); });
}

function confirmDeliverFile() {
  if (!deliverState) return;
  var sel = document.getElementById("deliverTo");
  var to = sel ? sel.value : "";
  if (!to) { showToast("请选择目标存储源", "error"); return; }
  var keep = document.getElementById("deliverKeep").checked;
  var btn = document.getElementById("deliverConfirmBtn");
  var state = deliverState;
  btn.disabled = true;
  btn.textContent = "投递中…";
  var targetName = to;
  var sources = (settingsCache && settingsCache.storage && settingsCache.storage.sources) || [];
  for (var i = 0; i < sources.length; i++) if (sources[i].id === to) targetName = sources[i].name || to;
  apiFetch("/api/file/deliver", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: state.key, from: state.from, to: to, move: !keep })
  })
    .then(function(r) { return r.json().then(function(d) { return { status: r.status, data: d }; }); })
    .then(function(res) {
      if (res.status !== 200 || !res.data.success) throw new Error((res.data && res.data.error) || "投递失败");
      hideDeliverDialog();
      showToast((keep ? "已投递到 " : "已移动到 ") + targetName, "success");
      loadFiles(currentPrefix);
      loadStorage({ fresh: true, restart: true });
      var adminModal = document.getElementById("adminModal");
      if (adminModal && adminModal.style.display !== "none") loadSettings();
    })
    .catch(function(e) {
      btn.disabled = false;
      btn.textContent = "开始投递";
      showToast((e && e.message) || "投递失败", "error");
    });
}
  `);

  js += block(String.raw`
function confirmRename() {
  if (!renameTarget) return;
  var t = renameTarget;
  var val = document.getElementById("renameInput").value.trim();
  var newKey;
  if (t.mode === "rename") {
    if (!val) { showToast("请输入新名称", "error"); return; }
    if (/[\\/:*?"<>|]/.test(val)) { showToast("名称包含非法字符", "error"); return; }
    newKey = parentOf(t.key, t.isFolder) + val + (t.isFolder ? "/" : "");
  } else {
    var dest = val.replace(/^\/+/, "");
    if (/[\\:*?"<>|]/.test(dest)) { showToast("路径包含非法字符", "error"); return; }
    if (dest && !/\/$/.test(dest)) dest += "/";
    newKey = dest + baseNameOf(t.key, t.isFolder) + (t.isFolder ? "/" : "");
  }
  if (newKey === t.key) { hideRenameModal(); return; }
  var oldKey = t.key; var isFolder = t.isFolder;
  hideRenameModal();
  callMove(oldKey, newKey, isFolder, 0);
}
  `);

  js += block(String.raw`
function callMove(oldKey, newKey, isFolder, movedCount) {
  apiFetch("/api/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ oldKey: oldKey, newKey: newKey, cont: movedCount > 0 })
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (!data.success) { showToast("操作失败: " + (data.error || "未知错误"), "error"); return; }
      var total = movedCount + (data.moved || 0);
      if (data.done === false) {
        showToast("移动中... 已完成 " + total + " 个对象", "info");
        callMove(oldKey, newKey, isFolder, total);
      } else {
        showToast(isFolder ? "文件夹已移动（" + total + " 个对象）" : "完成", "success");
        loadFiles(currentPrefix);
      }
    })
    .catch(function(err) { showToast("操作失败: " + err.message, "error"); });
}
  `);

  // ===== Rendering =====
  js += block(String.raw`
function renderBreadcrumb(prefix) {
  var bc = document.getElementById("breadcrumb");
  var html = '<a href="#" class="bc-link" data-prefix="">' + getFolderIcon(14) + '根目录</a>';
  if (prefix) {
    var parts = prefix.replace(/\/$/, "").split("/");
    var built = "";
    for (var i = 0; i < parts.length; i++) {
      built += parts[i] + "/";
      html += ' <span class="sep">/</span> ';
      if (i === parts.length - 1) {
        html += '<span class="current">' + escapeHtml(parts[i]) + '</span>';
      } else {
        html += '<a href="#" class="bc-link" data-prefix="' + escapeAttr(built) + '">' + escapeHtml(parts[i]) + '</a>';
      }
    }
  }
  bc.innerHTML = html;
}
  `);

  js += block(String.raw`
// 表头吸顶：位置要落在「面包屑 + 工具栏 + 用量条」这条 sticky 区域的下方，
// 而这块高度会随窗口宽度换行、用量条出现与否变化，所以运行时量出来写进 CSS 变量。
function syncStickyOffset() {
  var ts = document.querySelector(".topstack");
  var h = ts ? ts.offsetHeight : 0;
  document.documentElement.style.setProperty("--topstack-h", h + "px");
}
window.addEventListener("resize", syncStickyOffset);
if (window.ResizeObserver) {
  var _tsObs = new ResizeObserver(syncStickyOffset);
  window.addEventListener("load", function() {
    var ts = document.querySelector(".topstack");
    if (ts) _tsObs.observe(ts);
    syncStickyOffset();
  });
}

// ===== 首页多选 / 批量 ZIP 打包 =====
function fileZipMetaFromRow(row) {
  var key = row.getAttribute("data-key") || "";
  var name = row.getAttribute("data-name") || key.split("/").pop() || "download";
  return {
    key: key, name: name,
    size: Number(row.getAttribute("data-size")) || 0,
    src: row.getAttribute("data-src") || storageSrc,
    zipPath: searchActive ? key : name
  };
}
function syncFileSelectionUI() {
  var main = document.getElementById("mainContent");
  var n = Object.keys(zipSelectedFiles).length;
  if (main) {
    var rows = main.querySelectorAll(".file-row");
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      if (row.getAttribute("data-type") !== "file") continue;
      var on = !!zipSelectedFiles[row.getAttribute("data-key")];
      row.classList.toggle("selected", on);
      var cb = row.querySelector(".file-select-cb");
      if (cb) { cb.checked = on; cb.disabled = zipBusy; }
    }
  }
  var btn = document.getElementById("zipDownloadBtn");
  var label = document.getElementById("zipBtnLabel");
  if (btn) {
    btn.disabled = n === 0 || zipBusy;
    btn.title = zipBusy ? "正在打包…" : (n ? "打包下载已选的 " + n + " 个文件" : "先勾选要打包的文件");
  }
  if (label) label.textContent = zipBusy ? "正在打包…" : (n ? "打包下载（" + n + "）" : "打包下载");
  var allBtn = document.getElementById("selectAllFilesBtn");
  if (allBtn) {
    var boxes = main ? main.querySelectorAll(".file-select-cb") : [];
    var allOn = boxes.length > 0;
    for (var j = 0; j < boxes.length; j++) if (!boxes[j].checked) { allOn = false; break; }
    allBtn.disabled = zipBusy || !boxes.length;
    allBtn.textContent = allOn ? "取消全选" : "全选";
    allBtn.title = allOn ? "取消选择当前列表中的全部文件" : "选择当前列表中的全部文件";
  }
}
function clearFileSelection() {
  zipSelectedFiles = {};
  syncFileSelectionUI();
}
function toggleSelectAllFiles() {
  if (zipBusy) return;
  var main = document.getElementById("mainContent");
  if (!main) return;
  var rows = main.querySelectorAll(".file-row");
  var allOn = true, files = [];
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].getAttribute("data-type") !== "file") continue;
    files.push(rows[i]);
    if (!zipSelectedFiles[rows[i].getAttribute("data-key")]) allOn = false;
  }
  if (!files.length) return;
  zipSelectedFiles = {};
  if (!allOn) {
    for (var j = 0; j < files.length; j++) {
      var m = fileZipMetaFromRow(files[j]);
      zipSelectedFiles[m.key] = m;
    }
  }
  syncFileSelectionUI();
}
function zipStampNow() {
  var d = new Date();
  function p(n) { return (n < 10 ? "0" : "") + n; }
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}
function zipSelectedFilesDownload() {
  if (zipBusy) return;
  if (barMode !== "storage") { showToast("有传输正在进行，请稍后再打包", "info"); return; }
  var keys = Object.keys(zipSelectedFiles);
  if (!keys.length) { showToast("请先勾选要打包的文件", "info"); return; }
  var items = keys.map(function(k) { return zipSelectedFiles[k]; });
  zipBusy = true;
  syncFileSelectionUI();
  beginMergeBar();
  var totalBytes = 0;
  for (var i = 0; i < items.length; i++) totalBytes += Number(items[i].size) || 0;
  var doneBytes = 0, doneFiles = 0;
  var pctNow = function() {
    var p;
    if (totalBytes > 0) p = Math.min(85, doneBytes / totalBytes * 85);
    else p = items.length ? (doneFiles / items.length * 85) : 85;
    setMergePercent(p);
  };
  loadScriptOnce(PREVIEW_LIBS.docx[0]).then(function() {
    if (!window.JSZip) throw new Error("JSZip 未加载");
    return window.JSZip;
  }).then(function(JSZip) {
    var zip = new JSZip();
    var chain = Promise.resolve();
    items.forEach(function(item) {
      chain = chain.then(function() {
        var url = "/api/file/" + encodeURIComponent(item.key) + "?src=" + encodeURIComponent(item.src || storageSrc);
        return apiFetch(url).then(function(r) {
          if (!r.ok) throw new Error("读取 " + item.name + " 失败（HTTP " + r.status + "）");
          if (!r.body || !r.body.getReader) {
            return r.arrayBuffer().then(function(buf) {
              doneBytes += buf.byteLength; doneFiles++;
              zip.file(item.zipPath || item.name, buf);
              pctNow();
            });
          }
          var reader = r.body.getReader();
          var chunks = [], got = 0;
          function pump() {
            return reader.read().then(function(res) {
              if (res.done) {
                var out = new Uint8Array(got), off = 0;
                for (var c = 0; c < chunks.length; c++) { out.set(chunks[c], off); off += chunks[c].length; }
                zip.file(item.zipPath || item.name, out);
                doneFiles++; pctNow();
                return;
              }
              chunks.push(res.value); got += res.value.length; doneBytes += res.value.length;
              pctNow();
              return pump();
            });
          }
          return pump();
        });
      });
    });
    return chain.then(function() {
      return zip.generateAsync({ type: "blob", compression: "STORE" }, function(meta) {
        setMergePercent(85 + (Number(meta.percent) || 0) * 0.15);
      });
    });
  }).then(function(blob) {
    setMergePercent(100);
    var base = currentPrefix ? currentPrefix.replace(/\/$/, "").split("/").pop() : "Fireank-Files";
    saveDownloadBlob(blob, (base || "Fireank-Files") + "-" + zipStampNow() + ".zip");
    showToast("已打包 " + items.length + " 个文件", "success");
    endMergeBar();
  }).catch(function(err) {
    showToast("打包失败：" + ((err && err.message) || "网络错误"), "error");
    endMergeBar();
  }).then(function() {
    zipBusy = false;
    syncFileSelectionUI();
  });
}

// ===== 文件夹上传：选择页 + 目录树勾选 =====
function openFolderUploadPicker(fileList) {
  var raw = [];
  for (var i = 0; i < fileList.length; i++) raw.push(fileList[i]);
  if (!raw.length) { showToast("所选文件夹里没有可上传的文件", "info"); return; }
  var files = [], dirSet = {};
  for (var j = 0; j < raw.length; j++) {
    var f = raw[j];
    var rel = String(f.webkitRelativePath || f.name || "").replace(/^\/+/, "");
    if (!rel) continue;
    var parts = rel.split("/"), safe = [];
    for (var p = 0; p < parts.length; p++) {
      if (parts[p] && parts[p] !== "." && parts[p] !== "..") safe.push(parts[p]);
    }
    if (!safe.length) continue;
    var r = safe.join("/"), dir = "";
    if (safe.length > 1) {
      for (var d = 1; d < safe.length; d++) dirSet[safe.slice(0, d).join("/")] = true;
      dir = safe.slice(0, safe.length - 1).join("/");
    }
    files.push({ file: f, rel: r, name: safe[safe.length - 1], dir: dir, size: f.size || 0 });
  }
  if (!files.length) { showToast("所选文件夹里没有可上传的文件", "info"); return; }
  var dirs = Object.keys(dirSet).sort(function(a, b) {
    return a.split("/").length - b.split("/").length || a.localeCompare(b);
  });
  showFolderUploadPicker(files, dirs);
}
function showFolderUploadPicker(files, dirs) {
  folderUploadState = { files: files, dirs: dirs, selFiles: {}, selDirs: {}, destPrefix: currentPrefix };
  renderFolderUploadPicker();
  openModalOverlay(document.getElementById("folderUploadModal"));
}
// 桌面 Chrome / Edge 的目录选择器能遍历空文件夹（webkitdirectory 的 FileList 看不到空目录）
function walkDirectoryHandle(handle, relPath, outFiles, outDirs) {
  outDirs.push(relPath);
  var iter = handle.values();
  function next() {
    return iter.next().then(function(res) {
      if (res.done) return;
      var child = res.value;
      var childPath = relPath + "/" + child.name;
      if (child.kind === "directory") return walkDirectoryHandle(child, childPath, outFiles, outDirs).then(next);
      if (child.kind === "file") {
        return child.getFile().then(function(file) {
          var parts = childPath.split("/");
          outFiles.push({
            file: file, rel: childPath, name: parts[parts.length - 1],
            dir: parts.slice(0, parts.length - 1).join("/"), size: file.size || 0
          });
          return next();
        });
      }
      return next();
    });
  }
  return next();
}
function chooseFolderUpload() {
  if (typeof window.showDirectoryPicker === "function") {
    window.showDirectoryPicker().then(function(handle) {
      var files = [], dirs = [];
      return walkDirectoryHandle(handle, handle.name, files, dirs).then(function() {
        showFolderUploadPicker(files, dirs);
      });
    }).catch(function(err) {
      if (err && err.name === "AbortError") return;
      showToast("读取文件夹失败：" + ((err && err.message) || err), "error");
    });
    return;
  }
  var inp = document.getElementById("folderInput");
  if (inp) inp.click();
}
function renderFolderUploadPicker() {
  var st = folderUploadState;
  if (!st) return;
  var dest = document.getElementById("folderUploadDest");
  if (dest) dest.textContent = "上传到：" + (st.destPrefix ? "/" + st.destPrefix.replace(/\/$/, "") : "/ 根目录");
  var dirChildren = {}, dirFiles = {};
  st.dirs.forEach(function(dp) {
    var cut = dp.lastIndexOf("/"), par = cut >= 0 ? dp.slice(0, cut) : "";
    (dirChildren[par] = dirChildren[par] || []).push(dp);
  });
  st.files.forEach(function(f, idx) {
    var par = f.dir || "";
    (dirFiles[par] = dirFiles[par] || []).push(idx);
  });
  function rowsFor(dirPath) {
    var h = "";
    if (dirPath) {
      var depth = dirPath.split("/").length - 1;
      var checked = !!st.selDirs[dirPath];
      h += '<div class="fu-row fu-dir" style="padding-left:' + (12 + depth * 18) + 'px">' +
        '<input type="checkbox" class="fu-cb" data-kind="dir" data-path="' + escapeAttr(dirPath) + '"' + (checked ? " checked" : "") + ' aria-label="选择文件夹 ' + escapeAttr(dirPath) + '">' +
        '<span class="fu-ico">' + getFolderIcon(16) + '</span>' +
        '<span class="fu-name" title="' + escapeAttr(dirPath + "/") + '">' + escapeHtml(dirPath.split("/").pop()) + '/</span>' +
        '<span class="fu-size">文件夹</span>' +
        '</div>';
    }
    var kids = dirChildren[dirPath] || [];
    for (var k = 0; k < kids.length; k++) h += rowsFor(kids[k]);
    var fis = dirFiles[dirPath] || [];
    for (var m = 0; m < fis.length; m++) {
      var fi = fis[m], f = st.files[fi];
      var fd = f.dir ? f.dir.split("/").length : 0;
      h += '<div class="fu-row fu-file" style="padding-left:' + (12 + fd * 18) + 'px">' +
        '<input type="checkbox" class="fu-cb" data-kind="file" data-idx="' + fi + '"' + (st.selFiles[fi] ? " checked" : "") + ' aria-label="选择文件 ' + escapeAttr(f.rel) + '">' +
        '<span class="fu-ico">' + getFileIcon(f.name, 16) + '</span>' +
        '<span class="fu-name" title="' + escapeAttr(f.rel) + '">' + escapeHtml(f.name) + '</span>' +
        '<span class="fu-size">' + formatSize(f.size) + '</span>' +
        '</div>';
    }
    return h;
  }
  var list = document.getElementById("folderUploadList");
  if (list) list.innerHTML = rowsFor("") || '<div class="fu-empty">没有可上传的文件</div>';
  syncFolderUploadUI();
}
function syncFolderUploadUI() {
  var st = folderUploadState;
  if (!st) return;
  var boxes = document.querySelectorAll("#folderUploadList .fu-cb");
  for (var i = 0; i < boxes.length; i++) {
    var cb = boxes[i];
    cb.checked = cb.getAttribute("data-kind") === "dir" ? !!st.selDirs[cb.getAttribute("data-path")] : !!st.selFiles[cb.getAttribute("data-idx")];
  }
  var nf = Object.keys(st.selFiles).length, nd = Object.keys(st.selDirs).length;
  var cnt = document.getElementById("folderUploadCount");
  if (cnt) cnt.textContent = "已选 " + nf + " / " + st.files.length + " 个文件" + (nd ? " · " + nd + " 个文件夹" : "");
  var allBtn = document.getElementById("folderSelectAllBtn");
  var allOn = st.files.length + st.dirs.length > 0 && nf === st.files.length && nd === st.dirs.length;
  if (allBtn) allBtn.textContent = allOn ? "取消全选" : "全选";
  var ok = document.getElementById("folderUploadConfirmBtn");
  if (ok) ok.disabled = (nf + nd) === 0;
}
function onFolderUploadCheckChange(cb) {
  var st = folderUploadState;
  if (!st) return;
  var checked = !!cb.checked;
  if (cb.getAttribute("data-kind") === "dir") {
    var path = cb.getAttribute("data-path") || "";
    if (checked) {
      st.dirs.forEach(function(p) { if (p === path || p.indexOf(path + "/") === 0) st.selDirs[p] = true; });
      st.files.forEach(function(f, idx) { if (f.dir === path || f.dir.indexOf(path + "/") === 0) st.selFiles[idx] = true; });
    } else {
      delete st.selDirs[path];
      st.dirs.forEach(function(p) { if (p.indexOf(path + "/") === 0) delete st.selDirs[p]; });
      st.files.forEach(function(f, idx) { if (f.dir === path || f.dir.indexOf(path + "/") === 0) delete st.selFiles[idx]; });
    }
  } else {
    var idx = cb.getAttribute("data-idx");
    if (checked) {
      st.selFiles[idx] = true;
      var d = st.files[idx].dir;
      while (d) { st.selDirs[d] = true; var cut = d.lastIndexOf("/"); d = cut >= 0 ? d.slice(0, cut) : ""; }
    } else {
      delete st.selFiles[idx];
    }
  }
  syncFolderUploadUI();
}
function toggleFolderUploadSelectAll() {
  var st = folderUploadState;
  if (!st) return;
  var nf = Object.keys(st.selFiles).length, nd = Object.keys(st.selDirs).length;
  var allOn = nf === st.files.length && nd === st.dirs.length;
  st.selFiles = {}; st.selDirs = {};
  if (!allOn) {
    st.files.forEach(function(_, i) { st.selFiles[i] = true; });
    st.dirs.forEach(function(p) { st.selDirs[p] = true; });
  }
  syncFolderUploadUI();
}
function hideFolderUploadModal() {
  closeModalOverlay(document.getElementById("folderUploadModal"));
  folderUploadState = null;
}
function confirmFolderUpload() {
  var st = folderUploadState;
  if (!st) return;
  var chosenFiles = [], chosenDirs = [];
  st.files.forEach(function(f, idx) { if (st.selFiles[idx]) chosenFiles.push(f); });
  st.dirs.forEach(function(p) { if (st.selDirs[p]) chosenDirs.push(p); });
  if (!chosenFiles.length && !chosenDirs.length) { showToast("请先勾选要上传的文件或文件夹", "info"); return; }
  if (!chosenFiles.length && currentRole !== "admin") {
    showToast("空文件夹需要管理员权限；请至少勾选一个文件", "error"); return;
  }
  var dest = st.destPrefix || "";
  closeModalOverlay(document.getElementById("folderUploadModal"));
  folderUploadState = null;
  var startFiles = function() {
    if (!chosenFiles.length) {
      showToast("文件夹已创建", "success");
      if (currentPrefix === dest) loadFiles(dest);
      return;
    }
    var cloned = [];
    for (var i = 0; i < chosenFiles.length; i++) {
      var f = chosenFiles[i].file;
      cloned.push(new File([f], chosenFiles[i].rel, {
        type: f.type || "application/octet-stream",
        lastModified: f.lastModified || Date.now()
      }));
    }
    uploadFiles(cloned, dest);
  };
  if (currentRole === "admin" && chosenDirs.length) {
    var idx = 0;
    var mk = function() {
      if (idx >= chosenDirs.length) { startFiles(); return; }
      var dp = chosenDirs[idx++];
      apiFetch("/api/mkdir", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: dp, prefix: dest, src: storageSrc })
      }).then(function(r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      }).then(function(data) {
        if (!data.success) throw new Error(data.error || "创建失败");
        mk();
      }).catch(function(err) {
        showToast("创建文件夹失败：" + ((err && err.message) || err), "error");
      });
    };
    mk();
  } else {
    startFiles();
  }
}

function renderFileList(items, headHtml) {
  var main = document.getElementById("mainContent");
  var html = "";
  if (headHtml) html += headHtml;
  `);

  // Header
  js += block(String.raw`
  html += '<div class="file-list">';
  html += '<div class="file-list-head">';
  html += '<div class="file-list-header">';
  html += '<div>文件名</div>';
  html += '<div class="file-type">文件类型</div>';
  html += '<div class="file-size">大小</div>';
  html += '<div class="file-date">修改时间</div>';
  html += '<div>操作</div>';
  html += '</div>';
  html += '<div class="file-list-edge" aria-hidden="true"></div>';
  html += '</div>';
  `);

  // Rows
  js += block(String.raw`
  for (var i = 0; i < items.length; i++) {
    var item = items[i];
    var isFolder = item.type === "folder";
    html += renderFileRow(item, isFolder, i);
  }
  `);

  js += '  html += \'</div>\';\n';
  js += '  main.innerHTML = html;\n';
  js += '  syncStickyOffset();\n';
  js += '  syncFileSelectionUI();\n';
  js += '}\n';

  js += block(String.raw`
function renderFileRow(item, isFolder, idx) {
  var icon = isFolder ? getFolderIcon(18) : getFileIcon(item.name, 18);
  var typeStr = isFolder ? "文件夹" : getFileTypeLabel(item.name);
  var sizeStr = isFolder ? "--" : formatSize(item.size);
  var dateStr = item.updated ? formatDate(item.updated) : "--";
  var name = escapeHtml(item.name);
  // 错峰入场序号：超过 12 行就都算第 12 行，避免大目录一行一行慢慢冒出来
  var wave = typeof idx === "number" ? Math.min(idx, 12) : 0;
  var isSel = !isFolder && !!zipSelectedFiles[item.key];
  var ownerTag = (currentRole === "admin" && item.owner) ? ' <span style="font-size:11px;color:#484f58;">(' + escapeHtml(item.owner) + ')</span>' : "";
  var parentTag = item.parent ? ' <span class="row-parent">' + escapeHtml(item.parent === "/" ? "根目录" : item.parent) + '</span>' : "";
  `);

  // 行内不再内联 onclick/oncontextmenu：统一 data-key + 事件委托（防文件名 XSS）
  js += block(String.raw`
  var check = isFolder
    ? '<span class="file-select-gap" aria-hidden="true"></span>'
    : '<label class="file-select" title="选择此文件"><input type="checkbox" class="file-select-cb"' + (isSel ? " checked" : "") + ' aria-label="选择 ' + escapeAttr(item.name) + '"></label>';
  var row = '<div class="file-row' + (isSel ? " selected" : "") + '" data-key="' + escapeAttr(item.key) + '" data-type="' + (isFolder ? "folder" : "file") + '" data-src="' + escapeAttr(item.src || storageSrc) + '" data-name="' + escapeAttr(item.name) + '" data-size="' + (Number(item.size) || 0) + '" style="--i:' + wave + '">';
  row += '<div class="file-name">' + check + '<span class="icon">' + icon + '</span><a class="name-text js-open" href="#">' + name + '</a>' + ownerTag + parentTag + '</div>';
  row += '<div class="file-type">' + escapeHtml(typeStr) + '</div>';
  row += '<div class="file-size">' + sizeStr + '</div>';
  row += '<div class="file-date">' + dateStr + '</div>';
  row += renderActions(item, isFolder);
  row += '</div>';
  return row;
}
  `);

  js += 'function renderActions(item, isFolder) {\n';
  js += '  var encoded = encodeURIComponent(item.key);\n';
  js += '  var actions = \'<div class="file-actions">\';\n';
  // Mobile toggle
  js += '  actions += \'<button class="btn btn-outline btn-sm action-toggle" data-action="toggle-menu" title="更多">⋯</button>\';\n';
  js += '  actions += \'<div class="action-menu">\';\n';
  // 移动端行内 ⋯ 菜单聚合全部操作（桌面端行内仅露 下载/删除，其余走右键菜单）
  js += block(String.raw`
  if (isFolder) {
    actions += '<button class="btn btn-outline btn-sm m-only" data-action="open">' + menuIcon("open") + '打开</button>';
  } else {
    actions += '<a class="btn btn-outline btn-sm" href="' + withSrc("/api/file/" + encoded) + '" download data-size="' + (Number(item.size) || 0) + '" data-name="' + escapeAttr(item.name) + '">' + menuIcon("download") + '下载</a>';
    actions += '<button class="btn btn-outline btn-sm m-only" data-action="preview">' + menuIcon("preview") + '预览</button>';
  }
  `);
  // 重命名 / 移动（移动端 ⋯ 菜单内显示；桌面端走右键菜单）
  js += block(String.raw`
  if (canModify(item)) {
    actions += '<button class="btn btn-outline btn-sm m-only" data-action="rename">' + menuIcon("rename") + '重命名</button>';
    actions += '<button class="btn btn-outline btn-sm m-only" data-action="move">' + menuIcon("move") + '移动</button>';
  }
  if (currentRole === "admin" && !isFolder) {
    actions += '<button class="btn btn-outline btn-sm m-only" data-action="deliver">' + menuIcon("deliver") + '跨源投递</button>';
  }
  `);
  // 删除：管理员可删全部；普通用户可删自己的文件
  js += block(String.raw`
  if (canDelete(item, isFolder)) {
    actions += '<button class="btn btn-outline btn-sm" data-action="delete" style="color:#f85149;">' + menuIcon("del") + '删除</button>';
  }
  actions += '</div>';
  actions += '</div>';
  return actions;
}
  `);

  js += block(String.raw`
function renderEmpty() {
  var main = document.getElementById("mainContent");
  main.innerHTML = '<div class="empty-state"><div class="empty-icon">' + getFolderIcon(48) + '</div><p>此目录为空</p><div class="sub">上传文件或创建文件夹开始使用</div></div>';
  playPageEnter(main);
}
  `);

  // ===== 搜索 =====
  js += block(String.raw`
var searchTimer = null;
var searchActive = false;
function getSearchQuery() {
  var el = document.getElementById("searchInput");
  return el ? el.value.trim() : "";
}
  `);
  // 只重置搜索 UI（不重新加载列表）：供 loadFiles 在导航时调用，避免递归
  js += block(String.raw`
function exitSearchMode() {
  searchActive = false;
  var el = document.getElementById("searchInput");
  if (el && el.value) el.value = "";
  var btn = document.getElementById("searchClearBtn");
  if (btn) btn.style.display = "none";
}
function clearSearch() {
  if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
  loadFiles(currentPrefix);
}
function onSearchInput() {
  var q = getSearchQuery();
  var btn = document.getElementById("searchClearBtn");
  if (btn) btn.style.display = q ? "block" : "none";
  if (searchTimer) clearTimeout(searchTimer);
  if (!q) { clearSearch(); return; }
  searchTimer = setTimeout(function() { runSearch(q); }, 300);
}
function runSearch(q) {
  searchActive = true;
  clearFileSelection();
  var main = document.getElementById("mainContent");
  main.innerHTML = '<div class="loading"><div class="spinner"></div><p style="margin-top:16px;">正在搜索...</p></div>';
  var bc = document.getElementById("breadcrumb");
  if (bc) bc.innerHTML = "搜索结果";
  apiFetch("/api/search?q=" + encodeURIComponent(q))
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (getSearchQuery() !== q) return;
      if (data.error) { main.innerHTML = '<div class="search-head">' + escapeHtml(data.error) + '</div>'; return; }
      renderSearchResults(data);
    })
    .catch(function(err) {
      main.innerHTML = '<div class="search-head">搜索失败：' + escapeHtml(err.message) + '</div>';
    });
}
function renderSearchResults(data) {
  var n = data.results.length;
  var head = '<div class="search-head"><span>「<strong>' + escapeHtml(data.query) + '</strong>」找到 ' + n + ' 个结果' + (data.truncated ? '（结果过多，已截断）' : '') + '</span><button class="btn btn-outline btn-sm" id="searchExitBtn">退出搜索</button></div>';
  if (n === 0) {
    document.getElementById("mainContent").innerHTML = head + '<div class="empty-state"><p>没有匹配的文件</p><div class="sub">试试只搜文件名的一部分，或用空格分隔多个关键词</div></div>';
  } else {
    renderFileList(data.results, head);
  }
  var exit = document.getElementById("searchExitBtn");
  if (exit) exit.addEventListener("click", clearSearch);
}

  `);

  // ===== Context Menu =====
  js += block(String.raw`
function showContextMenu(e, key, isFolder) {
  e.preventDefault();
  e.stopPropagation();
  var menu = document.getElementById("contextMenu");
  var encoded = encodeURIComponent(key);
  var item = findItem(key);
  ctxTarget = { key: key, isFolder: isFolder };
  var html = "";
  if (isFolder) {
    html += '<div class="menu-item" data-ctx="open">' + menuIcon("open") + '打开</div>';
  } else {
    html += '<a class="menu-item" href="' + withSrc("/api/file/" + encoded) + '" download data-size="' + (Number(item && item.size) || 0) + '" data-name="' + escapeAttr((item && item.name) || key) + '">' + menuIcon("download") + '下载</a>';
    html += '<button class="menu-item" data-ctx="preview">' + menuIcon("preview") + '预览</button>';
  }
  `);
  // 重命名 / 移动（管理员或文件所有者）
  js += block(String.raw`
  if (canModify(item)) {
    html += '<div class="divider"></div>';
    html += '<div class="menu-item" data-ctx="rename">' + menuIcon("rename") + '重命名</div>';
    html += '<div class="menu-item" data-ctx="move">' + menuIcon("move") + '移动到...</div>';
  }
  if (currentRole === "admin" && !isFolder) {
    html += '<div class="menu-item" data-ctx="deliver">' + menuIcon("deliver") + '跨源投递...</div>';
  }
  `);
  // 删除：管理员或文件所有者
  js += block(String.raw`
  if (canDelete(item, isFolder)) {
    html += '<div class="divider"></div>';
    html += '<div class="menu-item danger" data-ctx="delete">' + menuIcon("del") + '删除</div>';
  }
  `);

  js += '  menu.innerHTML = html;\n';
  js += '  menu.style.display = "block";\n';

  // Position menu
  js += block(String.raw`
  var mw = menu.offsetWidth || 180;
  var mh = menu.offsetHeight || 200;
  var x = e.clientX + 6;
  var y = e.clientY + 10;
  if (x + mw > window.innerWidth) x = Math.max(8, window.innerWidth - mw - 8);
  if (y + mh > window.innerHeight) y = Math.max(8, window.innerHeight - mh - 8);
  menu.style.left = x + "px";
  menu.style.top = y + "px";
}
  `);

  js += block(String.raw`
function hideContextMenu() {
  document.getElementById("contextMenu").style.display = "none";
}

  `);
  // 全局关闭右键菜单：点击/右键别处、按 Esc、滚动、窗口尺寸变化都应关闭。
  // 之前只在菜单自身被点击时关闭，导致"点文件区菜单不消失"（吸顶区能关是因为它会触发重渲染）。
  js += block(String.raw`
function setupContextMenuDismiss() {
  var menu = document.getElementById("contextMenu");
  document.addEventListener("click", function(e) {
    if (menu.style.display !== "block") return;
  `);
  js += '    if (e.target.closest("#contextMenu")) return;\n';   // 菜单内部点击由菜单自己的处理器负责
  js += '    hideContextMenu();\n';
  js += '  }, true);\n';                                            // 捕获阶段：先于其它委托处理器执行
  js += block(String.raw`
  document.addEventListener("contextmenu", function(e) {
    if (!e.target.closest(".file-row")) hideContextMenu();
  }, true);
  document.addEventListener("keydown", function(e) {
    if (e.key === "Escape") hideContextMenu();
  });
  // 滚动或尺寸变化后菜单位置会失效，直接关闭
  window.addEventListener("scroll", function() { hideContextMenu(); }, true);
  window.addEventListener("resize", function() { hideContextMenu(); });
}
  `);

  // ===== Modals =====
  js += block(String.raw`
function showNewFolderModal() {
  openModalOverlay(document.getElementById("newFolderModal"));
  document.getElementById("newFolderInput").value = "";
  setTimeout(function() { document.getElementById("newFolderInput").focus(); }, 100);
}
  `);

  js += 'function hideNewFolderModal() {\n';
  js += '  closeModalOverlay(document.getElementById("newFolderModal"));\n';
  js += '}\n';

  js += 'function hideDeleteModal() {\n';
  js += '  closeModalOverlay(document.getElementById("deleteModal"));\n';
  js += '}\n';

  js += 'function confirmDelete() {\n';
  js += '  hideDeleteModal();\n';
  js += '}\n';

  // ===== Toast =====
  js += block(String.raw`
var TOAST_ICON_PATHS = {
  check: '<path d="M20 6L9 17l-5-5"/>',
  error: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.7"/><circle class="ti-dot" cx="12" cy="16.5" r="1.15"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 10.8v5.8"/><circle class="ti-dot" cx="12" cy="7.5" r="1.15"/>',
  upload: '<path d="M12 16V4"/><path d="M7 9l5-5 5 5"/><path d="M4 20h16"/>',
  download: '<path d="M12 4v12"/><path d="M7 11l5 5 5-5"/><path d="M4 20h16"/>',
  trash: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/>',
  link: '<path d="M10 13a5 5 0 007.5.5l2-2a5 5 0 00-7-7l-1.5 1.5"/><path d="M14 11a5 5 0 00-7.5-.5l-2 2a5 5 0 007 7L13 18"/>',
  folder: '<path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z"/>'
};

function toastIconKind(type, msg) {
  if (type === "error" || type === "bad") return "error";
  if (type !== "success") return "info";
  var text = String(msg == null ? "" : msg);
  if (/上传|提交/.test(text)) return "upload";
  if (/下载|打包/.test(text)) return "download";
  if (/删除/.test(text)) return "trash";
  if (/复制|链接/.test(text)) return "link";
  if (/文件夹|目录/.test(text)) return "folder";
  return "check";
}

function toastIconSvg(kind) {
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (TOAST_ICON_PATHS[kind] || TOAST_ICON_PATHS.info) + '</svg>';
}

// 切换通知样式时，把按旧样式还在显示的通知收掉，别让右上角的卡片和顶部的岛同时出现。
function clearToastForStyleSwitch() {
  if (islandToastTimer) { clearTimeout(islandToastTimer); islandToastTimer = null; }
  if (islandToastOutTimer) { clearTimeout(islandToastOutTimer); islandToastOutTimer = null; }
  var container = document.getElementById("toastContainer");
  if (container) container.innerHTML = "";
}

// 岛型模式：同一时间只有一颗玻璃岛。新通知不追加卡片，而是在原位置换图标与文案
// （顶部小玻璃珠弹性落位并横向液态展开 → 3 秒后内容先退、玻璃岛逆向收束成小胶囊再上提淡出）；
// 收起途中来新通知可直接中断并拉回展开状态，连续操作时重置倒计时，不刷出一排岛。
function showIslandToast(msg, type) {
  var container = document.getElementById("toastContainer");
  if (!container) return;
  if (islandToastTimer) { clearTimeout(islandToastTimer); islandToastTimer = null; }
  if (islandToastOutTimer) { clearTimeout(islandToastOutTimer); islandToastOutTimer = null; }
  var toast = container.querySelector(".toast.island-toast");
  var isNew = !toast;
  if (!toast) {
    container.innerHTML = "";
    toast = document.createElement("div");
    toast.className = "toast " + type + " island-toast";
    toast.innerHTML = '<span class="toast-icon" aria-hidden="true"></span><span class="toast-msg"></span>';
    container.appendChild(toast);
  } else {
    toast.classList.remove("island-swap");
    toast.classList.remove("island-closing");
    toast.classList.remove("island-out");
    void toast.offsetWidth;
    toast.className = "toast " + type + " island-toast island-open island-swap";
  }
  var icon = toast.querySelector(".toast-icon");
  var msgEl = toast.querySelector(".toast-msg");
  var text = String(msg == null ? "" : msg);
  if (icon) {
    icon.innerHTML = toastIconSvg(toastIconKind(type, text));
    icon.style.animation = "none";
    void icon.offsetWidth;
    icon.style.animation = "";
  }
  if (msgEl) {
    msgEl.textContent = text;
    msgEl.title = text;
  }
  if (isNew) {
    // 先让浏览器记住顶部收起态（小玻璃珠），再加 island-open，才会触发弹性落位 + 横向舒展过渡
    void toast.offsetWidth;
    toast.classList.add("island-open");
  }
  islandToastTimer = setTimeout(function() {
    islandToastTimer = null;
    toast.classList.remove("island-swap");
    toast.classList.add("island-closing");
    islandToastOutTimer = setTimeout(function() {
      toast.classList.add("island-out");
      islandToastOutTimer = setTimeout(function() {
        islandToastOutTimer = null;
        if (toast.parentNode) toast.remove();
      }, 220);
    }, 260);
  }, 3000);
}

function showToast(msg, type) {
  type = type || "info";
  if (document.documentElement.getAttribute("data-notification-style") === "island") {
    showIslandToast(msg, type);
    return;
  }
  var container = document.getElementById("toastContainer");
  var toast = document.createElement("div");
  toast.className = "toast " + type;
  toast.textContent = msg;
  container.appendChild(toast);
  setTimeout(function() {
    toast.classList.add("leaving");
    setTimeout(function() { toast.remove(); }, 200);
  }, 3500);
}
  `);

  // ===== Utilities =====
  js += block(String.raw`
function escapeHtml(str) {
  var div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}
  `);

  js += 'function escapeJs(str) {\n';
  js += '  return str.replace(/\\\\/g, \'\\\\\\\\\').replace(/\'/g, "\\\\\'").replace(/"/g, \'\\\\\"\');\n';
  js += '}\n';

  js += 'function escapeAttr(str) {\n';
  js += '  return str.replace(/&/g, \'&amp;\').replace(/"/g, \'&quot;\').replace(/</g, \'&lt;\').replace(/>/g, \'&gt;\');\n';
  js += '}\n';

  js += block(String.raw`
function reducedMotion() {
  return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
}

// 换内容后播一次入场动画（先摘类再触发，保证每次都能重播）
function playPageEnter(el) {
  if (!el) return;
  el.classList.remove("page-enter");
  void el.offsetWidth;
  el.classList.add("page-enter");
}

// 存储用量的数字滚动：0 → 4.9 KB，或上次值 → 新值
function animateStorageCount(toBytes, limitText, restart) {
  var txt = document.getElementById("storageText");
  if (!txt || barMode !== "storage") return;
  var cur = txt.querySelector(".rt-cur") || txt;
  var to = Number(toBytes) || 0;
  // restart：手动刷新 / 切换存储源时从 0 重新滚一遍（否则数值没变就一动不动）
  var from = restart ? 0 : (storageShownBytes < 0 ? 0 : storageShownBytes);
  var label = function(v) { return formatSize(v) + " / " + limitText; };
  if (reducedMotion() || (from === to && !restart)) {
    storageShownBytes = to;
    cur.textContent = label(to);
    txt._rollText = label(to);
    return;
  }
  var start = performance.now();
  var dur = 700;
  function step(now) {
    var t = Math.min(1, (now - start) / dur);
    var e = 1 - Math.pow(1 - t, 3); // easeOutCubic
    cur.textContent = label(from + (to - from) * e);
    txt._rollText = cur.textContent;
    if (t < 1) {
      requestAnimationFrame(step);
    } else {
      storageShownBytes = to;
      cur.textContent = label(to);
      txt._rollText = label(to);
    }
  }
  requestAnimationFrame(step);
}

function formatSize(bytes) {
  if (bytes === 0 || bytes === null || bytes === undefined) return "0 B";
  var units = ["B", "KB", "MB", "GB", "TB"];
  var i = Math.floor(Math.log(bytes) / Math.log(1024));
  i = Math.min(i, units.length - 1);
  return (bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + " " + units[i];
}
  `);

  js += block(String.raw`
function formatDate(dateStr) {
  if (!dateStr) return "--";
  var d = new Date(dateStr);
  var now = new Date();
  var diff = now - d;
  if (diff < 60000) return "刚刚";
  if (diff < 3600000) return Math.floor(diff / 60000) + " 分钟前";
  if (diff < 86400000) return Math.floor(diff / 3600000) + " 小时前";
  if (diff < 604800000) return Math.floor(diff / 86400000) + " 天前";
  return d.getFullYear() + "-" + pad(d.getMonth()+1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
}
  `);

  js += 'function pad(n) { return n < 10 ? "0" + n : n; }\n';

  // 统一的 feather 线条图标集（24 视图框 / stroke=currentColor / 描边 2）
  // 全部单色描边，保证同一列表里多种类型混排时视觉重量一致
  // 图标名 -> 路径，file / fileText 用于文档类，sheet / slides 区分表格与演示文稿
  js += block(String.raw`
var FILE_ICON_PATHS = {
  folder: "<path d=\"M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z\"/>",
  file: "<path d=\"M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z\"/><polyline points=\"13 2 13 9 20 9\"/>",
  fileText: "<path d=\"M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z\"/><polyline points=\"13 2 13 9 20 9\"/><line x1=\"16\" y1=\"13\" x2=\"8\" y2=\"13\"/><line x1=\"16\" y1=\"17\" x2=\"8\" y2=\"17\"/>",
  sheet: "<rect x=\"3\" y=\"3\" width=\"18\" height=\"18\" rx=\"2\"/><line x1=\"3\" y1=\"9\" x2=\"21\" y2=\"9\"/><line x1=\"3\" y1=\"15\" x2=\"21\" y2=\"15\"/><line x1=\"9\" y1=\"3\" x2=\"9\" y2=\"21\"/><line x1=\"15\" y1=\"3\" x2=\"15\" y2=\"21\"/>",
  slides: "<rect x=\"2\" y=\"3\" width=\"20\" height=\"14\" rx=\"2\" ry=\"2\"/><line x1=\"8\" y1=\"21\" x2=\"16\" y2=\"21\"/><line x1=\"12\" y1=\"17\" x2=\"12\" y2=\"21\"/>",
  image: "<rect x=\"3\" y=\"3\" width=\"18\" height=\"18\" rx=\"2\" ry=\"2\"/><circle cx=\"8.5\" cy=\"8.5\" r=\"1.5\"/><polyline points=\"21 15 16 10 5 21\"/>",
  video: "<polygon points=\"23 7 16 12 23 17 23 7\"/><rect x=\"1\" y=\"5\" width=\"15\" height=\"14\" rx=\"2\" ry=\"2\"/>",
  audio: "<path d=\"M9 18V5l12-2v13\"/><circle cx=\"6\" cy=\"18\" r=\"3\"/><circle cx=\"18\" cy=\"16\" r=\"3\"/>",
  archive: "<polyline points=\"21 8 21 21 3 21 3 8\"/><rect x=\"1\" y=\"3\" width=\"22\" height=\"5\"/><line x1=\"10\" y1=\"12\" x2=\"14\" y2=\"12\"/>",
  code: "<polyline points=\"16 18 22 12 16 6\"/><polyline points=\"8 6 2 12 8 18\"/>"
};

function fileIconSvg(iconName, size) {
  var paths = FILE_ICON_PATHS[iconName] || FILE_ICON_PATHS.file;
  var s = size || 18;
  return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + paths + '</svg>';
}

var FILE_EXT_ICONS = {
  pdf: "file",
  doc: "fileText", docx: "fileText", rtf: "fileText", odt: "fileText", md: "fileText", txt: "fileText", log: "fileText",
  xls: "sheet", xlsx: "sheet", csv: "sheet",
  ppt: "slides", pptx: "slides",
  jpg: "image", jpeg: "image", png: "image", gif: "image", svg: "image", webp: "image", bmp: "image", ico: "image", tiff: "image", heic: "image",
  mp4: "video", mov: "video", avi: "video", mkv: "video", webm: "video", flv: "video", m4v: "video",
  mp3: "audio", wav: "audio", flac: "audio", aac: "audio", ogg: "audio", m4a: "audio", opus: "audio",
  zip: "archive", rar: "archive", tar: "archive", gz: "archive", "7z": "archive", bz2: "archive", xz: "archive",
  js: "code", mjs: "code", ts: "code", py: "code", html: "code", css: "code", json: "code", xml: "code", yml: "code", yaml: "code", toml: "code", java: "code", c: "code", cpp: "code", go: "code", rs: "code", sh: "code", sql: "code"
};

function getFileIcon(name, size) {
  var ext = (String(name).split(".").pop() || "").toLowerCase();
  return fileIconSvg(FILE_EXT_ICONS[ext] || "file", size || 18);
}
function getFolderIcon(size) {
  return fileIconSvg("folder", size || 18);
}

function getFileTypeLabel(name) {
  var ext = (name.split(".").pop() || "").toLowerCase();
  var labels = {
    pdf: "PDF文档", doc: "Word文档", docx: "Word文档",
    xls: "Excel表格", xlsx: "Excel表格",
    ppt: "PPT演示文稿", pptx: "PPT演示文稿",
    jpg: "JPEG图片", jpeg: "JPEG图片", png: "PNG图片", gif: "GIF动图", svg: "SVG矢量图", webp: "WebP图片", bmp: "BMP图片",
    mp4: "MP4视频", mov: "MOV视频", avi: "AVI视频", mkv: "MKV视频", webm: "WebM视频",
    mp3: "MP3音频", wav: "WAV音频", flac: "FLAC无损", aac: "AAC音频", ogg: "OGG音频",
    zip: "ZIP压缩包", rar: "RAR压缩包", tar: "TAR归档", gz: "GZ压缩", "7z": "7Z压缩包",
    js: "JavaScript", ts: "TypeScript", py: "Python脚本", html: "HTML网页", css: "CSS样式", json: "JSON数据", xml: "XML数据",
    txt: "文本文件", md: "Markdown", log: "日志文件"
  };
  return labels[ext] || ext.toUpperCase() + "文件";
}
  `);

  return js;
}
