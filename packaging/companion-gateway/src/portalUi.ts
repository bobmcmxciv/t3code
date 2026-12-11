import crypto from "node:crypto";

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const THEME_BOOT_SCRIPT = `<script>(()=>{try{const m=localStorage.getItem('t3code:theme-appearance-mode');const t=localStorage.getItem('t3code:theme');const mode=(m==='light'||m==='dark'||m==='system')?m:((t==='light'||t==='dark'||t==='system')?t:'system');const dark=mode==='dark'||(mode==='system'&&matchMedia('(prefers-color-scheme:dark)').matches);document.documentElement.classList.toggle('dark',dark);document.documentElement.dataset.appearanceMode=mode;const meta=document.querySelector('meta[name="theme-color"]');if(meta)meta.setAttribute('content',dark?'#000000':'#fafafa');}catch{}})();</script>`;

const SHARED_TOKENS_CSS = `
  :root {
    color-scheme: light;
    --background: #fafafa;
    --sidebar: #f4f4f5;
    --card: #ffffff;
    --surface-raised: #ffffff;
    --muted: #f4f4f5;
    --accent: #f4f4f5;
    --row-hover: rgba(24, 24, 27, 0.04);
    --row-active: #ffffff;
    --foreground: #18181b;
    --muted-foreground: #71717a;
    --border: #e4e4e7;
    --input: #d4d4d8;
    --ring: oklch(48.8% 0.217 264);
    --btn-pri-bg: #18181b;
    --btn-pri-fg: #ffffff;
    --btn-pri-hover: #27272a;
    --success: #047857;
    --success-dot: #10b981;
    --success-bg: rgba(16, 185, 129, 0.08);
    --warning: #b45309;
    --warning-dot: #f59e0b;
    --warning-bg: rgba(245, 158, 11, 0.09);
    --error: #b91c1c;
    --error-dot: #ef4444;
    --error-bg: rgba(239, 68, 68, 0.08);
    --radius: 8px;
    --radius-sm: 6px;
    --topbar-h: 52px;
    --sidebar-w: 248px;
    --sans: -apple-system, BlinkMacSystemFont, "Inter Variable", "Inter", "Segoe UI", system-ui, sans-serif;
    --mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
  }
  html.dark {
    color-scheme: dark;
    --background: #000000;
    --sidebar: #000000;
    --card: #0a0a0a;
    --surface-raised: #111111;
    --muted: #111111;
    --accent: #191a1d;
    --row-hover: rgba(255, 255, 255, 0.05);
    --row-active: #191a1d;
    --foreground: #f1f3f7;
    --muted-foreground: #a3a3a3;
    --border: rgba(255, 255, 255, 0.09);
    --input: rgba(255, 255, 255, 0.16);
    --ring: oklch(68% 0.18 264);
    --btn-pri-bg: #f5f5f5;
    --btn-pri-fg: #000000;
    --btn-pri-hover: #e4e4e7;
    --success: #34d399;
    --success-dot: #34d399;
    --success-bg: rgba(52, 211, 153, 0.14);
    --warning: #fbbf24;
    --warning-dot: #fbbf24;
    --warning-bg: rgba(251, 191, 36, 0.14);
    --error: #f87171;
    --error-dot: #f87171;
    --error-bg: rgba(248, 113, 113, 0.14);
  }
  *, *::before, *::after { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; background: var(--background); color: var(--foreground); font-family: var(--sans); font-size: 13px; line-height: 20px; -webkit-font-smoothing: antialiased; }
  a { color: inherit; }
  button, input, select { font: inherit; color: inherit; }
  svg.ico { width: 15px; height: 15px; stroke: currentColor; fill: none; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; flex: none; }
  :focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
  ::-webkit-scrollbar { width: 6px; height: 6px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background: var(--input); border-radius: 999px; }
`;

const T3_MARK_SVG = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="2" y="2" width="20" height="20" rx="5" fill="currentColor"/><path d="M7.5 8.5H16.5M12 8.5V16" stroke="var(--btn-pri-fg)" stroke-width="2" stroke-linecap="round"/></svg>`;

export function renderLoginPage(errorMsg?: string, publicHost = ""): string {
  const escHtml = (s: string) =>
    s.replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]!));
  const errHtml = errorMsg ? `<div class="err" role="alert">${escHtml(errorMsg)}</div>` : "";
  const hostDisplay = escHtml(publicHost || "T3 Companion Gateway");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
<meta name="theme-color" content="#fafafa" />
<link rel="icon" href="/favicon.ico" sizes="48x48" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<title>登录 · T3 Code</title>
${THEME_BOOT_SCRIPT}
<style>
${SHARED_TOKENS_CSS}
  body { min-height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: flex-start; padding: clamp(48px, 16vh, 148px) 20px 32px; }
  .theme-corner { position: fixed; top: calc(env(safe-area-inset-top) + 14px); right: calc(env(safe-area-inset-right) + 14px); }
  .icon-btn { width: 32px; height: 32px; border-radius: var(--radius-sm); border: 1px solid var(--border); background: var(--card); color: var(--muted-foreground); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; }
  .icon-btn:hover { color: var(--foreground); background: var(--accent); }
  .shell { width: min(360px, 100%); }
  .brand { display: flex; align-items: center; gap: 10px; margin-bottom: 20px; }
  .brand-title { font-size: 15px; font-weight: 600; letter-spacing: -0.01em; }
  .brand-host { font-size: 12px; color: var(--muted-foreground); font-family: var(--mono); }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); padding: 20px; }
  .seg { display: grid; grid-template-columns: 1fr 1fr; gap: 2px; padding: 3px; background: var(--muted); border: 1px solid var(--border); border-radius: var(--radius-sm); margin-bottom: 16px; }
  .seg button { height: 28px; border: 0; border-radius: 4px; background: transparent; color: var(--muted-foreground); font-size: 12px; font-weight: 500; cursor: pointer; transition: background .12s, color .12s; }
  .seg button.active { background: var(--card); color: var(--foreground); box-shadow: 0 1px 2px rgba(0,0,0,0.06); }
  html.dark .seg button.active { background: var(--accent); box-shadow: none; }
  .field { margin-bottom: 12px; }
  label { display: block; font-size: 12px; font-weight: 500; color: var(--foreground); margin-bottom: 5px; }
  input { width: 100%; height: 36px; padding: 0 10px; border-radius: var(--radius-sm); border: 1px solid var(--input); background: var(--background); color: var(--foreground); font-size: 13px; transition: border-color .12s; }
  input::placeholder { color: var(--muted-foreground); opacity: 0.7; }
  input:focus { outline: none; border-color: var(--ring); box-shadow: 0 0 0 2px color-mix(in srgb, var(--ring) 18%, transparent); }
  .submit-btn { width: 100%; height: 36px; margin-top: 4px; border: 1px solid var(--btn-pri-bg); border-radius: var(--radius-sm); background: var(--btn-pri-bg); color: var(--btn-pri-fg); font-size: 13px; font-weight: 500; cursor: pointer; transition: opacity .12s; }
  .submit-btn:hover { opacity: 0.9; }
  .err { margin-bottom: 14px; padding: 9px 11px; border-radius: var(--radius-sm); border: 1px solid color-mix(in srgb, var(--error-dot) 30%, transparent); background: var(--error-bg); color: var(--error); font-size: 12px; }
  .note { margin-top: 14px; font-size: 12px; color: var(--muted-foreground); line-height: 18px; }
  .hidden { display: none !important; }
</style>
</head>
<body>
<div class="theme-corner">
  <button type="button" class="icon-btn" id="theme-btn" onclick="cycleTheme()" title="切换浅色 / 深色 / 跟随系统" aria-label="切换主题"></button>
</div>
<div class="shell">
  <div class="brand">
    ${T3_MARK_SVG}
    <div>
      <div class="brand-title">登录 T3 Code</div>
      <div class="brand-host">${hostDisplay}</div>
    </div>
  </div>
  <div class="card">
    ${errHtml}
    <div class="seg" role="tablist">
      <button type="button" role="tab" aria-selected="true" class="active" id="tab-pwd" onclick="setMode('pwd')">账号密码</button>
      <button type="button" role="tab" aria-selected="false" id="tab-tok" onclick="setMode('tok')">API Token</button>
    </div>
    <form id="login-form" method="POST" action="/_portal/login">
      <div id="mode-pwd">
        <div class="field">
          <label for="username">用户名</label>
          <input id="username" name="username" autocomplete="username" placeholder="输入用户名" required />
        </div>
        <div class="field">
          <label for="password">密码</label>
          <input id="password" name="password" type="password" autocomplete="current-password" placeholder="输入网关密码" required />
        </div>
      </div>
      <div id="mode-tok" class="hidden">
        <div class="field">
          <label for="accessToken">Gateway API Token</label>
          <input id="accessToken" name="accessToken" type="password" autocomplete="off" placeholder="粘贴分配给你的 API Token" />
        </div>
      </div>
      <button type="submit" class="submit-btn">继续</button>
    </form>
  </div>
  <p class="note">使用账号密码或 Gateway API Token 登录，登录后仅可访问已授权的执行机与项目。</p>
</div>
<script>
const ICONS = {
  system: '<svg class="ico" viewBox="0 0 24 24"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>',
  light: '<svg class="ico" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>',
  dark: '<svg class="ico" viewBox="0 0 24 24"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>',
};
function applyTheme(mode) {
  const dark = mode === 'dark' || (mode === 'system' && matchMedia('(prefers-color-scheme:dark)').matches);
  document.documentElement.classList.toggle('dark', dark);
  document.documentElement.dataset.appearanceMode = mode;
  try {
    localStorage.setItem('t3code:theme-appearance-mode', mode);
    localStorage.setItem('t3code:theme', mode);
  } catch {}
  const btn = document.getElementById('theme-btn');
  if (btn) {
    btn.innerHTML = ICONS[mode] || ICONS.system;
    btn.title = '外观：' + (mode === 'system' ? '跟随系统' : (mode === 'dark' ? '深色' : '浅色'));
  }
}
function cycleTheme() {
  const cur = document.documentElement.dataset.appearanceMode || 'system';
  const next = cur === 'system' ? 'light' : (cur === 'light' ? 'dark' : 'system');
  applyTheme(next);
}
function setMode(m) {
  const isPwd = m === 'pwd';
  document.getElementById('tab-pwd').classList.toggle('active', isPwd);
  document.getElementById('tab-pwd').setAttribute('aria-selected', String(isPwd));
  document.getElementById('tab-tok').classList.toggle('active', !isPwd);
  document.getElementById('tab-tok').setAttribute('aria-selected', String(!isPwd));
  document.getElementById('mode-pwd').classList.toggle('hidden', !isPwd);
  document.getElementById('mode-tok').classList.toggle('hidden', isPwd);
  document.getElementById('username').required = isPwd;
  document.getElementById('password').required = isPwd;
  document.getElementById('accessToken').required = !isPwd;
  if (!isPwd) {
    document.getElementById('username').value = '';
    document.getElementById('password').value = '';
    document.getElementById('accessToken').focus();
  } else {
    document.getElementById('accessToken').value = '';
    document.getElementById('username').focus();
  }
}
applyTheme(document.documentElement.dataset.appearanceMode || 'system');
</script>
</body>
</html>`;
}

export function renderOverlayScript(): string {
  return `(() => {
  if (window.__t3CompanionOverlayLoaded) return;
  window.__t3CompanionOverlayLoaded = true;
  if (location.pathname.startsWith('/_portal') || location.pathname.startsWith('/_admin')) return;
  if (sessionStorage.getItem('t3comp:hidden') === '1') return;

  const host = document.createElement('div');
  host.id = 't3-companion-dock';
  const shadow = host.attachShadow({ mode: 'open' });

  const savedTop = Math.min(84, Math.max(10, Number(localStorage.getItem('t3comp:topPct') || 62)));
  shadow.innerHTML = \`
    <style>
      :host { all: initial; }
      .dock {
        position: fixed;
        right: 0;
        top: \${savedTop}%;
        z-index: 2147483640;
        font-family: -apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI", system-ui, sans-serif;
        user-select: none;
        touch-action: none;
      }
      .trigger {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        height: 30px;
        padding: 0 10px 0 9px;
        border: 1px solid var(--bd);
        border-right: 0;
        border-radius: 8px 0 0 8px;
        background: var(--bg);
        color: var(--fg);
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
        box-shadow: 0 2px 10px rgba(0,0,0,0.08);
        cursor: pointer;
        font-size: 12px;
        font-weight: 500;
        transition: background .12s, padding .12s;
      }
      .trigger:hover { background: var(--hover); padding-right: 12px; }
      .dot { width: 6px; height: 6px; border-radius: 999px; background: #10b981; flex: none; }
      .lbl { display: inline; }
      @media (max-width: 640px) { .lbl { display: none; } .trigger { width: 36px; padding: 0 6px; gap: 5px; } }
      .pop {
        position: fixed;
        right: 10px;
        width: 216px;
        border-radius: 8px;
        border: 1px solid var(--bd);
        background: var(--pop-bg);
        color: var(--fg);
        box-shadow: 0 8px 28px rgba(0,0,0,0.16);
        padding: 6px;
        display: none;
        flex-direction: column;
        gap: 2px;
        font-size: 12.5px;
      }
      .pop.open { display: flex; }
      .pop-hd { padding: 6px 8px; border-bottom: 1px solid var(--bd); margin-bottom: 4px; }
      .pop-title { font-weight: 600; font-size: 12px; }
      .pop-sub { color: var(--mut); font-size: 11px; font-family: ui-monospace, Menlo, monospace; margin-top: 1px; }
      .item {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        width: 100%; border: 0; background: transparent; color: var(--fg);
        padding: 6px 8px; border-radius: 5px; cursor: pointer; text-decoration: none;
        font-size: 12px; text-align: left; box-sizing: border-box;
      }
      .item:hover { background: var(--hover); }
      .item.mut { color: var(--mut); }
      .sep { height: 1px; background: var(--bd); margin: 4px 0; }
      .tag { font-size: 10px; color: var(--mut); font-family: ui-monospace, Menlo, monospace; }
    </style>
    <div class="dock" id="dock">
      <button type="button" class="trigger" id="trig" title="T3 Companion 菜单（可上下拖动）" aria-label="T3 Companion 菜单">
        <span class="dot"></span>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>
        <span class="lbl" id="trig-lbl">看板</span>
      </button>
      <div class="pop" id="pop">
        <div class="pop-hd">
          <div class="pop-title">T3 Companion</div>
          <div class="pop-sub" id="pop-sub">连接中...</div>
        </div>
        <a class="item" href="/_portal/"><span>节点与状态面板</span><span class="tag">↗</span></a>
        <div id="pop-admin"></div>
        <div id="pop-envs"></div>
        <div class="sep"></div>
        <button type="button" class="item mut" id="hide-btn">本次会话隐藏浮标</button>
      </div>
    </div>
  \`;

  function syncTheme() {
    const isDark = document.documentElement.classList.contains('dark');
    const root = shadow.getElementById('dock');
    if (!root) return;
    if (isDark) {
      root.style.setProperty('--bg', 'rgba(17,17,17,0.88)');
      root.style.setProperty('--pop-bg', '#0a0a0a');
      root.style.setProperty('--hover', '#191a1d');
      root.style.setProperty('--fg', '#f1f3f7');
      root.style.setProperty('--mut', '#a3a3a3');
      root.style.setProperty('--bd', 'rgba(255,255,255,0.12)');
    } else {
      root.style.setProperty('--bg', 'rgba(255,255,255,0.9)');
      root.style.setProperty('--pop-bg', '#ffffff');
      root.style.setProperty('--hover', '#f4f4f5');
      root.style.setProperty('--fg', '#18181b');
      root.style.setProperty('--mut', '#71717a');
      root.style.setProperty('--bd', '#e4e4e7');
    }
  }

  document.body.appendChild(host);
  syncTheme();
  new MutationObserver(syncTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

  const dock = shadow.getElementById('dock');
  const trig = shadow.getElementById('trig');
  const pop = shadow.getElementById('pop');
  let dragged = false, startY = 0, startTop = 0;

  trig.addEventListener('pointerdown', (e) => {
    dragged = false;
    startY = e.clientY;
    startTop = dock.getBoundingClientRect().top;
    trig.setPointerCapture(e.pointerId);
  });
  trig.addEventListener('pointermove', (e) => {
    if (!trig.hasPointerCapture(e.pointerId)) return;
    const dy = e.clientY - startY;
    if (Math.abs(dy) > 5) dragged = true;
    if (!dragged) return;
    const pct = Math.min(86, Math.max(12, ((startTop + dy) / window.innerHeight) * 100));
    dock.style.top = pct + '%';
    localStorage.setItem('t3comp:topPct', String(Math.round(pct)));
  });
  trig.addEventListener('click', (e) => {
    if (dragged) { e.preventDefault(); return; }
    const rect = trig.getBoundingClientRect();
    const open = !pop.classList.contains('open');
    pop.classList.toggle('open', open);
    if (open) {
      const top = Math.min(window.innerHeight - 220, Math.max(12, rect.top - 40));
      pop.style.top = top + 'px';
    }
  });
  document.addEventListener('click', (e) => {
    if (!host.contains(e.target)) pop.classList.remove('open');
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') pop.classList.remove('open');
  });
  shadow.getElementById('hide-btn').addEventListener('click', () => {
    sessionStorage.setItem('t3comp:hidden', '1');
    host.remove();
  });

  fetch('/_portal/api/me').then(r => r.ok ? r.json() : null).then(me => {
    if (!me) return;
    const lbl = shadow.getElementById('trig-lbl');
    const envLabel = me.activeEnvLabel || me.activeEnvId || 'T3';
    if (lbl) lbl.textContent = envLabel.length > 14 ? envLabel.slice(0, 13) + '…' : envLabel;
    if (lbl) lbl.title = envLabel;
    const sub = shadow.getElementById('pop-sub');
    if (sub) sub.textContent = envLabel + ' · ' + me.username;
    const adminBox = shadow.getElementById('pop-admin');
    if (adminBox && me.role === 'admin') {
      adminBox.innerHTML = '<a class="item" href="/_admin/"><span>Admin 运维后台</span><span class="tag">↗</span></a>';
    }
    const envsBox = shadow.getElementById('pop-envs');
    if (envsBox && Array.isArray(me.environments) && me.environments.length > 1) {
      envsBox.innerHTML = '<div class="sep"></div>' + me.environments.map(ev => {
        const cur = ev.id === me.activeEnvId;
        const tip = String(ev.label || ev.id).replace(/"/g, '&quot;');
        return '<button type="button" class="item" data-env="' + ev.id + '" title="' + tip + '"><span>' + ev.id.toUpperCase() + '</span><span class="tag">' + (cur ? '当前' : '切换') + '</span></button>';
      }).join('');
      envsBox.querySelectorAll('button[data-env]').forEach(btn => {
        btn.addEventListener('click', async () => {
          const envId = btn.getAttribute('data-env');
          const sub = shadow.getElementById('pop-sub');
          try {
            const res = await fetch('/_portal/api/switch-env', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ envId }),
            });
            if (res.ok) location.href = '/';
            else if (sub) sub.textContent = '切换失败，请检查权限或节点状态';
          } catch {
            if (sub) sub.textContent = '切换失败，请检查网络后重试';
          }
        });
      });
    }
  }).catch(() => {});
})();`;
}

const PORTAL_APP_CSS = `
${SHARED_TOKENS_CSS}
  body { overflow: hidden; }
  .app { display: flex; height: 100dvh; width: 100%; overflow: hidden; background: var(--background); }

  /* Sidebar */
  .sidebar {
    width: var(--sidebar-w);
    flex: none;
    display: flex;
    flex-direction: column;
    background: var(--sidebar);
    border-right: 1px solid var(--border);
    z-index: 40;
    transition: transform .18s ease;
  }
  .sb-head {
    height: var(--topbar-h);
    padding: 0 12px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    border-bottom: 1px solid var(--border);
    flex: none;
  }
  .sb-brand { display: flex; align-items: center; gap: 8px; font-size: 13.5px; font-weight: 600; letter-spacing: -0.01em; text-decoration: none; }
  .sb-tag { font-size: 10.5px; font-weight: 500; color: var(--muted-foreground); background: var(--card); border: 1px solid var(--border); padding: 1px 6px; border-radius: 999px; }
  .sb-scroll { flex: 1; overflow-y: auto; padding: 10px 8px; display: flex; flex-direction: column; gap: 16px; }
  .sb-group-lbl { font-size: 11px; font-weight: 500; color: var(--muted-foreground); padding: 0 10px 4px; }
  .sb-nav { display: flex; flex-direction: column; gap: 2px; }
  .sb-item {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    height: 32px; padding: 0 10px; border: 0; border-radius: var(--radius-sm);
    background: transparent; color: var(--muted-foreground); cursor: pointer;
    font-size: 13px; font-weight: 450; text-align: left; width: 100%;
    transition: background .1s, color .1s;
  }
  .sb-item-l { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .sb-item-l span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sb-item:hover { background: var(--row-hover); color: var(--foreground); }
  .sb-item.active { background: var(--row-active); color: var(--foreground); font-weight: 500; box-shadow: 0 1px 2px rgba(0,0,0,0.04); }
  html.dark .sb-item.active { box-shadow: none; }
  .sb-cnt { font-size: 11px; font-family: var(--mono); color: var(--muted-foreground); white-space: nowrap; flex: none; }
  .sb-foot {
    padding: 8px;
    border-top: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    flex: none;
  }
  .sb-user { display: flex; align-items: center; gap: 8px; min-width: 0; padding: 2px 4px; }
  .avatar { width: 24px; height: 24px; border-radius: 6px; background: var(--btn-pri-bg); color: var(--btn-pri-fg); font-size: 11px; font-weight: 600; display: grid; place-items: center; flex: none; text-transform: uppercase; }
  .sb-uname { font-size: 12.5px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sb-urole { font-size: 11px; color: var(--muted-foreground); line-height: 14px; }
  .sb-foot-acts { display: flex; align-items: center; gap: 2px; flex: none; }

  .scrim { display: none; position: fixed; inset: 0; background: rgba(0,0,0,0.45); z-index: 35; }
  .mobile-only { display: none !important; }
  @media (max-width: 860px) {
    .sidebar { position: fixed; top: 0; bottom: 0; left: 0; transform: translateX(-100%); width: 264px; }
    .sidebar.open { transform: translateX(0); }
    .scrim.open { display: block; }
    .mobile-only { display: inline-flex !important; }
  }

  /* Main column */
  .main-col { flex: 1; min-width: 0; display: flex; flex-direction: column; height: 100%; overflow: hidden; }
  .topbar {
    height: var(--topbar-h);
    padding: 0 18px;
    border-bottom: 1px solid var(--border);
    background: var(--background);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex: none;
  }
  @media (max-width: 640px) { .topbar { padding: 0 12px; } }
  .tb-l { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .tb-title { font-size: 14px; font-weight: 600; letter-spacing: -0.01em; white-space: nowrap; }
  .tb-meta { font-size: 12px; color: var(--muted-foreground); font-family: var(--mono); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  @media (max-width: 640px) { .tb-meta { display: none; } }
  .tb-r { display: flex; align-items: center; gap: 6px; flex: none; }

  /* Buttons */
  .btn {
    height: 30px; padding: 0 11px; border-radius: var(--radius-sm);
    border: 1px solid var(--border); background: var(--card); color: var(--foreground);
    font-size: 12.5px; font-weight: 500; cursor: pointer; text-decoration: none;
    display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    white-space: nowrap; transition: background .12s, border-color .12s, opacity .12s;
  }
  .btn:hover { background: var(--accent); }
  .btn:disabled { opacity: 0.55; cursor: not-allowed; }
  .btn.pri { background: var(--btn-pri-bg); color: var(--btn-pri-fg); border-color: var(--btn-pri-bg); }
  .btn.pri:hover { background: var(--btn-pri-hover); opacity: 0.94; }
  .btn.ghost { border-color: transparent; background: transparent; color: var(--muted-foreground); }
  .btn.ghost:hover { background: var(--row-hover); color: var(--foreground); }
  .btn.icon { width: 30px; padding: 0; }
  .btn.sm { height: 26px; padding: 0 9px; font-size: 12px; }
  .btn.xs { height: 22px; padding: 0 7px; font-size: 11px; }

  /* Viewport */
  .viewport { flex: 1; overflow-y: auto; padding: 20px 24px 40px; }
  @media (max-width: 640px) { .viewport { padding: 14px 12px 32px; } }
  .container { max-width: 1140px; margin: 0 auto; }

  /* Hairline Summary Bar */
  .stats-bar {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
    margin-bottom: 18px;
  }
  .stat-cell { padding: 12px 14px; border-right: 1px solid var(--border); min-width: 0; }
  .stat-cell:last-child { border-right: 0; }
  @media (max-width: 720px) {
    .stats-bar { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .stat-cell:nth-child(2) { border-right: 0; }
    .stat-cell:nth-child(1), .stat-cell:nth-child(2) { border-bottom: 1px solid var(--border); }
  }
  .stat-lbl { font-size: 11.5px; color: var(--muted-foreground); margin-bottom: 2px; }
  .stat-val { font-size: 18px; font-weight: 600; font-family: var(--mono); letter-spacing: -0.02em; }
  .stat-sub { font-size: 11px; color: var(--muted-foreground); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 1px; }

  /* Status dot & badges */
  .dot { width: 7px; height: 7px; border-radius: 999px; display: inline-block; flex: none; background: var(--muted-foreground); }
  .dot.ok { background: var(--success-dot); }
  .dot.warn { background: var(--warning-dot); }
  .dot.bad { background: var(--error-dot); }
  .badge {
    display: inline-flex; align-items: center; gap: 5px;
    font-size: 11px; font-weight: 500; line-height: 16px;
    padding: 2px 7px; border-radius: 999px;
    background: var(--muted); color: var(--muted-foreground);
    white-space: nowrap;
  }
  .badge.ok { background: var(--success-bg); color: var(--success); }
  .badge.warn { background: var(--warning-bg); color: var(--warning); }
  .badge.bad { background: var(--error-bg); color: var(--error); }

  /* Deterministic Project Attribution Pill (T3 refined palette) */
  .proj-pill {
    display: inline-flex; align-items: center; gap: 5px;
    height: 20px; padding: 0 7px 0 4px; border-radius: 5px;
    font-size: 11.5px; font-weight: 600; letter-spacing: -0.01em;
    border: 1px solid transparent; white-space: nowrap; max-width: 210px;
    cursor: pointer; transition: filter .12s; flex: none;
  }
  .proj-pill:hover { filter: brightness(0.95); }
  .proj-pill-m {
    width: 15px; height: 15px; border-radius: 3.5px;
    font-size: 9px; font-weight: 700; font-family: var(--mono);
    display: grid; place-items: center; flex: none;
    color: #fff;
  }
  .proj-pill-t { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .line-pill {
    display: inline-flex; align-items: center; gap: 4px;
    height: 20px; padding: 0 7px; border-radius: 5px;
    font-size: 11px; font-weight: 500;
    background: var(--muted); border: 1px solid var(--border);
    color: var(--muted-foreground); white-space: nowrap; flex: none;
  }

  /* 10-Hue Refined T3 Project Palette (light + dark) */
  .ph-0 { background: rgba(59,130,246,0.10); color: #1d4ed8; border-color: rgba(59,130,246,0.24); }
  .ph-0 .proj-pill-m, .pm-0 { background: #2563eb; color: #fff; border-color: #2563eb; }
  .ph-1 { background: rgba(16,185,129,0.10); color: #047857; border-color: rgba(16,185,129,0.24); }
  .ph-1 .proj-pill-m, .pm-1 { background: #059669; color: #fff; border-color: #059669; }
  .ph-2 { background: rgba(139,92,246,0.10); color: #6d28d9; border-color: rgba(139,92,246,0.24); }
  .ph-2 .proj-pill-m, .pm-2 { background: #7c3aed; color: #fff; border-color: #7c3aed; }
  .ph-3 { background: rgba(245,158,11,0.11); color: #b45309; border-color: rgba(245,158,11,0.26); }
  .ph-3 .proj-pill-m, .pm-3 { background: #d97706; color: #fff; border-color: #d97706; }
  .ph-4 { background: rgba(236,72,153,0.10); color: #be185d; border-color: rgba(236,72,153,0.24); }
  .ph-4 .proj-pill-m, .pm-4 { background: #db2777; color: #fff; border-color: #db2777; }
  .ph-5 { background: rgba(6,182,212,0.10); color: #0e7490; border-color: rgba(6,182,212,0.24); }
  .ph-5 .proj-pill-m, .pm-5 { background: #0891b2; color: #fff; border-color: #0891b2; }
  .ph-6 { background: rgba(249,115,22,0.10); color: #c2410c; border-color: rgba(249,115,22,0.24); }
  .ph-6 .proj-pill-m, .pm-6 { background: #ea580c; color: #fff; border-color: #ea580c; }
  .ph-7 { background: rgba(99,102,241,0.10); color: #4338ca; border-color: rgba(99,102,241,0.24); }
  .ph-7 .proj-pill-m, .pm-7 { background: #4f46e5; color: #fff; border-color: #4f46e5; }
  .ph-8 { background: rgba(20,184,166,0.10); color: #0f766e; border-color: rgba(20,184,166,0.24); }
  .ph-8 .proj-pill-m, .pm-8 { background: #0d9488; color: #fff; border-color: #0d9488; }
  .ph-9 { background: rgba(239,68,68,0.10); color: #b91c1c; border-color: rgba(239,68,68,0.24); }
  .ph-9 .proj-pill-m, .pm-9 { background: #dc2626; color: #fff; border-color: #dc2626; }
  html.dark .ph-0 { background: rgba(59,130,246,0.16); color: #93c5fd; border-color: rgba(59,130,246,0.32); }
  html.dark .ph-1 { background: rgba(16,185,129,0.16); color: #6ee7b7; border-color: rgba(16,185,129,0.32); }
  html.dark .ph-2 { background: rgba(139,92,246,0.17); color: #c4b5fd; border-color: rgba(139,92,246,0.32); }
  html.dark .ph-3 { background: rgba(245,158,11,0.16); color: #fcd34d; border-color: rgba(245,158,11,0.32); }
  html.dark .ph-4 { background: rgba(236,72,153,0.16); color: #f9a8d4; border-color: rgba(236,72,153,0.32); }
  html.dark .ph-5 { background: rgba(6,182,212,0.16); color: #67e8f9; border-color: rgba(6,182,212,0.32); }
  html.dark .ph-6 { background: rgba(249,115,22,0.16); color: #fdba74; border-color: rgba(249,115,22,0.32); }
  html.dark .ph-7 { background: rgba(99,102,241,0.17); color: #a5b4fc; border-color: rgba(99,102,241,0.32); }
  html.dark .ph-8 { background: rgba(20,184,166,0.16); color: #5eead4; border-color: rgba(20,184,166,0.32); }
  html.dark .ph-9 { background: rgba(239,68,68,0.16); color: #fca5a5; border-color: rgba(239,68,68,0.32); }

  /* Section blocks */
  .section-box { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); margin-bottom: 16px; overflow: hidden; }
  .section-hd { padding: 12px 16px; border-bottom: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
  .section-hd h2 { margin: 0; font-size: 13px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
  .section-bd { padding: 14px 16px; }

  /* Projects Master-Detail */
  .proj-layout { display: grid; grid-template-columns: 224px minmax(0, 1fr); gap: 16px; align-items: start; }
  .proj-layout > * { min-width: 0; }
  .lines-rail {
    background: var(--card); border: 1px solid var(--border); border-radius: var(--radius);
    padding: 8px; max-height: calc(100dvh - 210px); overflow-y: auto; position: sticky; top: 0;
  }
  .rail-title { font-size: 11px; font-weight: 500; color: var(--muted-foreground); padding: 4px 8px 6px; display: flex; justify-content: space-between; align-items: center; }
  .line-btn {
    width: 100%; border: 0; background: transparent; color: var(--muted-foreground);
    padding: 6px 8px; border-radius: var(--radius-sm); cursor: pointer;
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
    font-size: 12.5px; text-align: left;
  }
  .line-btn:hover { background: var(--row-hover); color: var(--foreground); }
  .line-btn.active { background: var(--accent); color: var(--foreground); font-weight: 500; }
  .line-btn.sub { padding-left: 20px; font-size: 12px; }
  .line-btn span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  .lines-chips { display: none; gap: 6px; overflow-x: auto; padding-bottom: 6px; margin-bottom: 10px; -webkit-overflow-scrolling: touch; max-width: 100%; }
  .chip {
    flex: none; height: 28px; padding: 0 10px; border-radius: 999px;
    border: 1px solid var(--border); background: var(--card); color: var(--muted-foreground);
    font-size: 12px; font-weight: 500; cursor: pointer; white-space: nowrap;
  }
  .chip.active { background: var(--btn-pri-bg); color: var(--btn-pri-fg); border-color: var(--btn-pri-bg); }
  @media (max-width: 860px) {
    .proj-layout { grid-template-columns: minmax(0, 1fr); }
    .lines-rail { display: none; }
    .lines-chips { display: flex; }
  }

  /* Toolbar / Search */
  .toolbar { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; flex-wrap: wrap; min-width: 0; }
  .search-wrap { position: relative; flex: 1; min-width: 160px; }
  .search-wrap .ico { position: absolute; left: 10px; top: 50%; transform: translateY(-50%); color: var(--muted-foreground); pointer-events: none; }
  .search-input {
    width: 100%; height: 32px; padding: 0 10px 0 32px; border-radius: var(--radius-sm);
    border: 1px solid var(--input); background: var(--card); color: var(--foreground); font-size: 12.5px;
  }
  .search-input::placeholder { color: var(--muted-foreground); opacity: 0.75; }
  .search-input:focus { outline: none; border-color: var(--ring); box-shadow: 0 0 0 2px color-mix(in srgb, var(--ring) 16%, transparent); }

  .seg-inline { display: inline-flex; padding: 2px; background: var(--muted); border: 1px solid var(--border); border-radius: var(--radius-sm); gap: 2px; flex: none; }
  .seg-inline button { height: 26px; padding: 0 10px; border: 0; border-radius: 4px; background: transparent; color: var(--muted-foreground); font-size: 12px; font-weight: 500; cursor: pointer; white-space: nowrap; }
  .seg-inline button.active { background: var(--card); color: var(--foreground); box-shadow: 0 1px 2px rgba(0,0,0,0.05); }
  html.dark .seg-inline button.active { background: var(--accent); box-shadow: none; }

  /* Enhanced Project Cards with Embedded Recent Threads */
  .proj-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(310px, 1fr)); gap: 12px; }
  @media (max-width: 640px) { .proj-grid { grid-template-columns: minmax(0, 1fr); } }
  .pcard {
    background: var(--card); border: 1px solid var(--border); border-radius: var(--radius);
    padding: 13px 14px; display: flex; flex-direction: column; gap: 9px;
    min-width: 0; width: 100%; overflow: hidden;
    transition: border-color .12s;
  }
  .pcard:hover { border-color: var(--input); }
  .pcard-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; min-width: 0; }
  .pcard-id { display: flex; align-items: center; gap: 9px; min-width: 0; flex: 1; }
  .monogram {
    width: 28px; height: 28px; border-radius: 7px;
    border: 1px solid transparent;
    font-size: 11px; font-weight: 700;
    font-family: var(--mono); display: grid; place-items: center; flex: none;
  }
  .pcard-name { font-size: 13.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .pcard-path { font-size: 11px; color: var(--muted-foreground); font-family: var(--mono); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .pcard-tags { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
  .pcard-desc { font-size: 12px; color: var(--muted-foreground); line-height: 17px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .pcard-threads {
    border: 1px solid var(--border); border-radius: var(--radius-sm);
    background: var(--background); overflow: hidden;
  }
  .pcard-thr-row {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    width: 100%; border: 0; border-bottom: 1px solid var(--border);
    background: transparent; color: var(--foreground);
    padding: 6px 9px; cursor: pointer; text-align: left; font-size: 12px;
    transition: background .1s;
  }
  .pcard-thr-row:last-child { border-bottom: 0; }
  .pcard-thr-row:hover { background: var(--row-hover); }
  .pcard-thr-l { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1; }
  .pcard-thr-t { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 450; }
  .pcard-thr-time { font-size: 10.5px; font-family: var(--mono); color: var(--muted-foreground); flex: none; }
  .pcard-foot { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-top: auto; padding-top: 8px; border-top: 1px solid var(--border); min-width: 0; flex-wrap: wrap; }
  select.ctrl {
    height: 26px; min-width: 0; flex: 1; max-width: 180px; padding: 0 8px; border-radius: var(--radius-sm);
    border: 1px solid var(--border); background: var(--background); color: var(--foreground);
    font-size: 12px; cursor: pointer;
  }

  /* Hairline Lists & Grouped Project Thread Sections */
  .hlist { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); overflow: hidden; }
  .tgroup { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); margin-bottom: 12px; overflow: hidden; }
  .tgroup-hd {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    padding: 9px 14px; background: var(--muted); border-bottom: 1px solid var(--border);
    flex-wrap: wrap;
  }
  .tgroup-hd-l { display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
  .tgroup-hd-r { display: flex; align-items: center; gap: 6px; flex: none; }
  .hrow {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 10px 14px; border-bottom: 1px solid var(--border);
    transition: background .1s;
  }
  .hrow:last-child { border-bottom: 0; }
  .hrow:hover { background: var(--row-hover); }
  .hrow-main { min-width: 0; flex: 1; }
  .hrow-top { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; margin-bottom: 2px; }
  .hrow-title { font-size: 13px; font-weight: 500; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: flex; align-items: center; gap: 7px; }
  .hrow-meta { font-size: 11.5px; color: var(--muted-foreground); font-family: var(--mono); margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .hrow-acts { display: flex; align-items: center; gap: 8px; flex: none; }

  /* Tables */
  .table-wrap { width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { text-align: left; padding: 9px 12px; border-bottom: 1px solid var(--border); vertical-align: middle; }
  tr:last-child td { border-bottom: 0; }
  th { font-size: 11.5px; font-weight: 500; color: var(--muted-foreground); background: var(--muted); white-space: nowrap; }
  tr.clickable { cursor: pointer; }
  tr.clickable:hover td { background: var(--row-hover); }
  code.inline { font-family: var(--mono); font-size: 11.5px; background: var(--muted); border: 1px solid var(--border); padding: 1px 5px; border-radius: 4px; }

  /* Progress bar */
  .meter { height: 4px; border-radius: 999px; background: var(--muted); overflow: hidden; margin-top: 4px; }
  .meter > i { display: block; height: 100%; background: var(--foreground); border-radius: 999px; }
  .meter > i.warn { background: var(--warning-dot); }
  .meter > i.bad { background: var(--error-dot); }

  /* Code blocks */
  .code-block { position: relative; margin: 8px 0 14px; }
  .code-block pre {
    margin: 0; padding: 11px 64px 11px 12px; border-radius: var(--radius-sm);
    border: 1px solid var(--border); background: var(--background);
    color: var(--foreground); font-family: var(--mono); font-size: 11.5px; line-height: 18px;
    overflow-x: auto;
  }
  .copy-btn { position: absolute; top: 7px; right: 7px; }

  /* Daily Token Bar Chart */
  .chart-bars { display: flex; align-items: flex-end; gap: 2px; height: 120px; padding: 10px 4px 2px; border-bottom: 1px solid var(--border); }
  .cbar-col { flex: 1; min-width: 3px; height: 100%; display: flex; flex-direction: column; justify-content: flex-end; align-items: center; }
  .cbar { width: 100%; max-width: 20px; border-radius: 2px 2px 0 0; background: var(--foreground); opacity: 0.78; transition: opacity .12s; min-height: 2px; }
  .cbar:hover { opacity: 1; }
  .chart-axis { display: flex; justify-content: space-between; font-size: 10.5px; color: var(--muted-foreground); font-family: var(--mono); padding-top: 5px; }

  /* Usage KPI Strip */
  .usage-hero {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; margin-bottom: 14px;
  }
  .u-tile { border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 10px 12px; background: var(--background); }
  .u-tile-lbl { font-size: 11px; color: var(--muted-foreground); }
  .u-tile-val { font-size: 17px; font-weight: 700; font-family: var(--mono); letter-spacing: -0.02em; margin-top: 2px; }
  .u-tile-sub { font-size: 10.5px; color: var(--muted-foreground); margin-top: 1px; font-family: var(--mono); }

  /* Briefing & Inline Forms */
  .brief-summary { font-size: 13px; line-height: 20px; color: var(--foreground); margin: 0 0 12px; }
  .brief-groups { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 10px; }
  .brief-group { border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 10px 12px; background: var(--background); }
  .brief-group-title { font-size: 12px; font-weight: 600; margin-bottom: 6px; }
  .brief-item { font-size: 12px; color: var(--muted-foreground); line-height: 18px; padding: 3px 0; display: flex; gap: 6px; align-items: flex-start; }
  .form-inline { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .field-sm {
    height: 30px; padding: 0 9px; border-radius: var(--radius-sm);
    border: 1px solid var(--input); background: var(--background); color: var(--foreground);
    font-size: 12.5px; min-width: 120px;
  }
  .field-sm:focus { outline: none; border-color: var(--ring); }
  textarea.field-area {
    width: 100%; min-height: 76px; padding: 8px 10px; border-radius: var(--radius-sm);
    border: 1px solid var(--input); background: var(--background); color: var(--foreground);
    font: 13px/20px var(--sans); resize: vertical;
  }
  textarea.field-area:focus { outline: none; border-color: var(--ring); }
  .token-callout { margin-top: 10px; padding: 10px 12px; border-radius: var(--radius-sm); border: 1px solid var(--border); background: var(--muted); display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
  .qa-answer { margin-top: 10px; padding: 10px 12px; border-radius: var(--radius-sm); border: 1px solid var(--border); background: var(--background); font-size: 13px; line-height: 20px; white-space: pre-wrap; }

  .empty { padding: 28px 16px; text-align: center; color: var(--muted-foreground); font-size: 12.5px; }
  .toast {
    position: fixed; left: 50%; bottom: calc(env(safe-area-inset-bottom) + 20px);
    transform: translate(-50%, 16px); opacity: 0; pointer-events: none;
    background: var(--btn-pri-bg); color: var(--btn-pri-fg);
    padding: 8px 14px; border-radius: var(--radius-sm); font-size: 12.5px; font-weight: 500;
    box-shadow: 0 6px 20px rgba(0,0,0,0.18); z-index: 60;
    transition: opacity .16s ease, transform .16s ease;
  }
  .toast.show { opacity: 1; transform: translate(-50%, 0); }

  .hidden { display: none !important; }
  .spin { animation: spin .7s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
`;

function buildPortalAppScript(isAdmin: boolean): string {
  return `let STATE = null;
let SELECTED_LINE = 'ALL';
let SELECTED_ENV = 'ALL';
let THREAD_MODE = 'active';
let THREAD_VIEW = 'grouped';
let THREAD_PROJECT_FILTER = 'ALL';
let UI_MODE = 'unified';
let THREAD_LIMIT = 100;
let USAGE_RANGE = 'all';
let USAGE_HOST = 'ALL';
let USAGE_DATA = null;
let CURRENT_TAB = ${isAdmin ? "'projects'" : "'fleet'"};
const DEFAULT_TAB = ${isAdmin ? "'projects'" : "'fleet'"};
let VOICE_CATALOG = null;
let BRIEFING_OPEN = true;
let toastTimer = null;
let THREADS_LOADED = false;
let USAGE_TAB_LOADED = false;
let FLEET_LOADED = false;
let _threadsLoading = false;
let _usageTabLoading = false;
let _fleetLoading = false;

const IS_ADMIN_PAGE = ${isAdmin ? "true" : "false"};
const STATE_CACHE_KEY = 't3_portal_bootstrap_v3:' + (IS_ADMIN_PAGE ? 'admin' : 'user');
const TAB_TITLES = ${isAdmin ? `{
  projects: '项目与主线',
  threads: '实时线程',
  usage: '用量与额度',
  voice: 'G14 语音中心',
  fleet: '机群、用户与运维',
}` : `{
  fleet: '节点与状态面板',
}`};

const THEME_ICONS = {
  system: '<svg class="ico" viewBox="0 0 24 24"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>',
  light: '<svg class="ico" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>',
  dark: '<svg class="ico" viewBox="0 0 24 24"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>',
};

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function hashHue(key) {
  const s = String(key || 'default');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h) % 10;
}

function monogramOf(title) {
  const clean = String(title || '?').replace(/[^a-zA-Z0-9\u4e00-\u9fa5]+/g, ' ').trim();
  if (!clean) return 'T3';
  const parts = clean.split(/\\s+/);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

function fmtRelTime(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return String(iso).slice(0, 16).replace('T', ' ');
  const diff = Math.max(0, Date.now() - ts);
  const m = Math.floor(diff / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return m + 'm前';
  const h = Math.floor(m / 60);
  if (h < 24) return h + 'h前';
  const d = Math.floor(h / 24);
  if (d < 30) return d + 'd前';
  return String(iso).slice(5, 10);
}

function fmtTokens(n) {
  const v = Number(n || 0);
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(1) + 'K';
  return String(Math.round(v));
}

function fmtTokensZh(n) {
  const v = Number(n || 0);
  if (v >= 1e8) return (v / 1e8).toFixed(2) + ' 亿';
  if (v >= 1e4) return (v / 1e4).toFixed(1) + ' 万';
  return v.toLocaleString();
}

function projectPillHtml(title, projectKey, clickable = true) {
  const hue = hashHue(projectKey || title);
  const mono = monogramOf(title);
  if (clickable && projectKey) {
    return \`<button type="button" class="proj-pill ph-\${hue}" onclick="event.stopPropagation();jumpToProjectThreads('\${esc(projectKey)}')" title="筛选项目：\${esc(title)}"><span class="proj-pill-m">\${esc(mono)}</span><span class="proj-pill-t">\${esc(title)}</span></button>\`;
  }
  return \`<span class="proj-pill ph-\${hue}" title="\${esc(title)}"><span class="proj-pill-m">\${esc(mono)}</span><span class="proj-pill-t">\${esc(title)}</span></span>\`;
}

function toast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

function applyTheme(mode) {
  const dark = mode === 'dark' || (mode === 'system' && matchMedia('(prefers-color-scheme:dark)').matches);
  document.documentElement.classList.toggle('dark', dark);
  document.documentElement.dataset.appearanceMode = mode;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', dark ? '#000000' : '#fafafa');
  try {
    localStorage.setItem('t3code:theme-appearance-mode', mode);
    localStorage.setItem('t3code:theme', mode);
  } catch {}
  const btn = document.getElementById('theme-btn');
  if (btn) {
    btn.innerHTML = THEME_ICONS[mode] || THEME_ICONS.system;
    btn.title = '外观：' + (mode === 'system' ? '跟随系统' : (mode === 'dark' ? '深色' : '浅色'));
  }
}

function cycleTheme() {
  const cur = document.documentElement.dataset.appearanceMode || 'system';
  const next = cur === 'system' ? 'light' : (cur === 'light' ? 'dark' : 'system');
  applyTheme(next);
  toast('外观已切换为：' + (next === 'system' ? '跟随系统' : (next === 'dark' ? '深色' : '浅色')));
}

function toggleSidebar(force) {
  const sb = document.getElementById('sidebar');
  const sc = document.getElementById('scrim');
  const open = typeof force === 'boolean' ? force : !sb.classList.contains('open');
  sb.classList.toggle('open', open);
  sc.classList.toggle('open', open);
}

function showTab(name) {
  const isAdmin = IS_ADMIN_PAGE && (!STATE || STATE.me?.role === 'admin');
  if (!isAdmin && (name === 'usage' || name === 'voice' || name === 'projects' || name === 'threads')) {
    name = DEFAULT_TAB;
  }
  const targetSec = document.getElementById('tab-' + name);
  if (!targetSec) {
    name = DEFAULT_TAB;
  }
  CURRENT_TAB = name;
  for (const sec of document.querySelectorAll('.container > section')) sec.classList.add('hidden');
  document.getElementById('tab-' + name)?.classList.remove('hidden');
  for (const b of document.querySelectorAll('.sb-item[data-tab]')) {
    b.classList.toggle('active', b.dataset.tab === name);
  }
  document.getElementById('tb-title').textContent = TAB_TITLES[name] || '工作台';
  toggleSidebar(false);
  if (name === 'threads') {
    if (!THREADS_LOADED) void ensureThreadsLoaded(false);
    else if (STATE) renderThreads();
  } else if (name === 'usage' && isAdmin) {
    if (!USAGE_TAB_LOADED) void ensureUsageLoaded(false);
    else if (STATE) renderUsage();
  } else if (name === 'fleet') {
    if (STATE) renderFleet();
    if (!FLEET_LOADED) void ensureFleetLoaded(false);
  } else if (name === 'voice' && isAdmin) {
    if (!VOICE_CATALOG) void loadVoiceCatalog();
  }
}

async function ensureThreadsLoaded(force = false) {
  if (_threadsLoading) return;
  if (!force && THREADS_LOADED) {
    if (STATE) renderThreads();
    return;
  }
  _threadsLoading = true;
  const container = document.getElementById('threads-list');
  if (!THREADS_LOADED && container && (!STATE?.threads || STATE.threads.length === 0)) {
    container.innerHTML = '<div class="section-box empty">正在加载实时线程...</div>';
  }
  try {
    const res = await fetch('/_portal/api/threads' + (force ? '?fresh=1' : ''));
    if (res.status === 401) { location.href = '/_portal/login'; return; }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (!STATE) STATE = {};
    STATE.threads = Array.isArray(data.threads) ? data.threads : [];
    if (typeof data.totalThreadCount === 'number') STATE.totalThreadCount = data.totalThreadCount;
    if (typeof data.activeThreadCount === 'number') STATE.activeThreadCount = data.activeThreadCount;
    THREADS_LOADED = true;
    syncEnvFilters();
    renderThreads();
  } catch {
    if (container && !THREADS_LOADED) {
      container.innerHTML = '<div class="section-box empty">加载线程失败 <button type="button" class="btn sm" onclick="ensureThreadsLoaded(true)">重试</button></div>';
    }
  } finally {
    _threadsLoading = false;
  }
}

async function ensureUsageLoaded(force = false) {
  if (!IS_ADMIN_PAGE || _usageTabLoading) return;
  if (!force && USAGE_TAB_LOADED) {
    if (STATE) renderUsage();
    return;
  }
  _usageTabLoading = true;
  try {
    const res = await fetch('/_portal/api/portal-tab/usage' + (force ? '?fresh=1' : ''));
    if (res.status === 401) { location.href = '/_portal/login'; return; }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (!STATE) STATE = {};
    if (Array.isArray(data.subscriptions)) STATE.subscriptions = data.subscriptions;
    if ('cx2ccUsage' in data) STATE.cx2ccUsage = data.cx2ccUsage;
    if (data.usageLedger) {
      STATE.usageLedger = data.usageLedger;
      if (USAGE_RANGE === 'all' && USAGE_HOST === 'ALL') USAGE_DATA = data.usageLedger;
    }
    USAGE_TAB_LOADED = true;
    renderUsage();
  } catch {} finally {
    _usageTabLoading = false;
  }
}

async function ensureFleetLoaded(force = false) {
  if (_fleetLoading) return;
  if (!force && FLEET_LOADED) {
    if (STATE) renderFleet();
    return;
  }
  _fleetLoading = true;
  try {
    const res = await fetch('/_portal/api/portal-tab/fleet');
    if (res.status === 401) { location.href = '/_portal/login'; return; }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (!STATE) STATE = {};
    if (data.memory) STATE.memory = data.memory;
    if (Array.isArray(data.downloads)) STATE.downloads = data.downloads;
    if (data.push) STATE.push = data.push;
    if (Array.isArray(data.accounts)) STATE.accounts = data.accounts;
    if (Array.isArray(data.cliGrants)) STATE.cliGrants = data.cliGrants;
    if (Array.isArray(data.events)) STATE.events = data.events;
    if (typeof data.webhookConfigured === 'boolean') STATE.webhookConfigured = data.webhookConfigured;
    FLEET_LOADED = true;
    renderFleet();
  } catch {} finally {
    _fleetLoading = false;
  }
}

function jumpToProjectThreads(projectKey) {
  THREAD_PROJECT_FILTER = projectKey || 'ALL';
  THREAD_MODE = 'all';
  const sel = document.getElementById('thr-proj-filter');
  if (sel) sel.value = THREAD_PROJECT_FILTER;
  for (const button of document.querySelectorAll('#thr-seg button')) {
    button.classList.toggle('active', button.dataset.mode === THREAD_MODE);
  }
  showTab('threads');
  if (THREADS_LOADED) renderThreads();
}

function setThreadMode(mode) {
  THREAD_MODE = mode;
  for (const b of document.querySelectorAll('#thr-seg button')) {
    b.classList.toggle('active', b.dataset.mode === mode);
  }
  renderThreads();
}

function setThreadView(view) {
  THREAD_VIEW = view;
  for (const b of document.querySelectorAll('#thr-view-seg button')) {
    b.classList.toggle('active', b.dataset.view === view);
  }
  renderThreads();
}

function setThreadProjectFilter(val) {
  THREAD_PROJECT_FILTER = val || 'ALL';
  renderThreads();
}

async function copyCmd(btn, text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制到剪贴板');
    const orig = btn.textContent;
    btn.textContent = '已复制';
    setTimeout(() => { btn.textContent = orig; }, 1400);
  } catch {
    toast('复制失败，请手动选中复制');
  }
}

function openThreadUrl(envId, threadId) {
  const params = new URLSearchParams({ envId });
  if (threadId) params.set('threadId', threadId);
  return '/_portal/open-thread?' + params.toString();
}

function navigateToT3(envId, t3EnvId, threadId = '') {
  const env = (STATE?.environments || []).find(e => e.id === envId);
  if (env && (!env.online || env.stale)) {
    toast(env.label + ' 离线，显示的是最后同步的数据');
    showTab('fleet');
    return;
  }
  const path = threadId && t3EnvId
    ? '/' + encodeURIComponent(t3EnvId) + '/' + encodeURIComponent(threadId)
    : '/';
  // Only the fork's T3 client embeds the Portal (Workbench modal); it routes the path itself in
  // either mode, while a sandboxed frame cannot navigate the top window.
  if (window.parent !== window) {
    if (!threadId || t3EnvId) {
      window.parent.postMessage({ type: 't3-companion:navigate', path }, '*');
      return;
    }
  }
  if (UI_MODE === 'classic') {
    const target = openThreadUrl(envId, threadId);
    if (window.parent !== window) window.open(target, '_top');
    else location.href = target;
    return;
  }
  if (threadId && !t3EnvId) {
    const target = openThreadUrl(envId, threadId);
    if (window.parent !== window) window.open(target, '_top');
    else location.href = target;
    return;
  }
  if (window.parent !== window) window.parent.postMessage({ type: 't3-companion:navigate', path }, '*');
  else location.href = path;
}

function openThread(envId, t3EnvId, threadId) {
  if (!threadId) return;
  navigateToT3(envId, t3EnvId, threadId);
}

function openProjectInT3(envId, t3EnvId, threadId) {
  if (!threadId) {
    toast('该项目暂无会话');
    return;
  }
  navigateToT3(envId, t3EnvId, threadId);
}

function enterMachine(envId) {
  if (!envId) {
    toast('尚未分配执行机，请联系管理员');
    return;
  }
  const env = (STATE?.environments || []).find(e => e.id === envId);
  navigateToT3(envId, env?.t3EnvironmentId || '', '');
}

async function switchEnv(envId, redirectToIde = true) {
  if (redirectToIde) enterMachine(envId);
  else {
    SELECTED_ENV = envId;
    syncEnvFilters();
    renderProjects();
    renderThreads();
  }
}

function selectEnvFilter(envId) {
  SELECTED_ENV = envId || 'ALL';
  syncEnvFilters();
  renderProjects();
  renderThreads();
}

function syncEnvFilters() {
  const envSelect = document.getElementById('thr-env-filter');
  const envs = STATE?.environments || [];
  if (envSelect) {
    envSelect.innerHTML = ['<option value="ALL">全部执行机</option>']
      .concat(envs.map(e => \`<option value="\${esc(e.id)}">\${esc(e.label)}</option>\`)).join('');
    envSelect.value = SELECTED_ENV;
  }
  const projectSelect = document.getElementById('thr-proj-filter');
  if (projectSelect) {
    const threads = (STATE?.threads || []).filter(t => SELECTED_ENV === 'ALL' || t.envId === SELECTED_ENV);
    const projects = (STATE?.projects || []).filter(p => SELECTED_ENV === 'ALL' || p.envId === SELECTED_ENV);
    const options = ['<option value="ALL">全部项目</option>']
      .concat(projects.map(p => \`<option value="\${esc(p.projectKey)}">\${esc(p.title)}</option>\`));
    if (threads.some(t => !t.projectKey)) options.push('<option value="UNLINKED">未关联项目</option>');
    projectSelect.innerHTML = options.join('');
    if (THREAD_PROJECT_FILTER !== 'ALL' && THREAD_PROJECT_FILTER !== 'UNLINKED' &&
        !projects.some(p => p.projectKey === THREAD_PROJECT_FILTER)) THREAD_PROJECT_FILTER = 'ALL';
    projectSelect.value = THREAD_PROJECT_FILTER;
  }
}

async function setUiMode(mode) {
  const response = await fetch('/_portal/api/ui-mode', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode }),
  });
  if (!response.ok) {
    toast('界面模式保存失败');
    return;
  }
  location.reload();
}

async function refreshProjectDigest(envId, projectId, btn) {
  if (btn) { btn.disabled = true; btn.textContent = '摘要中...'; }
  try {
    const res = await fetch('/_portal/api/digests/refresh-project', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ envId, projectId }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { toast('生成失败：' + (data.error || res.status)); return; }
    toast('项目 AI 摘要已更新');
    await loadAll();
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '刷新摘要'; }
  }
}

async function saveUserBinding(username) {
  const sel = document.getElementById('bind-' + username);
  if (!sel) return;
  const res = await fetch('/_portal/api/admin/user-binding', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, envId: sel.value }),
  });
  if (res.ok) { toast('已保存 ' + username + ' → ' + sel.value.toUpperCase()); await loadAll(); }
  else toast('保存失败');
}

async function assignProjectLine(projectKey, selectEl) {
  const lineId = selectEl.value;
  const res = await fetch('/_portal/api/projects/assign-line', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ projectKey, lineId }),
  });
  if (res.ok) { toast('已更新主线归属'); await loadAll(); }
  else toast('更新失败');
}

function toggleBriefingBody() {
  BRIEFING_OPEN = !BRIEFING_OPEN;
  document.getElementById('briefing-body')?.classList.toggle('hidden', !BRIEFING_OPEN);
  const btn = document.getElementById('brief-toggle-btn');
  if (btn) btn.textContent = BRIEFING_OPEN ? '收起' : '展开';
}

function toggleAddLine(force) {
  const box = document.getElementById('add-line-box');
  if (!box) return;
  const show = typeof force === 'boolean' ? force : box.classList.contains('hidden');
  box.classList.toggle('hidden', !show);
  if (show) document.getElementById('new-line-name')?.focus();
}

async function createWorkLine() {
  const name = (document.getElementById('new-line-name')?.value || '').trim();
  const parentId = document.getElementById('new-line-parent')?.value || '';
  if (!name) { toast('请输入主线名称'); return; }
  const res = await fetch('/_portal/api/work-lines', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, parentId: parentId || null }),
  });
  if (res.ok) {
    document.getElementById('new-line-name').value = '';
    toggleAddLine(false);
    toast('已创建主线：' + name);
    await loadAll();
  } else {
    toast('创建失败');
  }
}

async function generateBriefing() {
  const btn = document.getElementById('brief-gen-btn');
  if (btn) { btn.disabled = true; btn.textContent = '生成中...'; }
  try {
    const res = await fetch('/_portal/api/briefing/generate', { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { toast('生成失败：' + (data.error || res.status)); return; }
    toast('AI 简报已更新');
    await loadAll();
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '生成最新简报'; }
  }
}

${isAdmin ? `function renderBriefing() {
  const panel = document.getElementById('briefing-panel');
  if (!panel) return;
  const b = STATE.workOverview?.briefing;
  if (STATE.me.role !== 'admin') { panel.classList.add('hidden'); return; }
  panel.classList.remove('hidden');
  const meta = document.getElementById('brief-meta');
  const body = document.getElementById('briefing-body');
  if (!b || !b.summary) {
    meta.textContent = '未生成';
    body.innerHTML = '<div style="color:var(--muted-foreground);font-size:12.5px">点击右上角「生成最新简报」，由 ECS LLM 汇总当前全部活跃线程与项目态势。</div>';
    return;
  }
  const ts = b.generatedAt ? new Date(b.generatedAt).toLocaleString('zh-CN', { hour12: false }) : '';
  meta.textContent = (b.model || 'LLM') + (ts ? ' · ' + ts : '');
  const groups = Array.isArray(b.groups) ? b.groups : [];
  body.innerHTML = \`<p class="brief-summary">\${esc(b.summary)}</p>
    \${groups.length ? \`<div class="brief-groups">\${groups.map(g => \`<div class="brief-group">
      <div class="brief-group-title">\${esc(g.title || '要点')}</div>
      \${(g.items || []).slice(0, 6).map(it => \`<div class="brief-item">
        <span class="dot \${it.priority === 'high' ? 'warn' : ''}" style="margin-top:6px"></span>
        <span>\${esc(it.text || '')}</span>
      </div>\`).join('')}
    </div>\`).join('')}</div>\` : ''}\`;
}` : "function renderBriefing() {}"}

${isAdmin ? `// --- Voice Hub (G14 VoxCPM2 + CAM++ + QA) ---
async function loadVoiceCatalog() {
  if (STATE?.me?.role !== 'admin') return;
  try {
    const res = await fetch('/_portal/api/voice/catalog');
    if (!res.ok) return;
    VOICE_CATALOG = await res.json();
    const upEl = document.getElementById('voice-upstream-detail');
    if (upEl) {
      upEl.innerHTML = \`<code class="inline">\${esc(VOICE_CATALOG.upstreamHost || '127.0.0.1:15389')}</code>\` +
        (VOICE_CATALOG.lanAccess?.url ? \` · LAN 直连 <code class="inline">\${esc(VOICE_CATALOG.lanAccess.url)}</code>\` : '');
    }
    const vpEl = document.getElementById('voice-vp-detail');
    if (vpEl) {
      const qwen = VOICE_CATALOG.qwenRealtimeReady ? '<span class="badge ok">Qwen Realtime WS 就绪</span>' : '<span class="badge">Qwen Realtime 未配置</span>';
      const qa = VOICE_CATALOG.voiceQaReady ? '<span class="badge ok">Voice Q&amp;A 就绪</span>' : '<span class="badge">Voice Q&amp;A 未配置</span>';
      const vp = (VOICE_CATALOG.voiceprintCount || 0) > 0
        ? \`<span class="badge ok">CAM++ 声纹 \${VOICE_CATALOG.voiceprintCount} 条\${VOICE_CATALOG.ownVoiceprintCount ? ' (含本台录入 ' + VOICE_CATALOG.ownVoiceprintCount + ')' : ''}</span>\`
        : '<span class="badge">未录入声纹</span>';
      vpEl.innerHTML = \`<div style="display:flex;gap:6px;flex-wrap:wrap">\${vp}\${qwen}\${qa}</div>\`;
    }
    renderVoiceSelect();
  } catch {}
}

function renderVoiceSelect() {
  const sel = document.getElementById('voice-select');
  if (!sel || !VOICE_CATALOG) return;
  const q = (document.getElementById('voice-search')?.value || '').trim().toLowerCase();
  const def = VOICE_CATALOG.defaultVoice || 'manbo';
  const cur = sel.value || def;
  const list = (VOICE_CATALOG.voices || []).filter(v =>
    !q || v.id.toLowerCase().includes(q) || v.name.toLowerCase().includes(q) || (v.subtitle || '').toLowerCase().includes(q)
  );
  sel.innerHTML = list.map(v => \`<option value="\${esc(v.id)}" \${v.id === cur ? 'selected' : ''}>\${esc(v.name)} (\${esc(v.id)})\${v.subtitle ? ' · ' + esc(v.subtitle) : ''}</option>\`).join('')
    || '<option value="manbo">无匹配声线</option>';
}

async function saveDefaultVoice() {
  const voice = document.getElementById('voice-select')?.value;
  if (!voice) return;
  const res = await fetch('/_portal/api/voice/preferences', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ defaultVoice: voice }),
  });
  if (res.ok) {
    if (VOICE_CATALOG) VOICE_CATALOG.defaultVoice = voice;
    toast('已设置默认声线：' + voice);
  } else toast('保存失败');
}

async function synthesizeVoice(overrideText) {
  const text = String(overrideText ?? document.getElementById('voice-text')?.value ?? '').trim();
  const voice = document.getElementById('voice-select')?.value || VOICE_CATALOG?.defaultVoice || 'manbo';
  if (!text) { toast('请输入待合成文本'); return; }
  const btn = document.getElementById('voice-synth-btn');
  if (btn) { btn.disabled = true; btn.textContent = '合成中...'; }
  try {
    const res = await fetch('/_portal/api/voice/tts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, voice }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      toast('合成失败：' + (err.error || res.status));
      return;
    }
    const blob = await res.blob();
    const audio = document.getElementById('voice-audio');
    if (audio) {
      if (audio.dataset.objUrl) URL.revokeObjectURL(audio.dataset.objUrl);
      const u = URL.createObjectURL(blob);
      audio.dataset.objUrl = u;
      audio.src = u;
      audio.classList.remove('hidden');
      audio.play().catch(() => {});
    }
    const up = res.headers.get('x-voice-upstream') || 'G14';
    toast('G14 合成完成 (' + Math.round(blob.size / 1024) + ' KB · ' + up + ')');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '合成并试听'; }
  }
}

async function enrollVoiceprint() {
  const btn = document.getElementById('vp-rec-btn');
  const badge = document.getElementById('vp-enroll-badge');
  if (!navigator.mediaDevices?.getUserMedia) {
    toast('当前浏览器不支持麦克风录制（需 HTTPS）');
    return;
  }
  let stream = null;
  try {
    if (btn) { btn.disabled = true; btn.textContent = '请说话 (4秒)...'; }
    if (badge) { badge.className = 'badge warn'; badge.textContent = '录音中...'; }
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const src = ctx.createMediaStreamSource(stream);
    const proc = ctx.createScriptProcessor(4096, 1, 1);
    const chunks = [];
    proc.onaudioprocess = (ev) => {
      chunks.push(new Float32Array(ev.inputBuffer.getChannelData(0)));
    };
    src.connect(proc);
    proc.connect(ctx.destination);
    await new Promise(r => setTimeout(r, 4000));
    proc.disconnect();
    src.disconnect();
    const origRate = ctx.sampleRate || 48000;
    await ctx.close();
    stream.getTracks().forEach(t => t.stop());

    // Downsample to 16kHz s16le mono PCM
    const totalLen = chunks.reduce((a, c) => a + c.length, 0);
    const merged = new Float32Array(totalLen);
    let off = 0;
    for (const c of chunks) { merged.set(c, off); off += c.length; }
    const ratio = origRate / 16000;
    const outLen = Math.floor(merged.length / ratio);
    const pcm = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const s = Math.max(-1, Math.min(1, merged[Math.floor(i * ratio)] || 0));
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }

    if (badge) badge.textContent = 'G14 提取声纹中...';
    const res = await fetch('/_portal/api/voice/speaker/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: pcm.buffer,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (badge) { badge.className = 'badge bad'; badge.textContent = '录入失败'; }
      toast('声纹录入失败：' + (data.error || res.status));
      return;
    }
    if (badge) { badge.className = 'badge ok'; badge.textContent = '已录入 ' + data.dim + ' 维 (共 ' + data.count + ' 条)'; }
    toast('CAM++ 声纹录入成功！');
    await loadVoiceCatalog();
  } catch (err) {
    if (badge) { badge.className = 'badge bad'; badge.textContent = '权限或设备异常'; }
    toast('录音失败：' + (err?.message || err));
  } finally {
    if (stream) stream.getTracks().forEach(t => t.stop());
    if (btn) { btn.disabled = false; btn.textContent = '开始录制 4 秒声纹'; }
  }
}

async function clearVoiceprint() {
  const res = await fetch('/_portal/api/voice/speaker', { method: 'DELETE' });
  if (res.ok) { toast('已清除本台自录声纹'); await loadVoiceCatalog(); }
}

async function askVoiceQa() {
  const input = document.getElementById('voice-qa-input');
  const question = (input?.value || '').trim();
  if (!question) { toast('请输入问题'); return; }
  const btn = document.getElementById('voice-qa-btn');
  const box = document.getElementById('voice-qa-result');
  if (btn) { btn.disabled = true; btn.textContent = '思考中...'; }
  try {
    const res = await fetch('/_portal/api/voice/qa', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { toast('问答失败：' + (data.error || res.status)); return; }
    if (box) {
      box.classList.remove('hidden');
      box.innerHTML = \`<div>\${esc(data.answer || '')}</div>
        <div style="margin-top:8px;display:flex;align-items:center;justify-content:space-between;gap:8px">
          <span style="font-size:11px;color:var(--muted-foreground);font-family:var(--mono)">模型：\${esc(data.model || 'LLM')}</span>
          <button type="button" class="btn xs" onclick="synthesizeVoice(\${JSON.stringify(data.answer || '')})">用 G14 朗读</button>
        </div>\`;
    }
    if (document.getElementById('voice-qa-autospeak')?.checked && data.answer) {
      void synthesizeVoice(data.answer);
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '提问'; }
  }
}` : ""}

// --- Web Push (VAPID) ---
function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function updatePushBadge() {
  const badge = document.getElementById('push-status-badge');
  if (!badge) return;
  const srvCount = STATE?.push?.subscriptionCount || 0;
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    badge.className = 'badge';
    badge.textContent = '浏览器不支持 Push · 服务端已订阅 ' + srvCount;
    return;
  }
  try {
    const reg = await navigator.serviceWorker.getRegistration('/');
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    if (sub) {
      badge.className = 'badge ok';
      badge.textContent = '本设备已订阅 · 共 ' + Math.max(1, srvCount) + ' 台设备';
    } else {
      badge.className = 'badge';
      badge.textContent = '本设备未订阅 · 服务端已订阅 ' + srvCount + ' 台';
    }
  } catch {
    badge.textContent = '服务端已订阅 ' + srvCount + ' 台';
  }
}

async function enableWebPush() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    toast('当前浏览器不支持 Web Push');
    return;
  }
  try {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { toast('通知权限被拒绝'); return; }
    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;
    const keyRes = await fetch('/_portal/api/push/vapid-public-key');
    const { publicKey } = await keyRes.json();
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
    }
    const saveRes = await fetch('/_portal/api/push/subscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(sub.toJSON()),
    });
    if (!saveRes.ok) { toast('保存订阅失败'); return; }
    toast('已开启本设备 Web Push 锁屏推送');
    await loadAll();
  } catch (err) {
    toast('开启推送失败：' + (err?.message || err));
  }
}

async function disableWebPush() {
  try {
    const reg = await navigator.serviceWorker.getRegistration('/');
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    if (sub) {
      await fetch('/_portal/api/push/subscribe', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint: sub.endpoint }),
      });
      await sub.unsubscribe();
      toast('已退订本设备推送');
      await loadAll();
    } else {
      toast('本设备当前未订阅');
    }
  } catch (err) {
    toast('退订失败：' + (err?.message || err));
  }
}

async function sendTestPush() {
  const res = await fetch('/_portal/api/push/test', { method: 'POST' });
  const data = await res.json().catch(() => ({}));
  if (res.ok) toast('测试推送完成：成功 ' + (data.sent || 0) + '，失败 ' + (data.failed || 0));
  else toast('推送失败');
}

// --- Personal Memory ---
async function saveUserMemory() {
  const btn = document.getElementById('memory-save-btn');
  const memory = document.getElementById('memory-text')?.value || '';
  if (btn) { btn.disabled = true; btn.textContent = '保存中...'; }
  try {
    const res = await fetch('/_portal/api/memory', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ memory }),
    });
    if (res.ok) { toast('个人跨会话记忆已保存'); await loadAll(); }
    else toast('保存失败');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '保存个人记忆'; }
  }
}

// --- Admin User / Token / Webhook / CLI Subscription Grants ---
async function saveCliGrant(envId, providerId) {
  const modeEl = document.getElementById('grant-mode-' + envId + '-' + providerId);
  const enEl = document.getElementById('grant-en-' + envId + '-' + providerId);
  const mode = modeEl ? modeEl.value : 'shared_from_admin';
  const enabled = enEl ? enEl.checked : true;
  const res = await fetch('/_portal/api/admin/cli-grants', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ envId, providerId, mode, enabled, sourceEnvId: 'vircs' }),
  });
  if (res.ok) {
    toast('已更新 ' + envId + ' / ' + providerId + ' 授权策略（宿主机将自动同步）');
    await loadAll();
  } else {
    const err = await res.json().catch(() => ({}));
    toast('更新失败：' + (err.error || res.status));
  }
}

async function refreshAllProviders() {
  const btn = document.getElementById('refresh-providers-btn');
  if (btn) { btn.disabled = true; btn.textContent = '刷新中...'; }
  try {
    const res = await fetch('/_portal/api/admin/refresh-providers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    if (res.ok) {
      toast(STATE?.me?.role === 'admin' ? '已触发全机群 Provider / 模型 / 用量刷新' : '已刷新我的执行机 Provider 状态');
      await loadAll();
    } else {
      toast('刷新失败', 'err');
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '刷新全部 Provider'; }
  }
}

async function createStandaloneUser() {
  const username = (document.getElementById('nu-name')?.value || '').trim();
  const password = document.getElementById('nu-pass')?.value || '';
  const role = document.getElementById('nu-role')?.value || 'user';
  const envId = document.getElementById('nu-env')?.value || (STATE.environments?.[0]?.id || '');
  const res = await fetch('/_portal/api/admin/users', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password, role, envId }),
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok) {
    document.getElementById('nu-name').value = '';
    document.getElementById('nu-pass').value = '';
    toast('已创建账号 ' + data.username + ' → ' + data.envId.toUpperCase());
    await loadAll();
  } else {
    toast(data.error || '创建失败');
  }
}

async function issueUserToken(username) {
  const res = await fetch('/_portal/api/admin/tokens', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, name: 'portal-' + new Date().toISOString().slice(0, 10) }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { toast('签发失败'); return; }
  const box = document.getElementById('issued-token-box');
  if (box) {
    box.classList.remove('hidden');
    box.innerHTML = \`<div style="min-width:0;flex:1">
      <div style="font-size:12px;font-weight:600">已为 \${esc(username)} 签发独立 API Token（仅显示一次）</div>
      <div style="font-family:var(--mono);font-size:11.5px;word-break:break-all;margin-top:4px" id="new-tok-val">\${esc(data.token)}</div>
    </div>
    <button type="button" class="btn sm pri" onclick="copyCmd(this, document.getElementById('new-tok-val').textContent)">复制 Token</button>\`;
  }
  toast('已签发 API Token');
}

async function saveWebhook(test = false) {
  const webhookUrl = (document.getElementById('webhook-url')?.value || '').trim();
  const res = await fetch('/_portal/api/settings/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ webhookUrl, test }),
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok) {
    toast(test ? '已保存并发送测试提醒' : 'Webhook 配置已保存');
    await loadAll();
  } else {
    toast(data.error || '保存失败');
  }
}

function selectLine(id) {
  SELECTED_LINE = id;
  renderLines();
  renderProjects();
}

function renderSidebarEnvs() {
  const envs = STATE.environments || [];
  if (!envs.length) {
    document.getElementById('sb-envs').innerHTML = '<div class="sb-item" style="cursor:default">尚未分配执行机，请联系管理员</div>';
    return;
  }
  const envCount = envs.reduce((count, env) => count + (STATE.projects || []).filter(p => p.envId === env.id).length, 0);
  const allRow = \`<button type="button" class="sb-item \${SELECTED_ENV === 'ALL' ? 'active' : ''}" onclick="selectEnvFilter('ALL')"><span class="sb-item-l">全部执行机</span><span class="sb-cnt">\${envCount}</span></button>\`;
  const rows = envs.map(e => \`<div style="display:flex;align-items:center;gap:4px">
    <button type="button" class="sb-item \${SELECTED_ENV === e.id ? 'active' : ''}" style="flex:1;min-width:0;opacity:\${e.stale ? '.62' : '1'}" onclick="selectEnvFilter('\${esc(e.id)}')" title="\${esc(e.label)}">
      <span class="sb-item-l"><span class="dot \${e.online ? 'ok' : ''}"></span><span>\${esc(e.label)}</span></span>
      <span class="sb-cnt" title="\${e.stale ? '最后同步 ' + esc(fmtRelTime(new Date(e.staleSince).toISOString())) : ''}">\${e.online && !e.stale ? (e.threadCount ?? 0) + ' 会话' : '离线'}</span>
    </button>
    \${e.online && !e.stale ? \`<button type="button" class="btn xs" onclick="enterMachine('\${esc(e.id)}')" title="在 T3 中打开这台执行机">进入</button>\` : ''}
  </div>\`).join('');
  document.getElementById('sb-envs').innerHTML = allRow + rows;
  syncEnvFilters();
}

function renderLines() {
  const lines = STATE.workOverview?.lines || [];
  const isAdmin = STATE.me.role === 'admin';
  const hideLinesRail = !isAdmin && lines.length === 0;
  const railEl = document.getElementById('lines-rail');
  const chipsEl = document.getElementById('lines-chips');
  const layoutEl = document.getElementById('proj-layout');
  if (railEl) railEl.classList.toggle('hidden', hideLinesRail);
  if (chipsEl) chipsEl.style.display = hideLinesRail ? 'none' : '';
  if (layoutEl) layoutEl.style.gridTemplateColumns = hideLinesRail ? 'minmax(0, 1fr)' : '';
  if (hideLinesRail) return;
  const mainLines = lines.filter(l => !l.parentId);
  const byParent = {};
  for (const l of lines) {
    if (l.parentId) (byParent[l.parentId] = byParent[l.parentId] || []).push(l);
  }
  const projects = STATE.projects || [];
  const countDirect = {};
  for (const p of projects) {
    if (p.lineId) countDirect[p.lineId] = (countDirect[p.lineId] || 0) + 1;
  }
  const countMain = (mId) => (countDirect[mId] || 0) + (byParent[mId] || []).reduce((acc, s) => acc + (countDirect[s.id] || 0), 0);
  const unassignedCount = projects.filter(p => !p.lineId).length;
  document.getElementById('line-total').textContent = lines.length;

  let rail = \`<button type="button" class="line-btn \${SELECTED_LINE==='ALL'?'active':''}" onclick="selectLine('ALL')"><span>全部项目</span><span class="sb-cnt">\${projects.length}</span></button>\`;
  rail += \`<button type="button" class="line-btn \${SELECTED_LINE==='UNASSIGNED'?'active':''}" onclick="selectLine('UNASSIGNED')"><span>未归类</span><span class="sb-cnt">\${unassignedCount}</span></button>\`;
  for (const m of mainLines) {
    const mc = countMain(m.id);
    rail += \`<button type="button" class="line-btn \${SELECTED_LINE===m.id?'active':''}" onclick="selectLine('\${esc(m.id)}')"><span>\${esc(m.name)}</span>\${mc > 0 ? \`<span class="sb-cnt">\${mc}</span>\` : ''}</button>\`;
    for (const s of (byParent[m.id] || [])) {
      const sc = countDirect[s.id] || 0;
      rail += \`<button type="button" class="line-btn sub \${SELECTED_LINE===s.id?'active':''}" onclick="selectLine('\${esc(s.id)}')"><span>\${esc(s.name)}</span>\${sc > 0 ? \`<span class="sb-cnt">\${sc}</span>\` : ''}</button>\`;
    }
  }
  document.getElementById('lines-tree').innerHTML = rail;

  let chips = \`<button type="button" class="chip \${SELECTED_LINE==='ALL'?'active':''}" onclick="selectLine('ALL')">全部 (\${projects.length})</button>\`;
  chips += \`<button type="button" class="chip \${SELECTED_LINE==='UNASSIGNED'?'active':''}" onclick="selectLine('UNASSIGNED')">未归类 (\${unassignedCount})</button>\`;
  for (const m of mainLines) {
    const mc = countMain(m.id);
    chips += \`<button type="button" class="chip \${SELECTED_LINE===m.id?'active':''}" onclick="selectLine('\${esc(m.id)}')">\${esc(m.name)}\${mc > 0 ? ' (' + mc + ')' : ''}</button>\`;
  }
  document.getElementById('lines-chips').innerHTML = chips;
  const parentSel = document.getElementById('new-line-parent');
  if (parentSel) {
    parentSel.innerHTML = '<option value="">作为顶级主线</option>' +
      mainLines.map(m => \`<option value="\${esc(m.id)}">挂在：\${esc(m.name)}</option>\`).join('');
  }
  if (STATE.me.role !== 'admin') document.getElementById('add-line-toggle')?.classList.add('hidden');
}

function renderProjects() {
  const q = (document.getElementById('proj-search').value || '').trim().toLowerCase();
  const lines = STATE.workOverview?.lines || [];
  const childIdsOf = (pid) => lines.filter(l => l.parentId === pid).map(l => l.id);
  const envs = STATE.environments || [];
  const allProjs = STATE.projects || [];

  const envChipsEl = document.getElementById('env-filter-chips');
  if (envChipsEl) {
    if (envs.length > 1) {
      const countByEnv = {};
      for (const p of allProjs) countByEnv[p.envId] = (countByEnv[p.envId] || 0) + 1;
      envChipsEl.style.display = 'flex';
      envChipsEl.innerHTML =
        \`<button type="button" class="chip \${SELECTED_ENV==='ALL'?'active':''}" onclick="selectEnvFilter('ALL')">全部执行机 (\${allProjs.length})</button>\` +
        envs.map(e => {
          const cnt = countByEnv[e.id] || 0;
          const statusTxt = e.online ? cnt : '离线';
          return \`<button type="button" class="chip \${SELECTED_ENV===e.id?'active':''}" onclick="selectEnvFilter('\${esc(e.id)}')" title="\${esc(e.label)}">\${esc(e.id.toUpperCase())} (\${statusTxt})</button>\`;
        }).join('');
    } else {
      envChipsEl.style.display = 'none';
      envChipsEl.innerHTML = '';
    }
  }

  let list = allProjs;
  if (SELECTED_ENV !== 'ALL') {
    list = list.filter(p => p.envId === SELECTED_ENV);
  }
  if (SELECTED_LINE === 'UNASSIGNED') {
    list = list.filter(p => !p.lineId);
  } else if (SELECTED_LINE !== 'ALL') {
    const valid = new Set([SELECTED_LINE, ...childIdsOf(SELECTED_LINE)]);
    list = list.filter(p => p.lineId && valid.has(p.lineId));
  }
  if (q) {
    list = list.filter(p =>
      (p.title || '').toLowerCase().includes(q) ||
      (p.workspaceRoot || '').toLowerCase().includes(q) ||
      (p.digestOverview || '').toLowerCase().includes(q) ||
      (p.lineName || '').toLowerCase().includes(q) ||
      (p.recentThreads || []).some(t => (t.title || '').toLowerCase().includes(q)) ||
      (STATE.threads || []).some(t => t.projectKey === p.projectKey && (t.title || '').toLowerCase().includes(q))
    );
  }

  document.getElementById('proj-count').textContent = list.length + ' 个项目';
  const lineOpts = ['<option value="">未归类</option>']
    .concat(lines.map(l => \`<option value="\${esc(l.id)}">\${l.parentId ? '· ' : ''}\${esc(l.name)}</option>\`))
    .join('');

  const isAdmin = STATE.me.role === 'admin';
  const html = list.map(p => {
    const hue = hashHue(p.projectKey || p.title);
    const badge = p.runningThreads > 0
      ? \`<span class="badge warn"><span class="dot warn"></span>运行中 \${p.runningThreads}</span>\`
      : \`<span class="badge">\${p.threadCount} 线程</span>\`;
    const stagePill = p.digestStage ? \`<span class="badge">\${esc(p.digestStage)}</span>\` : '';
    const linePill = p.lineName ? \`<span class="line-pill">\${esc(p.lineName)}</span>\` : '';
    const recent = Array.isArray(p.recentThreads) ? p.recentThreads : [];
    const recentHtml = recent.length > 0 ? \`<div class="pcard-threads">\${recent.map(t => {
      const dotCls = t.pending ? 'bad' : (t.status === 'running' || t.status === 'waiting' ? 'warn' : (t.settled ? '' : 'ok'));
      return \`<button type="button" class="pcard-thr-row" onclick="openThread('\${esc(t.envId)}','\${esc(t.t3EnvironmentId||'')}','\${esc(t.id)}')" title="\${esc(t.rawTitle || t.title)}" \${t.stale ? 'disabled' : ''}>
        <span class="pcard-thr-l"><span class="dot \${dotCls}"></span><span class="pcard-thr-t">\${esc(t.title)}</span></span>
        <span class="pcard-thr-time">\${t.stale ? '离线快照' : esc(fmtRelTime(t.updatedAt))}</span>
      </button>\`;
    }).join('')}</div>\` : '';

    const selectHtml = isAdmin
      ? \`<select class="ctrl" onchange="assignProjectLine('\${esc(p.projectKey)}', this)" aria-label="调整主线归属">\${lineOpts.replace('value="' + esc(p.lineId || '') + '"', 'value="' + esc(p.lineId || '') + '" selected')}</select>\`
      : \`<div style="display:flex;gap:4px;flex-wrap:wrap"><span class="badge">执行机 · \${esc(p.envLabel || p.envId)}</span><span class="badge">主线 · \${esc(p.lineName || '未归类')}</span></div>\`;

    return \`<article class="pcard" style="\${p.stale ? 'opacity:.62' : ''}">
      <div class="pcard-top">
        <div class="pcard-id">
          <div class="monogram pm-\${hue}">\${esc(monogramOf(p.title))}</div>
          <div style="min-width:0">
            <div class="pcard-name" title="\${esc(p.rawTitle || p.title)}">\${esc(p.title)}</div>
            <div class="pcard-path" title="\${esc(p.workspaceRoot)}">\${esc(p.envLabel || p.envId)} · \${esc(p.workspaceRoot)}</div>
          </div>
        </div>
        <div style="display:flex;gap:4px;flex:none">\${badge}</div>
      </div>
      \${(linePill || stagePill) ? \`<div class="pcard-tags">\${linePill}\${stagePill}</div>\` : ''}
      \${p.digestOverview ? \`<div class="pcard-desc">\${esc(p.digestOverview)}</div>\` : ''}
      \${recentHtml}
      <div class="pcard-foot">
        \${selectHtml}
        <div style="display:flex;gap:4px;flex:none">
          \${isAdmin ? \`<button type="button" class="btn xs" onclick="refreshProjectDigest('\${esc(p.envId)}','\${esc(p.id)}',this)" title="由 ECS LLM 刷新项目进度摘要">刷新摘要</button>\` : ''}
          \${p.threadCount > 0 ? \`<button type="button" class="btn xs" onclick="jumpToProjectThreads('\${esc(p.projectKey)}')">全部线程</button><button type="button" class="btn xs pri" onclick="openProjectInT3('\${esc(p.envId)}','\${esc(p.latestThread?.t3EnvironmentId || '')}','\${esc(p.latestThread?.id || '')}')" \${p.stale ? 'disabled title="节点离线"' : ''}>进入 T3</button>\` : '<span class="badge">暂无会话</span>'}
        </div>
      </div>
    </article>\`;
  }).join('');
  document.getElementById('projects-grid').innerHTML = html || (!envs.length ? '<div class="section-box empty">尚未分配执行机，请联系管理员</div>' : '<div class="section-box empty">当前筛选条件下暂无项目</div>');
}

function renderThreadRowHtml(t, includeProjectPill = true) {
  const dotCls = t.pendingRuntimeRequest ? 'bad' : (t.status === 'running' || t.status === 'waiting' ? 'warn' : (t.settled ? '' : 'ok'));
  const stCls = t.pendingRuntimeRequest ? 'bad' : (t.status === 'running' || t.status === 'waiting' ? 'warn' : (t.settled ? '' : 'ok'));
  const statusLabels = { running: '运行中', idle: '空闲', completed: '已完成', waiting: '等待中', failed: '失败', interrupted: '已中断', starting: '启动中', queued: '排队中', preparing: '准备中' };
  const stTxt = t.pendingRuntimeRequest ? '待审批' : (statusLabels[t.status] || t.status);
  const projBadge = includeProjectPill ? projectPillHtml(t.projectTitle || '未关联项目', t.projectKey, true) : '';
  const lineBadge = includeProjectPill && t.lineName ? \`<span class="line-pill">\${esc(t.lineName)}</span>\` : '';
  return \`<div class="hrow">
    <div class="hrow-main">
      \${includeProjectPill ? \`<div class="hrow-top">\${projBadge}\${lineBadge}</div>\` : ''}
      <div class="hrow-title"><span class="dot \${dotCls}"></span><span title="\${esc(t.rawTitle || t.title)}">\${esc(t.title)}</span>\${t.stale ? '<span class="badge">离线快照</span>' : ''}</div>
      <div class="hrow-meta">\${esc(t.envLabel || t.envId)} · \${esc(t.providerInstanceId || '-')} / \${esc(t.model || '-')}\${t.branch ? ' · ' + esc(t.branch) : ''} · \${esc(fmtRelTime(t.updatedAt))}</div>
    </div>
    <div class="hrow-acts">
      <span class="badge \${stCls}">\${esc(stTxt)}</span>
      <button type="button" class="btn sm" onclick="openThread('\${esc(t.envId)}','\${esc(t.t3EnvironmentId||'')}','\${esc(t.id)}')" \${t.stale ? 'disabled title="节点离线"' : ''}>进入</button>
    </div>
  </div>\`;
}

function renderThreads() {
  const q = (document.getElementById('thr-search').value || '').trim().toLowerCase();
  let list = (STATE.threads || []).slice();
  if (SELECTED_ENV !== 'ALL') list = list.filter(t => t.envId === SELECTED_ENV);
  if (THREAD_MODE === 'active') list = list.filter(t => !t.settled);
  else if (THREAD_MODE === 'running') list = list.filter(t => ['running','waiting','starting','queued','preparing'].includes(t.status) || t.pendingRuntimeRequest);
  if (THREAD_PROJECT_FILTER === 'UNLINKED') list = list.filter(t => !t.projectKey);
  else if (THREAD_PROJECT_FILTER !== 'ALL') list = list.filter(t => t.projectKey === THREAD_PROJECT_FILTER);
  if (q) {
    list = list.filter(t =>
      (t.title || '').toLowerCase().includes(q) ||
      (t.projectTitle || '').toLowerCase().includes(q) ||
      (t.lineName || '').toLowerCase().includes(q) ||
      (t.model || '').toLowerCase().includes(q) ||
      (t.providerInstanceId || '').toLowerCase().includes(q) ||
      (t.branch || '').toLowerCase().includes(q)
    );
  }
  list.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  const cappedCount = STATE.totalThreadCount > (STATE.threads || []).length ? ' · 已按更新时间显示最新 ' + (STATE.threads || []).length + ' / ' + STATE.totalThreadCount : '';
  document.getElementById('thr-total').textContent = (list.length ? Math.min(THREAD_LIMIT, list.length) + ' / ' + list.length : 0) + ' 条' + cappedCount;
  const container = document.getElementById('threads-list');
  if (list.length === 0) {
    container.innerHTML = '<div class="section-box empty">当前筛选条件下暂无匹配线程</div>';
    return;
  }
  const shown = list.slice(0, THREAD_LIMIT);
  let content = '';
  if (THREAD_VIEW === 'grouped') {
    const groups = new Map();
    for (const t of shown) {
      const key = t.envId + ':' + (t.projectKey || ('orphan:' + (t.projectTitle || 'unknown')));
      if (!groups.has(key)) groups.set(key, {
        projectKey: t.projectKey,
        projectTitle: t.projectTitle || '未关联项目',
        lineName: t.lineName || null,
        envId: t.envId,
        envLabel: t.envLabel || t.envId,
        items: [],
      });
      groups.get(key).items.push(t);
    }
    content = Array.from(groups.values()).map(g => {
      const runningCnt = g.items.filter(t => t.pendingRuntimeRequest || t.status === 'running' || t.status === 'waiting').length;
      return \`<div class="tgroup">
        <div class="tgroup-hd">
          <div class="tgroup-hd-l">
            \${projectPillHtml(g.projectTitle, g.projectKey, false)}
            \${g.lineName ? \`<span class="line-pill">\${esc(g.lineName)}</span>\` : ''}
            <span class="badge">\${esc(g.envLabel)}</span>
          </div>
          <div class="tgroup-hd-r">\${runningCnt > 0 ? \`<span class="badge warn">\${runningCnt} 运行/待审批</span>\` : ''}<span class="badge">\${g.items.length} 条线程</span></div>
        </div>
        \${g.items.map(t => renderThreadRowHtml(t, false)).join('')}
      </div>\`;
    }).join('');
  } else {
    content = '<div class="hlist">' + shown.map(t => renderThreadRowHtml(t, true)).join('') + '</div>';
  }
  if (shown.length < list.length) content += \`<div style="text-align:center;padding:12px"><button type="button" class="btn" onclick="THREAD_LIMIT += 100;renderThreads()">显示更多（剩余 \${list.length - shown.length} 条）</button></div>\`;
  container.innerHTML = content;
}

async function loadUsageRange(range, host) {
  if (!IS_ADMIN_PAGE) return;
  USAGE_RANGE = range || USAGE_RANGE || 'all';
  if (typeof host === 'string') USAGE_HOST = host;
  for (const b of document.querySelectorAll('#usage-range-seg button')) {
    b.classList.toggle('active', b.dataset.range === USAGE_RANGE);
  }
  try {
    const res = await fetch('/_portal/api/usage/summary?range=' + encodeURIComponent(USAGE_RANGE) + '&host=' + encodeURIComponent(USAGE_HOST));
    if (res.ok) {
      USAGE_DATA = await res.json();
      renderUsage();
    }
  } catch {}
}

function renderUsage() {
  if (!IS_ADMIN_PAGE) return;
  // 1. Live CX2CC usage
  const cx = STATE.cx2ccUsage;
  const cxPlan = document.getElementById('cx2cc-plan');
  const cxBody = document.getElementById('cx2cc-body');
  if (cx && cxBody && cxPlan) {
    cxPlan.textContent = (cx.plan_type || 'active') + (cx.email ? ' · ' + cx.email : '');
    const bal = cx.credits?.balance ? Number(cx.credits.balance).toLocaleString(undefined, { maximumFractionDigits: 2 }) : '-';
    const primaryWin = cx.rate_limit?.primary_window;
    const secondaryWin = cx.rate_limit?.secondary_window;
    const pct1 = Number(primaryWin?.used_percent);
    const pct2 = Number(secondaryWin?.used_percent);
    cxBody.innerHTML = \`
      <div class="toolbar" style="margin-bottom:10px">
        <span class="badge ok">余额 \${esc(bal)}</span>
        \${Number.isFinite(pct1) ? \`<span class="badge">主窗口已用 \${pct1}%</span>\` : ''}
        \${Number.isFinite(pct2) ? \`<span class="badge">周窗口已用 \${pct2}%</span>\` : ''}
      </div>
      \${Number.isFinite(pct1) ? \`<div style="margin-bottom:8px"><div style="display:flex;justify-content:space-between;font-size:11.5px;color:var(--muted-foreground)"><span>主窗口额度</span><span style="font-family:var(--mono)">\${pct1}%</span></div><div class="meter"><i class="\${pct1>=90?'bad':(pct1>=70?'warn':'')}" style="width:\${Math.min(100,pct1)}%"></i></div></div>\` : ''}
      \${Number.isFinite(pct2) ? \`<div><div style="display:flex;justify-content:space-between;font-size:11.5px;color:var(--muted-foreground)"><span>次窗口额度</span><span style="font-family:var(--mono)">\${pct2}%</span></div><div class="meter"><i class="\${pct2>=90?'bad':(pct2>=70?'warn':'')}" style="width:\${Math.min(100,pct2)}%"></i></div></div>\` : ''}\`;
  } else if (cxBody && cxPlan) {
    cxPlan.textContent = '未连接';
    cxBody.innerHTML = '<div style="color:var(--muted-foreground);font-size:12px">未检测到 CX2CC 实时用量响应。</div>';
  }

  // 2. Unified Token Ledger (HAPI Historical + Live T3/OMP)
  const u = USAGE_DATA || STATE.usageLedger;

  // 2a. Dedicated OMP Usage & Model Performance Card
  const omp = u?.ompSummary;
  const ompBody = document.getElementById('omp-usage-body');
  const ompBadge = document.getElementById('omp-usage-badge');
  if (ompBody && ompBadge) {
    const ompTot = omp?.totals;
    const ompHosts = Array.isArray(omp?.byHost) ? omp.byHost : [];
    const ompModels = Array.isArray(omp?.byModel) ? omp.byModel : [];
    const ompPerf = Array.isArray(omp?.modelPerf) ? omp.modelPerf : [];
    if ((!ompTot || ompTot.turns === 0) && ompPerf.length === 0) {
      ompBadge.className = 'badge';
      ompBadge.textContent = '待同步';
      ompBody.innerHTML = '<div style="color:var(--muted-foreground);font-size:12px">尚未收到 OMP 会话或 agent.db 上报。</div>';
    } else {
      ompBadge.className = 'badge ok';
      ompBadge.textContent = (ompHosts.length || 1) + ' 台主机 · ' + Number(ompTot?.turns || 0).toLocaleString() + ' 轮';
      const hostChips = ompHosts.map(h =>
        \`<button type="button" class="btn sm" style="height:24px;padding:0 8px;font-size:11px" onclick="loadUsageRange(USAGE_RANGE, '\${esc(h.host)}')">\${esc(h.host)} · \${fmtTokensZh(h.totalTokens)}</button>\`
      ).join('');
      const perfMap = new Map(ompPerf.map(p => [String(p.modelKey || '').split('/').pop(), p]));
      const mergedOmpModels = ompModels.slice(0, 10).map(m => {
        const pf = perfMap.get(m.model) || ompPerf.find(p => String(p.modelKey || '').endsWith('/' + m.model));
        return { ...m, tokensPerSec: pf?.tokensPerSec ?? null, avgTtftMs: pf?.avgTtftMs ?? null };
      });
      const extraPerfOnly = ompPerf.filter(p => !mergedOmpModels.some(m => String(p.modelKey || '').endsWith('/' + m.model) || p.modelKey === m.model)).slice(0, 6);
      ompBody.innerHTML = \`
        <div class="usage-hero" style="margin-bottom:10px">
          <div class="u-tile">
            <div class="u-tile-lbl">OMP 总 Token</div>
            <div class="u-tile-val">\${fmtTokensZh(ompTot?.totalTokens || 0)}</div>
            <div class="u-tile-sub">\${Number(ompTot?.totalTokens || 0).toLocaleString()}</div>
          </div>
          <div class="u-tile">
            <div class="u-tile-lbl">OMP 轮次 / 模型</div>
            <div class="u-tile-val">\${Number(ompTot?.turns || 0).toLocaleString()}</div>
            <div class="u-tile-sub">\${ompModels.length} 模型 · \${ompHosts.length} 主机</div>
          </div>
          <div class="u-tile">
            <div class="u-tile-lbl">Input / Output</div>
            <div class="u-tile-val">\${fmtTokens(ompTot?.inputTokens || 0)} / \${fmtTokens(ompTot?.outputTokens || 0)}</div>
            <div class="u-tile-sub">Cache Read \${fmtTokens(ompTot?.cacheReadTokens || 0)}</div>
          </div>
          <div class="u-tile">
            <div class="u-tile-lbl">性能采样模型</div>
            <div class="u-tile-val">\${ompPerf.length}</div>
            <div class="u-tile-sub">来自 agent.db model_perf</div>
          </div>
        </div>
        \${hostChips ? \`<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">\${hostChips}</div>\` : ''}
        \${mergedOmpModels.length ? \`<div class="table-wrap" style="border:1px solid var(--border);border-radius:var(--radius-sm);margin-bottom:\${extraPerfOnly.length?'10px':'0'}">
          <table><thead><tr><th>OMP 模型</th><th>轮次</th><th>总 Token</th><th>Output</th><th>速度 (tok/s)</th><th>首字 TTFT</th></tr></thead><tbody>
            \${mergedOmpModels.map(m => \`<tr>
              <td><code class="inline">\${esc(m.model)}</code></td>
              <td style="font-family:var(--mono)">\${Number(m.turns).toLocaleString()}</td>
              <td style="font-family:var(--mono);font-weight:600">\${fmtTokens(m.totalTokens)}</td>
              <td style="font-family:var(--mono)">\${fmtTokens(m.outputTokens)}</td>
              <td style="font-family:var(--mono)">\${m.tokensPerSec != null ? m.tokensPerSec + ' t/s' : '-'}</td>
              <td style="font-family:var(--mono)">\${m.avgTtftMs != null ? (m.avgTtftMs >= 1000 ? (m.avgTtftMs/1000).toFixed(1) + 's' : m.avgTtftMs + 'ms') : '-'}</td>
            </tr>\`).join('')}
          </tbody></table>
        </div>\` : ''}
        \${extraPerfOnly.length ? \`<div class="table-wrap" style="border:1px solid var(--border);border-radius:var(--radius-sm)">
          <table><thead><tr><th>OMP 测速模型 (agent.db)</th><th>采样</th><th>输出 Token</th><th>速度 (tok/s)</th><th>首字 TTFT</th></tr></thead><tbody>
            \${extraPerfOnly.map(p => \`<tr>
              <td><code class="inline">\${esc(p.modelKey)}</code></td>
              <td style="font-family:var(--mono)">\${p.samples}</td>
              <td style="font-family:var(--mono)">\${fmtTokens(p.outputTokens)}</td>
              <td style="font-family:var(--mono);font-weight:600">\${p.tokensPerSec != null ? p.tokensPerSec + ' t/s' : '-'}</td>
              <td style="font-family:var(--mono)">\${p.avgTtftMs != null ? (p.avgTtftMs >= 1000 ? (p.avgTtftMs/1000).toFixed(1) + 's' : p.avgTtftMs + 'ms') : '-'}</td>
            </tr>\`).join('')}
          </tbody></table>
        </div>\` : ''}\`;
    }
  }
  const hostSel = document.getElementById('usage-host-filter');
  if (hostSel && u?.byHost?.length) {
    const curVal = USAGE_HOST || 'ALL';
    hostSel.innerHTML = '<option value="ALL">全部主机 (' + u.byHost.length + ')</option>' +
      u.byHost.map(h => \`<option value="\${esc(h.host)}" \${h.host === curVal ? 'selected' : ''}>\${esc(h.host)} (\${fmtTokens(h.totalTokens)})</option>\`).join('');
  }
  const cutoffBadge = document.getElementById('usage-cutoff-badge');
  if (cutoffBadge) {
    if (u?.hapiCutoffTs > 0) {
      cutoffBadge.className = 'badge ok';
      cutoffBadge.textContent = '已导入 HAPI 全历史 · 去重水位 ' + new Date(u.hapiCutoffTs).toISOString().slice(0, 10);
    } else {
      cutoffBadge.className = 'badge';
      cutoffBadge.textContent = '实时采集账本';
    }
  }

  if (!u || !u.totals || u.totals.turns === 0) {
    document.getElementById('usage-ledger-box').innerHTML = \`<p style="margin:0;color:var(--muted-foreground)">
      暂无 Token 用量数据。
    </p>\`;
  } else {
    const daily = Array.isArray(u.daily) ? u.daily : [];
    const maxTok = Math.max(1, ...daily.map(d => Number(d.totalTokens || 0)));
    const chartHtml = daily.length > 0 ? \`
      <div style="margin-bottom:16px">
        <div style="font-size:11.5px;color:var(--muted-foreground);margin-bottom:4px">每日总 Token 趋势（展示最近 \${daily.length} 天 / 共 \${u.totalDays || daily.length} 天）</div>
        <div class="chart-bars">
          \${daily.map(d => {
            const tot = Number(d.totalTokens || 0);
            const h = Math.max(3, Math.round((tot / maxTok) * 100));
            return \`<div class="cbar-col" title="\${esc(d.day)}: \${fmtTokensZh(tot)} (\${tot.toLocaleString()} tokens, \${Number(d.turns||0).toLocaleString()} 次请求)"><div class="cbar" style="height:\${h}%"></div></div>\`;
          }).join('')}
        </div>
        <div class="chart-axis"><span>\${esc(daily[0]?.day || '')}</span><span>\${esc(daily[daily.length-1]?.day || '')}</span></div>
      </div>\` : '';

    document.getElementById('usage-ledger-box').innerHTML = \`
      <div class="usage-hero">
        <div class="u-tile">
          <div class="u-tile-lbl">总 Token 消耗</div>
          <div class="u-tile-val">\${fmtTokensZh(u.totals.totalTokens)}</div>
          <div class="u-tile-sub">\${Number(u.totals.totalTokens || 0).toLocaleString()}</div>
        </div>
        <div class="u-tile">
          <div class="u-tile-lbl">总请求 / 轮次</div>
          <div class="u-tile-val">\${Number(u.totals.turns || 0).toLocaleString()}</div>
          <div class="u-tile-sub">\${u.modelCount || (u.byModel||[]).length} 模型 · \${(u.byHost||[]).length} 台主机</div>
        </div>
        <div class="u-tile">
          <div class="u-tile-lbl">Input / Output</div>
          <div class="u-tile-val">\${fmtTokens(u.totals.inputTokens)} / \${fmtTokens(u.totals.outputTokens)}</div>
          <div class="u-tile-sub">Cache Create \${fmtTokens(u.totals.cacheCreateTokens)}</div>
        </div>
        <div class="u-tile">
          <div class="u-tile-lbl">Cache Read</div>
          <div class="u-tile-val">\${fmtTokens(u.totals.cacheReadTokens)}</div>
          <div class="u-tile-sub">命中占比 \${u.totals.totalTokens > 0 ? ((u.totals.cacheReadTokens / u.totals.totalTokens) * 100).toFixed(1) : 0}%</div>
        </div>
      </div>
      \${chartHtml}
      \${(u.byHost || []).length ? \`<div style="font-size:12px;font-weight:600;margin-bottom:6px">主机排行（点击主机可按单机筛选）</div>
      <div class="table-wrap" style="border:1px solid var(--border);border-radius:var(--radius-sm);margin-bottom:14px">
        <table><thead><tr><th>主机</th><th>归属 / 平台</th><th>会话</th><th>请求数</th><th>总 Token</th><th>Input</th><th>Output</th><th>Cache Read</th></tr></thead><tbody>
          \${u.byHost.map(h => \`<tr class="clickable" onclick="loadUsageRange(USAGE_RANGE, '\${esc(h.host)}')">
            <td><code class="inline">\${esc(h.host)}</code>\${USAGE_HOST===h.host?' <span class="badge ok">当前</span>':''}</td>
            <td style="font-size:11.5px;color:var(--muted-foreground)">\${esc(h.owner || '-')}\${h.platform ? ' · ' + esc(h.platform) : ''}</td>
            <td style="font-family:var(--mono)">\${h.sessionCount || '-'}</td>
            <td style="font-family:var(--mono)">\${Number(h.turns).toLocaleString()}</td>
            <td style="font-family:var(--mono);font-weight:600">\${fmtTokensZh(h.totalTokens)}</td>
            <td style="font-family:var(--mono)">\${fmtTokens(h.inputTokens)}</td>
            <td style="font-family:var(--mono)">\${fmtTokens(h.outputTokens)}</td>
            <td style="font-family:var(--mono)">\${fmtTokens(h.cacheReadTokens)}</td>
          </tr>\`).join('')}
        </tbody></table>
      </div>\` : ''}
      <div style="font-size:12px;font-weight:600;margin-bottom:6px">模型分布（Top \${(u.byModel||[]).length} / 共 \${u.modelCount || (u.byModel||[]).length} 模型）</div>
      <div class="table-wrap" style="border:1px solid var(--border);border-radius:var(--radius-sm)">
        <table><thead><tr><th>模型</th><th>请求数</th><th>总 Token</th><th>Input</th><th>Output</th><th>Cache Read</th></tr></thead><tbody>
          \${(u.byModel || []).map(m => \`<tr><td><code class="inline">\${esc(m.model)}</code></td><td style="font-family:var(--mono)">\${Number(m.turns).toLocaleString()}</td><td style="font-family:var(--mono);font-weight:600">\${fmtTokens(m.totalTokens)}</td><td style="font-family:var(--mono)">\${fmtTokens(m.inputTokens)}</td><td style="font-family:var(--mono)">\${fmtTokens(m.outputTokens)}</td><td style="font-family:var(--mono)">\${fmtTokens(m.cacheReadTokens)}</td></tr>\`).join('')}
        </tbody></table>
      </div>\`;
  }

  // 3. Subscriptions (deduplicated across machines + brand logos & signature color themes)
  const PROVIDER_BRANDS = {
    anthropic: {
      name: 'Claude',
      color: '#D97757',
      bg: 'rgba(217,119,87,0.12)',
      border: 'rgba(217,119,87,0.35)',
      svg: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4"/></svg>',
    },
    'openai-codex': {
      name: 'OpenAI Codex',
      color: '#10A37F',
      bg: 'rgba(16,163,127,0.12)',
      border: 'rgba(16,163,127,0.35)',
      svg: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9"><circle cx="12" cy="12" r="3.5"/><path d="M12 2.5a4.5 4.5 0 0 1 4.2 6.1M20.2 7.2a4.5 4.5 0 0 1-3.1 7.6M20.2 16.8a4.5 4.5 0 0 1-7.4 1.5M12 21.5a4.5 4.5 0 0 1-4.2-6.1M3.8 16.8a4.5 4.5 0 0 1 3.1-7.6M3.8 7.2a4.5 4.5 0 0 1 7.4-1.5"/></svg>',
    },
    'xai-oauth': {
      name: 'SuperGrok · xAI',
      color: '#94A3B8',
      bg: 'rgba(148,163,184,0.14)',
      border: 'rgba(148,163,184,0.38)',
      svg: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M4 20L19 4M5 5l6 7m2 2l6 6"/></svg>',
    },
    antigravity: {
      name: 'Antigravity',
      color: '#4285F4',
      bg: 'rgba(66,133,244,0.13)',
      border: 'rgba(66,133,244,0.38)',
      svg: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.6 6.4L21 12l-6.4 2.6L12 21l-2.6-6.4L3 12l6.4-2.6L12 3z"/></svg>',
    },
    glm: {
      name: '智谱 GLM',
      color: '#6366F1',
      bg: 'rgba(99,102,241,0.13)',
      border: 'rgba(99,102,241,0.38)',
      svg: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 6h14L5 18h14"/></svg>',
    },
    deepseek: {
      name: 'DeepSeek',
      color: '#4D6BFE',
      bg: 'rgba(77,107,254,0.13)',
      border: 'rgba(77,107,254,0.38)',
      svg: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 15c2.5-5 7-8 12-7 3 .6 5.5 2.5 6 5-1.5 2-4 3-7 3-4.5 0-8 1-11-1z"/><circle cx="15.5" cy="11.5" r="1" fill="currentColor"/></svg>',
    },
    kimi: {
      name: 'Kimi Coding',
      color: '#0EA5E9',
      bg: 'rgba(14,165,233,0.13)',
      border: 'rgba(14,165,233,0.38)',
      svg: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 4v16M18 4l-9 8 9 8"/></svg>',
    },
    devin: {
      name: 'Devin',
      color: '#14B8A6',
      bg: 'rgba(20,184,166,0.13)',
      border: 'rgba(20,184,166,0.38)',
      svg: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 21 7 21 17 12 22 3 17 3 7 12 2"/><circle cx="12" cy="12" r="2.5" fill="currentColor"/></svg>',
    },
    cx2cc: {
      name: 'CX2CC Gateway',
      color: '#F59E0B',
      bg: 'rgba(245,158,11,0.13)',
      border: 'rgba(245,158,11,0.38)',
      svg: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
    },
  };
  const fmtReset = (ms) => {
    const n = Number(ms || 0);
    if (!Number.isFinite(n) || n <= 0) return '';
    const diffMs = n - Date.now();
    if (diffMs <= 0) return '即将重置';
    const hrs = Math.floor(diffMs / 3600000);
    const mins = Math.floor((diffMs % 3600000) / 60000);
    if (hrs >= 24) return Math.floor(hrs / 24) + '天' + (hrs % 24) + 'h 后重置';
    if (hrs > 0) return hrs + 'h ' + mins + 'm 后重置';
    return mins + 'm 后重置';
  };
  const subs = Array.isArray(STATE.subscriptions) ? STATE.subscriptions : [];
  const subsBadge = document.getElementById('subs-count-badge');
  if (subsBadge) {
    subsBadge.textContent = subs.length + ' 项订阅 · VIRCS 集中采集';
  }
  document.getElementById('subs-grid').innerHTML = subs.map(s => {
    const pKey = String(s.provider || '').toLowerCase();
    const brand = PROVIDER_BRANDS[pKey] || {
      name: s.provider || 'Provider',
      color: '#64748B',
      bg: 'rgba(100,116,139,0.12)',
      border: 'rgba(100,116,139,0.32)',
      svg: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8"/></svg>',
    };
    const machines = Array.isArray(s.machines) && s.machines.length > 0 ? s.machines : (s.machine ? [s.machine] : []);
    const isCentral = s.polledBy && s.polledBy !== 'HAPI 继承';
    const hostLabel = machines.length > 1
      ? (isCentral ? 'VIRCS 集中采集 · ' : '') + machines.length + ' 机共用 (' + machines.join(', ') + ')'
      : (isCentral ? 'VIRCS 集中采集' : (machines[0] || '-'));
    const ageMin = s.reportedAt ? Math.max(0, Math.round((Date.now() - Number(s.reportedAt)) / 60000)) : null;
    const ageTxt = ageMin === null ? '' : (ageMin < 60 ? ageMin + 'm 前' : (ageMin < 1440 ? Math.round(ageMin / 60) + 'h 前' : Math.round(ageMin / 1440) + 'd 前'));
    const statusBadge = s.error
      ? \`<span class="badge bad">\${s.balance && Number(s.balance.amount) <= 0 ? '余额不足' : '异常'}</span>\`
      : \`<span class="badge ok">正常</span>\`;

    let balHtml = '';
    if (s.balance && typeof s.balance === 'object' && s.balance.amount != null) {
      const amt = Number(s.balance.amount);
      const cur = String(s.balance.currency || 'CNY');
      const sym = cur === 'CNY' ? '¥' : (cur === 'USD' ? '$' : cur + ' ');
      const neg = Number.isFinite(amt) && amt <= 0;
      balHtml = \`<div style="margin-top:6px;padding:8px 10px;border-radius:var(--radius-sm);background:\${neg ? 'rgba(239,68,68,0.1)' : brand.bg};border:1px solid \${neg ? 'rgba(239,68,68,0.3)' : brand.border};display:flex;justify-content:space-between;align-items:baseline">
        <span style="font-size:11px;color:var(--muted-foreground)">账户余额</span>
        <span style="font-family:var(--mono);font-size:16px;font-weight:700;color:\${neg ? 'var(--error)' : brand.color}">\${sym}\${Number.isFinite(amt) ? amt.toFixed(2) : esc(String(s.balance.amount))} <span style="font-size:11px;font-weight:500">\${esc(cur)}</span></span>
      </div>\`;
    }

    let winHtml = '';
    if (Array.isArray(s.windows) && s.windows.length > 0) {
      winHtml = s.windows.map(w => {
        const pct = Number(w.usedPercent ?? w.used_percent ?? w.utilization);
        const hasPct = Number.isFinite(pct);
        const rem = hasPct ? Math.max(0, Math.round((100 - pct) * 10) / 10) : null;
        const barColor = pct >= 90 ? '#EF4444' : (pct >= 75 ? '#F59E0B' : brand.color);
        const rst = fmtReset(w.resetsAt ?? w.reset_at);
        return \`<div style="margin-top:6px">
          <div style="display:flex;justify-content:space-between;align-items:baseline;font-size:11px;gap:6px">
            <span style="color:var(--muted-foreground);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">\${esc(w.label || w.key || '周期')}\${rst ? ' · ' + esc(rst) : ''}</span>
            <span style="font-family:var(--mono);font-weight:600;white-space:nowrap">\${hasPct ? '余 ' + rem + '% <span style="color:var(--muted-foreground);font-weight:400">(已用 ' + pct + '%)</span>' : '-'}</span>
          </div>
          \${hasPct ? \`<div class="meter" style="margin-top:3px"><i style="width:\${Math.min(100, Math.max(0, pct))}%;background:\${barColor}"></i></div>\` : ''}
        </div>\`;
      }).join('');
    }

    return \`<div class="pcard" style="padding:11px 13px;border-left:3px solid \${brand.color};border-color:\${brand.border}">
      <div class="pcard-top" style="margin-bottom:6px;align-items:center;gap:8px">
        <div style="display:flex;align-items:center;gap:9px;min-width:0;flex:1">
          <div style="width:30px;height:30px;border-radius:8px;background:\${brand.bg};color:\${brand.color};border:1px solid \${brand.border};display:flex;align-items:center;justify-content:center;flex-shrink:0">\${brand.svg}</div>
          <div style="min-width:0;flex:1">
            <div class="pcard-name" style="font-size:13px;display:flex;align-items:center;gap:6px">
              <span style="color:\${brand.color};font-weight:700">\${esc(brand.name)}</span>
              \${s.planName ? \`<span style="font-size:11px;font-weight:500;color:var(--muted-foreground);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">\${esc(s.planName)}</span>\` : ''}
            </div>
            <div class="pcard-path" style="font-size:11px">\${esc(s.accountKey || 'default')} · \${esc(hostLabel)}\${ageTxt ? ' · ' + esc(ageTxt) : ''}</div>
          </div>
        </div>
        \${statusBadge}
      </div>
      <div>
        \${balHtml}
        \${winHtml}
        \${s.error ? \`<div style="font-size:11px;color:var(--error);margin-top:5px">\${esc(s.error)}</div>\` : (!balHtml && !winHtml ? '<span style="font-size:11.5px;color:var(--muted-foreground)">已上报</span>' : '')}
      </div>
    </div>\`;
  }).join('') || '<div class="empty">暂无订阅快照</div>';
}

function renderFleet() {
  // Downloads (available to all authenticated users)
  const dls = STATE.downloads || [];
  const apkBadge = document.getElementById('apk-count-badge');
  if (apkBadge) {
    apkBadge.className = dls.length > 0 ? 'badge ok' : 'badge';
    apkBadge.textContent = dls.length > 0 ? dls.length + ' 个安装包就绪' : '待上传';
  }
  const dlBox = document.getElementById('downloads-box');
  if (dlBox) {
    dlBox.innerHTML = dls.length > 0
      ? \`<div class="hlist">\${dls.map(d => \`<div class="hrow">
          <div class="hrow-main">
            <div class="hrow-title"><span class="dot ok"></span><span>\${esc(d.name)}</span></div>
            <div class="hrow-meta">\${(d.sizeBytes / 1048576).toFixed(1)} MB · 编译于 \${new Date(d.mtimeMs).toLocaleString('zh-CN', { hour12: false })}</div>
          </div>
          <div class="hrow-acts">
            <a class="btn sm pri" href="\${esc(d.url)}" download>下载安装包</a>
          </div>
        </div>\`).join('')}</div>\`
      : '<div style="font-size:12.5px;color:var(--muted-foreground)">当前尚未上传原生客户端安装包（macOS DMG / Android APK）。</div>';
  }

  // Personal Memory (available to all authenticated users)
  const mem = STATE.memory || { text: '', source: 'empty', updatedAt: null };
  const memEl = document.getElementById('memory-text');
  if (memEl && document.activeElement !== memEl) memEl.value = mem.text || '';
  const memSrc = document.getElementById('memory-source-badge');
  if (memSrc) {
    memSrc.className = mem.source === 'empty' ? 'badge' : 'badge ok';
    memSrc.textContent = mem.source === 'companion' ? 'Companion 已保存' : (mem.source === 'hapi-inherited' ? '已自动继承 HAPI 记忆' : '未填写');
  }
  const memMeta = document.getElementById('memory-meta');
  if (memMeta) {
    memMeta.textContent = mem.updatedAt ? '上次更新：' + new Date(mem.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '';
  }

  void updatePushBadge();

  const isAdmin = IS_ADMIN_PAGE && STATE.me.role === 'admin';
  ${isAdmin ? `if (isAdmin) {
    for (const id of ['fleet-users-box', 'fleet-grants-box', 'fleet-events-box']) {
      document.getElementById(id)?.classList.remove('hidden');
    }
  }` : ""}
  for (const id of ['fleet-mobile-pair-box', 'fleet-nodes-box', 'fleet-onboard-box']) {
    document.getElementById(id)?.classList.remove('hidden');
  }

  const envs = STATE.environments || [];
  const onlineCount = envs.filter(e => e.online).length;
  const fleetOnlineBadge = document.getElementById('fleet-online-badge');
  if (fleetOnlineBadge) fleetOnlineBadge.textContent = onlineCount + ' / ' + envs.length + ' 在线';
  const fmtUptime = (sec) => {
    const s = Number(sec || 0);
    if (!Number.isFinite(s) || s <= 0) return '-';
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return d + 'd ' + h + 'h';
    if (h > 0) return h + 'h ' + m + 'm';
    return m + 'm';
  };
  const envsTbody = document.getElementById('envs-tbody');
  if (envsTbody) envsTbody.innerHTML = envs.map(e => {
    const tel = e.telemetry;
    let telHtml = '<span style="color:var(--muted-foreground);font-size:11.5px">等待心跳上报</span>';
    if (tel) {
      const ageMin = tel.reportedAt ? Math.max(0, Math.round((Date.now() - tel.reportedAt) / 60000)) : 0;
      const cpu = Number.isFinite(Number(tel.cpuPercent)) ? Math.round(Number(tel.cpuPercent)) : null;
      const mem = Number.isFinite(Number(tel.memoryPercent)) ? Math.round(Number(tel.memoryPercent)) : null;
      const cpuCls = cpu !== null && cpu >= 85 ? 'bad' : (cpu !== null && cpu >= 65 ? 'warn' : '');
      const memCls = mem !== null && mem >= 85 ? 'bad' : (mem !== null && mem >= 70 ? 'warn' : '');
      const diskTxt = Number.isFinite(Number(tel.diskFreeGb)) ? \` · 余 \${Number(tel.diskFreeGb).toFixed(0)}GB\` : '';
      const memGbTxt = Number.isFinite(Number(tel.memoryTotalGb)) ? \` (\${Number(tel.memoryUsedGb||0).toFixed(1)}/\${Number(tel.memoryTotalGb).toFixed(0)}G)\` : '';
      telHtml = \`<div style="min-width:170px">
        <div style="display:flex;gap:8px;font-size:11px;font-family:var(--mono)">
          <span>CPU \${cpu !== null ? cpu + '%' : '-'}\${tel.cpuCount ? ' (' + tel.cpuCount + 'C)' : ''}</span>
          <span>MEM \${mem !== null ? mem + '%' : '-'}\${memGbTxt}</span>
        </div>
        \${mem !== null ? \`<div class="meter"><i class="\${memCls || cpuCls}" style="width:\${Math.min(100, mem)}%"></i></div>\` : ''}
        <div style="font-size:10.5px;color:var(--muted-foreground);font-family:var(--mono);margin-top:2px">运行 \${fmtUptime(tel.uptimeSeconds)}\${diskTxt} · \${ageMin}m前</div>
      </div>\`;
    }
    const provList = Array.isArray(e.providers) ? e.providers.filter(p => p.enabled) : [];
    const provHtml = !e.online
      ? '<span style="color:var(--muted-foreground);font-size:11.5px">-</span>'
      : (provList.length > 0
          ? \`<div style="display:flex;flex-wrap:wrap;gap:4px;max-width:260px">\${provList.map(p => {
              const cls = p.status === 'ready' ? 'ok' : (p.status === 'error' ? 'bad' : 'warn');
              const subs = (p.subProviders || []).filter(s => s !== p.instanceId);
              const tip = (subs.length ? subs.join(', ') : p.driver) + (p.usageWindows ? ' · ' + p.usageWindows + ' 额度窗口' : '') + (p.message ? ' · ' + p.message : '');
              return \`<span class="badge \${cls}" title="\${esc(tip)}">\${esc(p.displayName || p.instanceId)} \${p.modelCount || 0}</span>\`;
            }).join('')}</div>\`
          : '<span style="color:var(--muted-foreground);font-size:11.5px">无启用 Provider</span>');
    const actHtml = e.online
      ? \`<div style="display:flex;gap:4px;flex-wrap:wrap">
          <button type="button" class="btn sm \${e.id===STATE.me.activeEnvId?'pri':''}" onclick="switchEnv('\${esc(e.id)}', true)">\${e.id===STATE.me.activeEnvId?'当前 · 进入':'切换进入'}</button>
          <button type="button" class="btn sm" onclick="generateMobilePairing('\${esc(e.id)}');document.getElementById('fleet-mobile-pair-box')?.scrollIntoView({behavior:'smooth'})">配对码</button>
        </div>\`
      : \`<button type="button" class="btn sm" onclick="document.getElementById('fleet-onboard-box')?.scrollIntoView({behavior:'smooth'})">查看接入</button>\`;
    return \`<tr>
    <td><code class="inline">\${esc(e.id)}</code></td>
    <td><div style="font-weight:500">\${esc(e.label)}</div><div class="pcard-path">\${esc(e.notes || '')}</div></td>
    <td>\${e.ownerRole === 'admin' ? '<span class="badge">Admin</span>' : '<span class="badge warn">隔离: ' + esc(e.assignedUsername || '-') + '</span>'}</td>
    <td>\${e.online ? \`<span class="badge ok"><span class="dot ok"></span>在线 \${e.latencyMs}ms</span>\` : \`<span class="badge"><span class="dot"></span>离线</span>\`}</td>
    <td>\${provHtml}</td>
    <td>\${telHtml}</td>
    <td style="font-family:var(--mono)">\${e.projectCount ?? 0} / \${e.threadCount ?? 0}</td>
    <td>\${actHtml}</td>
  </tr>\`;
  }).join('');

  // Dynamic self-service node onboarding commands scoped to visible environments
  const gatewayOrigin = window.location.origin;
  const primaryAdminHost = (envs.find(e => e.ownerRole === 'admin')?.host || '');
  const macEnvs = envs.filter(e => /mac/i.test(e.id) || /macbook|darwin|\.local/i.test(e.host || ''));
  const winEnvs = envs.filter(e => !macEnvs.includes(e) && (!primaryAdminHost || e.host !== primaryAdminHost));
  const onboardBlocks = [];
  for (const me of macEnvs) {
    const cmdId = 'cmd-onboard-' + me.id;
    const cmdTxt =
      '# 在 ' + me.label + ' (' + me.host + ') 终端运行（自动读取 ~/.hapi/settings.json 的 Token，或先 export T3_GATEWAY_TOKEN=...）\\n' +
      'T3_TOK="' + '\x24{T3_GATEWAY_TOKEN:-\x24(python3 -c \\'import json,os;print(json.load(open(os.path.expanduser("~/.hapi/settings.json"))).get("cliApiToken",""))\\')}"\\n' +
      'curl -fsSL -H "Authorization: Bearer \x24T3_TOK" ' + gatewayOrigin + '/_portal/downloads/onboard-macos.sh -o /tmp/onboard-macos.sh && T3_GATEWAY_TOKEN="\x24T3_TOK" bash /tmp/onboard-macos.sh ' + me.id;
    onboardBlocks.push(\`<div style="font-size:12px;font-weight:500">macOS 节点接入：\${esc(me.label)} (<code class="inline">\${esc(me.id)}</code>)</div>
      <div class="code-block">
        <pre id="\${esc(cmdId)}">\${esc(cmdTxt)}</pre>
        <button type="button" class="btn sm copy-btn" onclick="copyCmd(this, document.getElementById('\${esc(cmdId)}').textContent)">复制</button>
      </div>\`);
  }
  for (const we of winEnvs) {
    const cmdId = 'cmd-onboard-' + we.id;
    const cmdTxt =
      '# 在 ' + we.label + ' (' + we.host + ') PowerShell 运行（自动读取 ~/.hapi/settings.json 的 Token）\\n' +
      '\x24tok = (Get-Content "\x24env:USERPROFILE\\\\.hapi\\\\settings.json" -Raw | ConvertFrom-Json).cliApiToken\\n' +
      'curl.exe -fsSL -H "Authorization: Bearer \x24tok" ' + gatewayOrigin + '/_portal/downloads/onboard-windows.ps1 -o "\x24env:TEMP\\\\onboard-windows.ps1"\\n' +
      'powershell -ExecutionPolicy Bypass -File "\x24env:TEMP\\\\onboard-windows.ps1" -EnvId ' + we.id;
    onboardBlocks.push(\`<div style="font-size:12px;font-weight:500">Windows 节点接入：\${esc(we.label)} (<code class="inline">\${esc(we.id)}</code>)</div>
      <div class="code-block">
        <pre id="\${esc(cmdId)}">\${esc(cmdTxt)}</pre>
        <button type="button" class="btn sm copy-btn" onclick="copyCmd(this, document.getElementById('\${esc(cmdId)}').textContent)">复制</button>
      </div>\`);
  }
  const onboardEl = document.getElementById('onboarding-cmds');
  if (onboardEl) onboardEl.innerHTML = onboardBlocks.join('') || '<div style="font-size:12px;color:var(--muted-foreground)">所有节点已托管在服务端，无需本机手动注册。</div>';

  if (!isAdmin) return;

  const users = STATE.accounts || [];
  const envOpts = envs.map(e => \`<option value="\${esc(e.id)}">\${esc(e.id)} (\${esc(e.label)})</option>\`).join('');
  const nuEnv = document.getElementById('nu-env');
  if (nuEnv) nuEnv.innerHTML = envOpts;

  const usersTbody = document.getElementById('users-tbody');
  if (usersTbody) usersTbody.innerHTML = users.map(u => {
    const bound = u.boundEnvId || (u.role === 'admin' ? 'vircs' : '');
    return \`<tr>
      <td><div style="font-weight:500">\${esc(u.username)}</div><div class="pcard-path">#\${u.id}</div></td>
      <td>\${u.role === 'admin' ? '<span class="badge ok">admin</span>' : '<span class="badge warn">user</span>'} <span class="badge">\${esc(u.source || 'hapi')}</span></td>
      <td style="font-family:var(--mono)">\${u.grantCount} / \${u.tokenCount}</td>
      <td><select class="ctrl" id="bind-\${esc(u.username)}">\${envOpts.replace('value="' + esc(bound) + '"', 'value="' + esc(bound) + '" selected')}</select></td>
      <td><div style="display:flex;gap:4px">
        <button type="button" class="btn sm" onclick="saveUserBinding('\${esc(u.username)}')">保存</button>
        <button type="button" class="btn sm" onclick="issueUserToken('\${esc(u.username)}')">签发 Token</button>
      </div></td>
    </tr>\`;
  }).join('');

  // Same-host Admin CLI Subscription Grants table
  const grantsTbody = document.getElementById('cli-grants-tbody');
  if (grantsTbody) {
    const grantList = STATE.cliGrants || [];
    const grantMap = new Map(grantList.map(g => [g.envId + ':' + g.providerId, g]));
    const primaryHost = envs.find(e => e.ownerRole === 'admin')?.host || '';
    const sameHostUserEnvs = envs.filter(e => e.ownerRole === 'user' && (!primaryHost || e.host === primaryHost));
    const providers = [
      { id: 'antigravity', label: 'Antigravity (agy CLI)' },
      { id: 'omp', label: 'OMP (Oh-My-Pi)' },
      { id: 'codex', label: 'Codex CLI' },
      { id: 'claudeAgent', label: 'Claude Code CLI' },
    ];
    const rows = [];
    for (const env of sameHostUserEnvs) {
      for (const p of providers) {
        const g = grantMap.get(env.id + ':' + p.id) || {
          envId: env.id,
          providerId: p.id,
          mode: 'own_import',
          enabled: p.id === 'antigravity',
        };
        const key = esc(env.id) + '-' + esc(p.id);
        rows.push(\`<tr>
          <td><code class="inline">\${esc(env.id)}</code> <span style="font-size:11.5px;color:var(--muted-foreground)">\${esc(env.label)}</span></td>
          <td><strong>\${esc(p.label)}</strong></td>
          <td>
            <select class="ctrl" id="grant-mode-\${key}" style="max-width:210px">
              <option value="shared_from_admin" \${g.mode === 'shared_from_admin' ? 'selected' : ''}>Admin 授权共享本机订阅</option>
              <option value="own_import" \${g.mode === 'own_import' ? 'selected' : ''}>保留用户自行导入/登录</option>
            </select>
            \${p.id === 'antigravity' ? '<div style="font-size:11px;color:var(--muted-foreground);margin-top:4px">共享即用 Admin 的 Google 账号：用量计入 Admin 额度，有违反 Google 条款被暂停的风险；改回自行登录或停用会删除委派凭据</div>' : ''}
          </td>
          <td>
            <label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;cursor:pointer">
              <input type="checkbox" id="grant-en-\${key}" \${g.enabled ? 'checked' : ''} />
              <span class="badge \${g.enabled ? 'ok' : ''}">\${g.enabled ? '已启用' : '未启用'}</span>
            </label>
          </td>
          <td><button type="button" class="btn sm pri" onclick="saveCliGrant('\${esc(env.id)}','\${esc(p.id)}')">保存授权</button></td>
        </tr>\`);
      }
    }
    grantsTbody.innerHTML = rows.join('') || '<tr><td colspan="5" class="empty">暂无同机隔离用户实例</td></tr>';
  }

  const wb = document.getElementById('webhook-badge');
  if (wb) {
    wb.className = STATE.webhookConfigured ? 'badge ok' : 'badge';
    wb.textContent = STATE.webhookConfigured ? '已配置 Webhook' : '未配置';
  }
  const evs = STATE.events || [];
  const eventsEl = document.getElementById('events-list');
  if (eventsEl) eventsEl.innerHTML = evs.length
    ? evs.map(ev => \`<div class="hrow">
        <div class="hrow-main">
          <div class="hrow-title"><span class="dot \${ev.kind==='pending_approval'?'bad':(ev.kind==='node_online'||ev.kind==='thread_finished'?'ok':'warn')}"></span><span>\${esc(ev.title)}</span></div>
          <div class="hrow-meta">\${esc(ev.envId.toUpperCase())} · \${esc(ev.detail || '')} · \${new Date(ev.createdAt).toLocaleString('zh-CN',{hour12:false})}</div>
        </div>
      </div>\`).join('')
    : '<div class="empty">ECS 后台监控运行中（每 30 秒巡检节点上下线、审批阻塞与线程完成事件）。</div>';
}

async function generateMobilePairing(singleEnvId) {
  const grid = document.getElementById('mobile-pair-grid');
  const btn = document.getElementById('mobile-pair-btn');
  if (btn) btn.disabled = true;
  if (grid && !singleEnvId) grid.innerHTML = '<div style="font-size:12.5px;color:var(--muted-foreground)">正在向各主机签发一次性配对码...</div>';
  try {
    const res = await fetch('/_portal/api/mobile-pairing', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(singleEnvId ? { envId: singleEnvId, label: 'T3 Client' } : { label: 'T3 Client' }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || '签发失败');
    const items = data.items || [];
    if (singleEnvId && window._MOBILE_PAIR_CACHE) {
      const idx = window._MOBILE_PAIR_CACHE.findIndex(x => x.envId === singleEnvId);
      if (idx >= 0 && items[0]) window._MOBILE_PAIR_CACHE[idx] = items[0];
      else if (items[0]) window._MOBILE_PAIR_CACHE.push(items[0]);
    } else {
      window._MOBILE_PAIR_CACHE = items;
    }
    const list = window._MOBILE_PAIR_CACHE || items;
    if (grid) {
      grid.innerHTML = list.map(it => {
        const exp = it.expiresAt ? new Date(it.expiresAt).toLocaleTimeString('zh-CN', { hour12: false }) : '-';
        if (!it.online) {
          return \`<div style="border:1px solid var(--border);border-radius:8px;padding:12px;background:var(--card)">
            <div style="font-weight:600;font-size:13px">\${esc(it.label)}</div>
            <div style="font-size:11.5px;color:var(--muted-foreground);margin-top:4px">\${esc(it.host)}</div>
            <div style="font-size:11.5px;color:var(--error);margin-top:8px">离线：\${esc(it.error || '未连接')}</div>
          </div>\`;
        }
        return \`<div style="border:1px solid var(--border);border-radius:8px;padding:12px;background:var(--card);display:flex;flex-direction:column;align-items:center;gap:8px;text-align:center">
          <div style="font-weight:600;font-size:13px">\${esc(it.label)}</div>
          <div style="font-size:11px;color:var(--muted-foreground);word-break:break-all">\${esc(it.host)}</div>
          \${it.qrSvg ? \`<div style="background:#fff;padding:6px;border-radius:8px;line-height:0;width:168px;height:168px;display:flex;align-items:center;justify-content:center">\${it.qrSvg}</div>\` : ''}
          \${it.code ? \`<div style="font-size:11px;font-family:var(--mono);color:var(--foreground)">配对码：\${esc(it.code)}</div>\` : ''}
          <div style="font-size:11px;color:var(--muted-foreground)">有效至 \${esc(exp)}</div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:center">
            \${it.desktopAppLink ? \`<a class="btn sm pri" href="\${esc(it.desktopAppLink)}">桌面端打开</a>\` : ''}
            <button type="button" class="btn sm \${it.desktopAppLink ? '' : 'pri'}" data-url="\${esc(it.pairingUrl)}" onclick="copyCmd(this, this.dataset.url)">复制链接</button>
            <button type="button" class="btn sm" onclick="generateMobilePairing('\${esc(it.envId)}')">刷新</button>
          </div>
        </div>\`;
      }).join('');
    }
    toast('已生成 ' + items.filter(x => x.online).length + ' 台主机的原生配对码');
  } catch (e) {
    toast('生成配对码失败：' + (e.message || e), 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function applyOverviewState(incoming, opts = {}) {
  const prev = STATE || {};
  const merged = Object.assign({}, prev, incoming);
  if (incoming.threadsDeferred && THREADS_LOADED && Array.isArray(prev.threads)) {
    merged.threads = prev.threads;
  } else if (!incoming.threadsDeferred && Array.isArray(incoming.threads)) {
    THREADS_LOADED = true;
  }
  if (USAGE_TAB_LOADED) {
    if (!incoming.subscriptions && Array.isArray(prev.subscriptions)) merged.subscriptions = prev.subscriptions;
    if (!('cx2ccUsage' in incoming) && 'cx2ccUsage' in prev) merged.cx2ccUsage = prev.cx2ccUsage;
    if (!incoming.usageLedger && prev.usageLedger) merged.usageLedger = prev.usageLedger;
  }
  if (FLEET_LOADED) {
    if (!incoming.accounts && Array.isArray(prev.accounts)) merged.accounts = prev.accounts;
    if (!incoming.cliGrants && Array.isArray(prev.cliGrants)) merged.cliGrants = prev.cliGrants;
    if (!incoming.events && Array.isArray(prev.events)) merged.events = prev.events;
    if (!('webhookConfigured' in incoming) && 'webhookConfigured' in prev) merged.webhookConfigured = prev.webhookConfigured;
    if (!incoming.memory && prev.memory) merged.memory = prev.memory;
  }
  STATE = merged;

  UI_MODE = STATE.me.uiMode || (STATE.me.role === 'admin' ? 'classic' : 'unified');
  const modeBadge = document.getElementById('ui-mode-current');
  if (modeBadge) modeBadge.textContent = UI_MODE === 'unified' ? '统一多机视图' : '传统单机视图';
  if (!USAGE_DATA && STATE.usageLedger) USAGE_DATA = STATE.usageLedger;

  document.getElementById('sb-avatar').textContent = (STATE.me.username || '?').slice(0, 2);
  document.getElementById('sb-uname').textContent = STATE.me.username;
  document.getElementById('sb-urole').textContent = STATE.me.role + ' · ' + (STATE.me.activeEnvId || '尚未分配执行机').toUpperCase();
  const isAdminUser = IS_ADMIN_PAGE && STATE.me.role === 'admin';

  const onlineEnvs = (STATE.environments || []).filter(e => e.online);
  const activeEnvObj = (STATE.environments || []).find(e => e.id === STATE.me.activeEnvId);
  document.getElementById('tb-meta').textContent =
    (STATE.me.activeEnvId || '尚未分配执行机') +
    (activeEnvObj?.online ? ' · ' + activeEnvObj.latencyMs + 'ms' : activeEnvObj?.stale ? ' · 离线 · 显示最后同步数据' : ' · 离线') +
    ' · ' + (STATE.projects || []).length + ' 项目';
  const openT3Btn = document.getElementById('open-t3-btn');
  if (openT3Btn) {
    const span = openT3Btn.querySelector('span');
    const unified = UI_MODE !== 'classic';
    const enterable = unified || !!activeEnvObj?.online;
    if (span) span.textContent = unified ? '进入 T3' : activeEnvObj ? '进入 T3 · ' + activeEnvObj.label : '尚未分配执行机';
    openT3Btn.style.pointerEvents = enterable ? '' : 'none';
    openT3Btn.setAttribute('aria-disabled', enterable ? 'false' : 'true');
  }

  document.getElementById('k-envs').textContent = onlineEnvs.length + ' / ' + (STATE.environments || []).length;
  document.getElementById('k-envs-sub').textContent = onlineEnvs.map(e => e.id.toUpperCase()).join(', ') || '无在线节点';

  const activeThreads = (STATE.threads || []).filter(t => !t.settled);
  const activeCount = typeof STATE.activeThreadCount === 'number' ? STATE.activeThreadCount : activeThreads.length;
  const totalCount = typeof STATE.totalThreadCount === 'number' ? STATE.totalThreadCount : (STATE.threads || []).length;
  const attn = Array.isArray(STATE.attentionThreads)
    ? STATE.attentionThreads
    : (STATE.threads || []).filter(t => t.pendingRuntimeRequest || t.status === 'running' || t.status === 'waiting');
  const sbCntProj = document.getElementById('sb-cnt-proj');
  if (sbCntProj) sbCntProj.textContent = String((STATE.projects || []).length);
  const sbCntThr = document.getElementById('sb-cnt-thr');
  if (sbCntThr) sbCntThr.textContent = String(activeCount);

  if (IS_ADMIN_PAGE && isAdminUser) {
    const kProj = document.getElementById('k-proj');
    if (kProj) kProj.textContent = (STATE.projects || []).length + ' / ' + activeCount;
    const kThrSub = document.getElementById('k-thr-sub');
    if (kThrSub) kThrSub.textContent = '总线程 ' + totalCount + '（含历史）';
    const uTot = STATE.usageSummaryBrief?.totals || STATE.usageLedger?.totals;
    const uHostCount = typeof STATE.usageSummaryBrief?.hostCount === 'number'
      ? STATE.usageSummaryBrief.hostCount
      : (STATE.usageLedger?.byHost?.length || 0);
    const kTok = document.getElementById('k-tokens');
    const kTokSub = document.getElementById('k-tokens-sub');
    const sbUsage = document.getElementById('sb-cnt-usage');
    if (uTot && uTot.totalTokens > 0) {
      if (kTok) kTok.textContent = fmtTokensZh(uTot.totalTokens);
      if (kTokSub) kTokSub.textContent = Number(uTot.turns || 0).toLocaleString() + ' 请求 · ' + uHostCount + ' 主机';
      if (sbUsage) sbUsage.textContent = fmtTokens(uTot.totalTokens);
    } else {
      const lines = STATE.workOverview?.lines || [];
      if (kTok) kTok.textContent = lines.length + ' 主线';
      if (kTokSub) kTokSub.textContent = '等待用量同步';
      if (sbUsage) sbUsage.textContent = '-';
    }
    const subCount = typeof STATE.subscriptionCount === 'number'
      ? STATE.subscriptionCount
      : (STATE.subscriptions || []).length;
    const kAttn = document.getElementById('k-attn');
    if (kAttn) kAttn.textContent = attn.length + ' / ' + subCount;
    const kSubSub = document.getElementById('k-sub-sub');
    if (kSubSub) kSubSub.textContent = attn.length > 0 ? '有运行中或待审批线程' : '当前无阻塞审批';
  } else {
    const kProj = document.getElementById('k-proj');
    if (kProj) kProj.textContent = String((STATE.projects || []).length);
    const kProjSub = document.getElementById('k-proj-sub');
    if (kProjSub) kProjSub.textContent = '分布在 ' + onlineEnvs.length + ' 台在线主机';
    const kThr = document.getElementById('k-thr');
    if (kThr) kThr.textContent = String(activeCount);
    const kThrSub = document.getElementById('k-thr-sub');
    if (kThrSub) kThrSub.textContent = '总线程 ' + totalCount + '（含历史）';
    const kAttn = document.getElementById('k-attn');
    if (kAttn) kAttn.textContent = String(attn.length);
    const kSubSub = document.getElementById('k-sub-sub');
    if (kSubSub) kSubSub.textContent = attn.length > 0 ? '有运行中或待审批线程' : '当前无阻塞审批';
  }

  syncEnvFilters();
  const attnPanel = document.getElementById('attention-panel');
  if (attnPanel) {
    if (attn.length > 0) {
      attnPanel.classList.remove('hidden');
      const attnCnt = document.getElementById('attn-count');
      if (attnCnt) attnCnt.textContent = attn.length;
      const attnList = document.getElementById('attention-list');
      if (attnList) attnList.innerHTML = attn.slice(0, 10).map(t => \`<div class="hrow">
        <div class="hrow-main">
          <div class="hrow-top">
            \${projectPillHtml(t.projectTitle || '未关联项目', t.projectKey, IS_ADMIN_PAGE)}
            \${t.lineName ? \`<span class="line-pill">\${esc(t.lineName)}</span>\` : ''}
          </div>
          <div class="hrow-title"><span class="dot \${t.pendingRuntimeRequest ? 'bad' : 'warn'}"></span><span title="\${esc(t.rawTitle || t.title)}">\${esc(t.title)}</span></div>
          <div class="hrow-meta">\${esc(t.envLabel || t.envId)} · \${esc(t.providerInstanceId || '-')} · \${esc(fmtRelTime(t.updatedAt))}</div>
        </div>
        <div class="hrow-acts">
          <span class="badge \${t.pendingRuntimeRequest ? 'bad' : 'warn'}">\${t.pendingRuntimeRequest ? '待审批' : (t.status === 'running' ? '运行中' : t.status === 'waiting' ? '等待中' : esc(t.status))}</span>
          <button type="button" class="btn sm" onclick="openThread('\${esc(t.envId)}','\${esc(t.t3EnvironmentId||'')}','\${esc(t.id)}')" \${t.stale ? 'disabled title="节点离线"' : ''}>处理</button>
        </div>
      </div>\`).join('');
    } else {
      attnPanel.classList.add('hidden');
    }
  }

  if (IS_ADMIN_PAGE && isAdminUser) {
    const vDot = document.getElementById('sb-voice-dot');
    const vBadge = document.getElementById('voice-badge');
    const vDetail = document.getElementById('voice-status-detail');
    if (vDot && vBadge && vDetail) {
      if (STATE.voice?.online) {
        vDot.className = 'dot ok';
        vBadge.className = 'badge ok';
        vBadge.textContent = 'G14 在线 · ' + STATE.voice.latencyMs + 'ms';
        vDetail.innerHTML = '<span class="badge ok"><span class="dot ok"></span>' + esc(STATE.voice.engine || 'VoxCPM2') + ' · ' + (STATE.voice.voiceCount || 94) + ' 声线 · ' + esc(STATE.voice.device || 'cuda') + ' (' + STATE.voice.latencyMs + 'ms)</span>';
      } else {
        vDot.className = 'dot warn';
        vBadge.className = 'badge warn';
        vBadge.textContent = STATE.voice?.status || '未连接';
        vDetail.innerHTML = '<span class="badge warn">' + esc(STATE.voice?.status || '离线') + '</span>';
      }
    }
  }

  renderSidebarEnvs();
  if (IS_ADMIN_PAGE) {
    renderBriefing();
    renderLines();
    renderProjects();
    if (THREADS_LOADED) renderThreads();
    if (isAdminUser && USAGE_TAB_LOADED) renderUsage();
  }
  if (CURRENT_TAB === 'fleet' || FLEET_LOADED) {
    renderFleet();
    if (!FLEET_LOADED && !opts.fromSessionCache) void ensureFleetLoaded(false);
  }

  if (!opts.fromSessionCache) {
    try {
      sessionStorage.setItem(STATE_CACHE_KEY, JSON.stringify(incoming));
    } catch {}
  }
}

async function loadAll(manual = false) {
  if (window._portalLoading) return;
  window._portalLoading = true;
  const ico = document.getElementById('refresh-ico');
  const errorBox = document.getElementById('load-error');
  if (ico) ico.classList.add('spin');
  if (errorBox) errorBox.classList.add('hidden');
  try {
    const res = await fetch('/_portal/api/overview' + (manual ? '?fresh=1' : ''));
    if (res.status === 401) { location.href = '/_portal/login'; return; }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    applyOverviewState(data);
    if (CURRENT_TAB === 'threads' || (manual && THREADS_LOADED)) void ensureThreadsLoaded(manual);
    if (IS_ADMIN_PAGE && (CURRENT_TAB === 'usage' || (manual && USAGE_TAB_LOADED))) void ensureUsageLoaded(manual);
    if (CURRENT_TAB === 'fleet' || (manual && FLEET_LOADED)) void ensureFleetLoaded(manual);
    if (manual) toast('状态已刷新');
  } catch {
    if (errorBox) {
      errorBox.classList.remove('hidden');
      errorBox.innerHTML = '加载失败，检查网络后重试。<button type="button" class="btn sm" onclick="loadAll(true)">重试</button>';
    } else {
      toast('加载失败，请重试');
    }
  } finally {
    window._portalLoading = false;
    if (ico) ico.classList.remove('spin');
  }
}

setInterval(() => {
  if (document.visibilityState === 'visible') void loadAll();
}, 30000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void loadAll();
});
applyTheme(document.documentElement.dataset.appearanceMode || 'system');
if (window.__PORTAL_BOOTSTRAP__) {
  try {
    applyOverviewState(window.__PORTAL_BOOTSTRAP__, { fromBootstrap: true });
  } catch {
    void loadAll();
  }
  window.__PORTAL_BOOTSTRAP__ = null;
} else {
  try {
    const cachedRaw = sessionStorage.getItem(STATE_CACHE_KEY);
    if (cachedRaw) applyOverviewState(JSON.parse(cachedRaw), { fromSessionCache: true });
  } catch {}
  void loadAll();
}`;
}

export interface PortalStaticAsset {
  name: string;
  content: string;
  contentType: string;
  etag: string;
}

export interface PortalStaticBundle {
  cssName: string;
  jsAdminName: string;
  jsUserName: string;
  byName: Map<string, PortalStaticAsset>;
}

let cachedStaticBundle: PortalStaticBundle | null = null;

function shortHash(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

export function getPortalStaticAssets(): PortalStaticBundle {
  if (cachedStaticBundle) return cachedStaticBundle;
  const cssContent = PORTAL_APP_CSS;
  const jsAdminContent = buildPortalAppScript(true);
  const jsUserContent = buildPortalAppScript(false);
  const cssName = `portal-${shortHash(cssContent)}.css`;
  const jsAdminName = `portal-admin-${shortHash(jsAdminContent)}.js`;
  const jsUserName = `portal-user-${shortHash(jsUserContent)}.js`;
  const byName = new Map<string, PortalStaticAsset>([
    [cssName, { name: cssName, content: cssContent, contentType: "text/css; charset=utf-8", etag: `"${shortHash(cssContent)}"` }],
    [jsAdminName, { name: jsAdminName, content: jsAdminContent, contentType: "application/javascript; charset=utf-8", etag: `"${shortHash(jsAdminContent)}"` }],
    [jsUserName, { name: jsUserName, content: jsUserContent, contentType: "application/javascript; charset=utf-8", etag: `"${shortHash(jsUserContent)}"` }],
  ]);
  cachedStaticBundle = { cssName, jsAdminName, jsUserName, byName };
  return cachedStaticBundle;
}

export function renderPortalApp(
  isAdminUser = true,
  bootstrapData?: unknown,
  surface: "user" | "admin" = isAdminUser ? "admin" : "user",
  opts?: { publicUrl?: string; hapiPublicUrl?: string },
): string {
  const isAdmin = isAdminUser && surface === "admin";
  const escHtml = (s: string) =>
    s.replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]!));
  const publicUrl = (opts?.publicUrl || "https://t3.example.com").replace(/\/+$/, "");
  const publicHost = (() => {
    try {
      return new URL(publicUrl).hostname;
    } catch {
      return "t3.example.com";
    }
  })();
  const hapiUsageLinkHtml = opts?.hapiPublicUrl
    ? `<a class="btn sm" href="${escHtml(opts.hapiPublicUrl.replace(/\/+$/, ""))}/usage" target="_blank" rel="noreferrer">对照 HAPI ↗</a>`
    : "";
  const staticAssets = getPortalStaticAssets();
  const bootstrapTag = bootstrapData !== undefined ? `<script>window.__PORTAL_BOOTSTRAP__=${safeJsonForScript(bootstrapData)};</script>` : "";
  const adminNavHtml = isAdmin
    ? `
          <button type="button" class="sb-item" data-tab="usage" id="nav-usage" onclick="showTab('usage')">
            <span class="sb-item-l">
              <svg class="ico" viewBox="0 0 24 24"><path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/></svg>
              <span>用量与额度</span>
            </span>
            <span class="sb-cnt" id="sb-cnt-usage">-</span>
          </button>
          <button type="button" class="sb-item" data-tab="voice" id="nav-voice" onclick="showTab('voice')">
            <span class="sb-item-l">
              <svg class="ico" viewBox="0 0 24 24"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>
              <span>G14 语音中心</span>
            </span>
            <span class="dot" id="sb-voice-dot"></span>
          </button>`
    : "";

  const statsBarHtml = isAdmin
    ? `        <div class="stats-bar">
          <div class="stat-cell">
            <div class="stat-lbl">在线执行机</div>
            <div class="stat-val" id="k-envs">-</div>
            <div class="stat-sub" id="k-envs-sub">检测中...</div>
          </div>
          <div class="stat-cell">
            <div class="stat-lbl">项目 / 活跃线程</div>
            <div class="stat-val" id="k-proj">-</div>
            <div class="stat-sub" id="k-thr-sub">-</div>
          </div>
          <div class="stat-cell">
            <div class="stat-lbl">累计历史 Token</div>
            <div class="stat-val" id="k-tokens">-</div>
            <div class="stat-sub" id="k-tokens-sub">-</div>
          </div>
          <div class="stat-cell">
            <div class="stat-lbl">运行中 / 待审批</div>
            <div class="stat-val" id="k-attn">-</div>
            <div class="stat-sub" id="k-sub-sub">-</div>
          </div>
        </div>`
    : `        <div class="stats-bar">
          <div class="stat-cell">
            <div class="stat-lbl">在线执行机</div>
            <div class="stat-val" id="k-envs">-</div>
            <div class="stat-sub" id="k-envs-sub">检测中...</div>
          </div>
          <div class="stat-cell">
            <div class="stat-lbl">我的项目</div>
            <div class="stat-val" id="k-proj">-</div>
            <div class="stat-sub" id="k-proj-sub">-</div>
          </div>
          <div class="stat-cell">
            <div class="stat-lbl">活跃线程</div>
            <div class="stat-val" id="k-thr">-</div>
            <div class="stat-sub" id="k-thr-sub">-</div>
          </div>
          <div class="stat-cell">
            <div class="stat-lbl">运行中 / 待审批</div>
            <div class="stat-val" id="k-attn">-</div>
            <div class="stat-sub" id="k-sub-sub">-</div>
          </div>
        </div>`;

  const initialTabTitle = isAdmin ? "项目与主线" : "节点与状态面板";
  const pageTitle = isAdmin ? "T3 Admin · 运维管理后台" : "T3 Code · 节点与状态";
  const brandTag = isAdmin ? "Admin" : "Status";
  const navItemsHtml = isAdmin
    ? `
          <button type="button" class="sb-item active" data-tab="projects" onclick="showTab('projects')">
            <span class="sb-item-l">
              <svg class="ico" viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>
              <span>项目与主线</span>
            </span>
            <span class="sb-cnt" id="sb-cnt-proj">-</span>
          </button>
          <button type="button" class="sb-item" data-tab="threads" onclick="showTab('threads')">
            <span class="sb-item-l">
              <svg class="ico" viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"/></svg>
              <span>实时线程</span>
            </span>
            <span class="sb-cnt" id="sb-cnt-thr">-</span>
          </button>${adminNavHtml}
          <button type="button" class="sb-item" data-tab="fleet" id="nav-fleet" onclick="showTab('fleet')">
            <span class="sb-item-l">
              <svg class="ico" viewBox="0 0 24 24"><rect width="20" height="8" x="2" y="2" rx="2"/><rect width="20" height="8" x="2" y="14" rx="2"/><line x1="6" x2="6.01" y1="6" y2="6"/><line x1="6" x2="6.01" y1="18" y2="18"/></svg>
              <span>机群、用户与运维</span>
            </span>
          </button>`
    : `
          <button type="button" class="sb-item active" data-tab="fleet" id="nav-fleet" onclick="showTab('fleet')">
            <span class="sb-item-l">
              <svg class="ico" viewBox="0 0 24 24"><rect width="20" height="8" x="2" y="2" rx="2"/><rect width="20" height="8" x="2" y="14" rx="2"/><line x1="6" x2="6.01" y1="6" y2="6"/><line x1="6" x2="6.01" y1="18" y2="18"/></svg>
              <span>节点与状态</span>
            </span>
          </button>`;
  const surfaceSwitchHtml = isAdmin
    ? `
      <div>
        <div class="sb-group-lbl">视图</div>
        <nav class="sb-nav">
          <a class="sb-item" href="/_portal/" style="text-decoration:none">
            <span class="sb-item-l">
              <svg class="ico" viewBox="0 0 24 24"><path d="M3 12h18"/><path d="m9 6-6 6 6 6"/></svg>
              <span>返回轻量状态面板</span>
            </span>
          </a>
        </nav>
      </div>`
    : isAdminUser
      ? `
      <div>
        <div class="sb-group-lbl">管理</div>
        <nav class="sb-nav">
          <a class="sb-item" href="/_admin/" target="_top" style="text-decoration:none">
            <span class="sb-item-l">
              <svg class="ico" viewBox="0 0 24 24"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/></svg>
              <span>Admin 运维后台 ↗</span>
            </span>
          </a>
        </nav>
      </div>`
      : "";
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
<meta name="theme-color" content="#fafafa" />
<link rel="icon" href="/favicon.ico" sizes="48x48" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<title>${pageTitle}</title>
${THEME_BOOT_SCRIPT}
<link rel="stylesheet" href="/_portal/static/${staticAssets.cssName}" />
</head>
<body>
<div class="app">
  <div class="scrim" id="scrim" onclick="toggleSidebar(false)"></div>
  <aside class="sidebar" id="sidebar" aria-label="主导航">
    <div class="sb-head">
      <a class="sb-brand" href="${isAdmin ? "/_admin/" : "/_portal/"}" onclick="event.preventDefault();showTab('${isAdmin ? "projects" : "fleet"}')">
        ${T3_MARK_SVG}
        <span>T3 Code</span>
      </a>
      <span class="sb-tag">${brandTag}</span>
    </div>

    <div class="sb-scroll">
      <div>
        <div class="sb-group-lbl">${isAdmin ? "运维控制台" : "数据面板"}</div>
        <nav class="sb-nav">${navItemsHtml}
        </nav>
      </div>${surfaceSwitchHtml}

      <div>
        <div class="sb-group-lbl">执行机</div>
        <div class="sb-nav" id="sb-envs"></div>
      </div>
    </div>

    <div class="sb-foot">
      <div class="sb-user">
        <div class="avatar" id="sb-avatar">-</div>
        <div style="min-width:0">
          <div class="sb-uname" id="sb-uname">加载中</div>
          <div class="sb-urole" id="sb-urole">-</div>
        </div>
      </div>
      <div class="sb-foot-acts">
        <button type="button" class="btn ghost icon" id="theme-btn" onclick="cycleTheme()" title="切换外观" aria-label="切换外观"></button>
        <form method="POST" action="/_portal/logout" style="margin:0">
          <button type="submit" class="btn ghost icon" title="退出登录" aria-label="退出登录">
            <svg class="ico" viewBox="0 0 24 24"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" x2="9" y1="12" y2="12"/></svg>
          </button>
        </form>
      </div>
    </div>
  </aside>

  <div class="main-col">
    <header class="topbar">
      <div class="tb-l">
        <button type="button" class="btn ghost icon mobile-only" onclick="toggleSidebar()" aria-label="打开菜单">
          <svg class="ico" viewBox="0 0 24 24"><line x1="4" x2="20" y1="6" y2="6"/><line x1="4" x2="20" y1="12" y2="12"/><line x1="4" x2="20" y1="18" y2="18"/></svg>
        </button>
        <span class="tb-title" id="tb-title">${initialTabTitle}</span>
        <span class="tb-meta" id="tb-meta">连接中...</span>
      </div>
      <div class="tb-r">
        <button type="button" class="btn icon" id="refresh-btn" onclick="loadAll(true)" title="刷新状态" aria-label="刷新状态">
          <svg class="ico" id="refresh-ico" viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/></svg>
        </button>
        <a class="btn pri" id="open-t3-btn" href="/" onclick="event.preventDefault();enterMachine(STATE?.me?.activeEnvId)">
          <span>进入 T3</span>
          <svg class="ico" viewBox="0 0 24 24"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>
        </a>
      </div>
    </header>

    <main class="viewport">
      <div class="container">
        <div id="load-error" class="section-box hidden" role="alert" style="margin-bottom:10px">加载失败。<button type="button" class="btn sm" onclick="loadAll(true)">重试</button></div>
        <!-- Hairline Summary Bar -->
${statsBarHtml}

        ${isAdmin ? `<!-- TAB 1: PROJECTS & WORK OVERVIEW (Admin Console Only) -->
        <section id="tab-projects">
          ${isAdmin ? `<div id="briefing-panel" class="section-box hidden">
            <div class="section-hd">
              <h2>AI 工作简报 <span class="badge" id="brief-meta">-</span></h2>
              <div style="display:flex;gap:6px;align-items:center">
                <button type="button" class="btn sm" id="brief-gen-btn" onclick="generateBriefing()">生成最新简报</button>
                <button type="button" class="btn ghost sm" id="brief-toggle-btn" onclick="toggleBriefingBody()">收起</button>
              </div>
            </div>
            <div class="section-bd" id="briefing-body"></div>
          </div>` : ""}

          <div id="attention-panel" class="section-box hidden">
            <div class="section-hd">
              <h2><span class="dot warn"></span>需要关注 <span class="badge warn" id="attn-count">0</span></h2>
            </div>
            <div id="attention-list"></div>
          </div>

          <div class="lines-chips" id="lines-chips"></div>

          <div class="proj-layout" id="proj-layout">
            <aside class="lines-rail" id="lines-rail" aria-label="主线筛选">
              <div class="rail-title">
                <span>主线 / 支线 (<span id="line-total">0</span>)</span>
                <button type="button" class="btn ghost sm" id="add-line-toggle" onclick="toggleAddLine()" style="height:20px;padding:0 5px;font-size:11px">+ 新建</button>
              </div>
              <div id="add-line-box" class="hidden" style="padding:6px;margin-bottom:6px;border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--background)">
                <input class="field-sm" id="new-line-name" placeholder="主线名称..." style="width:100%;margin-bottom:6px" />
                <select class="ctrl" id="new-line-parent" style="width:100%;max-width:none;margin-bottom:6px"><option value="">作为顶级主线</option></select>
                <div style="display:flex;gap:4px">
                  <button type="button" class="btn sm pri" style="flex:1" onclick="createWorkLine()">创建</button>
                  <button type="button" class="btn sm" onclick="toggleAddLine(false)">取消</button>
                </div>
              </div>
              <div id="lines-tree"></div>
            </aside>

            <div>
              <div id="env-filter-chips" style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px"></div>
              <div class="toolbar">
                <div class="search-wrap">
                  <svg class="ico" viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
                  <input class="search-input" id="proj-search" placeholder="搜索项目名称、路径、主线、摘要或最近线程..." oninput="renderProjects()" />
                </div>
                <span class="badge" id="proj-count">0 个项目</span>
              </div>
              <div class="proj-grid" id="projects-grid"></div>
            </div>
          </div>
        </section>

        <!-- TAB 2: LIVE THREADS (Prominent Project Attribution + Grouped / Flat View) -->
        <section id="tab-threads" class="hidden">
          <div class="toolbar">
            <div class="search-wrap">
              <svg class="ico" viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
              <input class="search-input" id="thr-search" placeholder="按项目名、主线、线程标题、模型或分支搜索..." oninput="renderThreads()" />
            </div>
            <select class="ctrl" id="thr-env-filter" onchange="selectEnvFilter(this.value)" style="height:32px;max-width:180px" aria-label="按执行机筛选">
              <option value="ALL">全部执行机</option>
            </select>
            <select class="ctrl" id="thr-proj-filter" onchange="setThreadProjectFilter(this.value)" style="height:32px;max-width:210px" aria-label="按项目筛选">
              <option value="ALL">全部项目</option>
            </select>
            <div class="seg-inline" role="tablist" id="thr-view-seg">
              <button type="button" class="active" data-view="grouped" onclick="setThreadView('grouped')">按项目分组</button>
              <button type="button" data-view="flat" onclick="setThreadView('flat')">按时间列表</button>
            </div>
            <div class="seg-inline" role="tablist" id="thr-seg">
              <button type="button" class="active" data-mode="active" onclick="setThreadMode('active')">活跃</button>
              <button type="button" data-mode="running" onclick="setThreadMode('running')">运行中</button>
              <button type="button" data-mode="all" onclick="setThreadMode('all')">全部</button>
            </div>
            <span class="badge" id="thr-total">0</span>
          </div>
          <div id="threads-list"></div>
        </section>

        <!-- TAB 3: USAGE & SUBSCRIPTIONS (Centralized Subscriptions + OMP + 100B Historical Ledger) -->
        <section id="tab-usage" class="hidden">
          <div class="section-box" id="subs-section-box">
            <div class="section-hd">
              <h2>全机群订阅额度与余额 <span class="badge ok" id="subs-count-badge">VIRCS 集中采集</span></h2>
              <div style="display:flex;gap:8px;align-items:center">
                <span class="badge">跨机去重合并</span>
                <button type="button" class="btn sm" onclick="loadAll(true)">刷新</button>
              </div>
            </div>
            <div class="section-bd">
              <div class="proj-grid" id="subs-grid"></div>
            </div>
          </div>

          <div class="section-box" id="cx2cc-box">
            <div class="section-hd">
              <h2>CX2CC 模型网关实时额度</h2>
              <span class="badge" id="cx2cc-plan">查询中...</span>
            </div>
            <div class="section-bd" id="cx2cc-body">加载中...</div>
          </div>

          <div class="section-box" id="omp-usage-box">
            <div class="section-hd">
              <h2>OMP 用量与性能 <span class="badge" id="omp-usage-badge">检测中...</span></h2>
              <span class="badge">Sessions + agent.db</span>
            </div>
            <div class="section-bd" id="omp-usage-body">加载中...</div>
          </div>

          <div class="section-box">
            <div class="section-hd">
              <h2>全历史统一 Token 账本 <span class="badge" id="usage-cutoff-badge">-</span></h2>
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                <div class="seg-inline" id="usage-range-seg">
                  <button type="button" class="active" data-range="all" onclick="loadUsageRange('all')">全部历史</button>
                  <button type="button" data-range="30d" onclick="loadUsageRange('30d')">近 30 天</button>
                  <button type="button" data-range="7d" onclick="loadUsageRange('7d')">近 7 天</button>
                </div>
                <select class="ctrl" id="usage-host-filter" onchange="loadUsageRange(USAGE_RANGE, this.value)" style="height:28px;max-width:190px">
                  <option value="ALL">全部主机</option>
                </select>
                ${hapiUsageLinkHtml}
              </div>
            </div>
            <div class="section-bd" id="usage-ledger-box">加载中...</div>
          </div>
        </section>

        <!-- TAB 4: G14 VOICE HUB (VoxCPM2 + CAM++ Enrollment + Voice QA + Qwen Realtime) -->
        <section id="tab-voice" class="hidden">
          <div class="section-box">
            <div class="section-hd">
              <h2>G14 自生成语音工作台（VoxCPM2 + CAM++ + Qwen Realtime）</h2>
              <span id="voice-badge" class="badge">检测中...</span>
            </div>
            <div class="section-bd">
              <div class="table-wrap" style="border:1px solid var(--border);border-radius:var(--radius-sm);margin-bottom:14px">
                <table>
                  <tbody>
                    <tr><td style="color:var(--muted-foreground);width:130px">G14 推理引擎</td><td id="voice-status-detail">检测中...</td></tr>
                    <tr><td style="color:var(--muted-foreground)">上游隧道 / LAN</td><td id="voice-upstream-detail">读取中...</td></tr>
                    <tr><td style="color:var(--muted-foreground)">实时语音 &amp; 声纹</td><td id="voice-vp-detail">读取中...</td></tr>
                  </tbody>
                </table>
              </div>

              <div class="toolbar" style="margin-bottom:10px">
                <div class="search-wrap" style="max-width:240px">
                  <svg class="ico" viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
                  <input class="search-input" id="voice-search" placeholder="筛选 94 个声线..." oninput="renderVoiceSelect()" />
                </div>
                <select class="ctrl" id="voice-select" style="height:32px;max-width:340px;flex:1"></select>
                <button type="button" class="btn" onclick="saveDefaultVoice()">设为默认声线</button>
              </div>

              <textarea class="field-area" id="voice-text" placeholder="输入要通过 G14 VoxCPM2 实时合成的中文或英文文本...">你好，这里是 T3 Companion G14 语音中心，当前由本地 GPU 实时合成。</textarea>
              <div class="toolbar" style="margin-top:10px;margin-bottom:0">
                <button type="button" class="btn pri" id="voice-synth-btn" onclick="synthesizeVoice()">合成并试听</button>
                <audio id="voice-audio" controls class="hidden" style="height:32px;flex:1;min-width:200px"></audio>
              </div>
            </div>
          </div>

          <div class="section-box">
            <div class="section-hd">
              <h2>CAM++ 主人声纹录入（浏览器麦克风 → G14 192 维向量）</h2>
              <span class="badge" id="vp-enroll-badge">就绪</span>
            </div>
            <div class="section-bd">
              <div style="font-size:12px;color:var(--muted-foreground);margin-bottom:10px">
                点击录制 4 秒语音（16kHz 单声道 PCM），自动发送到 G14 <code class="inline">/speaker/embed</code> 提取 192 维声纹并持久化到 ECS Companion。
              </div>
              <div class="toolbar" style="margin-bottom:0">
                <button type="button" class="btn pri" id="vp-rec-btn" onclick="enrollVoiceprint()">开始录制 4 秒声纹</button>
                <button type="button" class="btn" onclick="clearVoiceprint()">清除自录声纹</button>
              </div>
            </div>
          </div>

          <div class="section-box">
            <div class="section-hd">
              <h2>项目语音问答（Voice Q&amp;A）</h2>
              <span class="badge" id="voice-qa-badge">ECS LLM + G14 播报</span>
            </div>
            <div class="section-bd">
              <div class="form-inline" style="margin-bottom:8px">
                <input class="field-sm" id="voice-qa-input" placeholder="问我：现在有哪些项目在运行？哪个线程需要审批？" style="flex:1;min-width:220px" onkeydown="if(event.key==='Enter')askVoiceQa()" />
                <label style="display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--muted-foreground);cursor:pointer">
                  <input type="checkbox" id="voice-qa-autospeak" checked /> 自动 G14 朗读
                </label>
                <button type="button" class="btn pri" id="voice-qa-btn" onclick="askVoiceQa()">提问</button>
              </div>
              <div id="voice-qa-result" class="qa-answer hidden"></div>
            </div>
          </div>
        </section>` : ""}

        <!-- TAB 5: FLEET, WEB/PWA, MOBILE PAIRING, WEB PUSH & OPS -->
        <section id="tab-fleet" class="${isAdmin ? "hidden" : ""}">
          ${!isAdmin ? `<div class="section-box">
            <div class="section-hd">
              <h2>Web / PWA 零更新客户端（推荐）</h2>
              <span class="badge ok">刷新即更新 · 免装 DMG/签名弹窗</span>
            </div>
            <div class="section-bd" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
              <div style="font-size:12.5px;color:var(--muted-foreground);line-height:19px;flex:1;min-width:220px">
                日常直接打开 <code class="inline">${escHtml(publicUrl)}</code> 即可统一访问你已授权的全部执行机，可在「设置 → 外观 → 界面视图」中随时切换新视图与传统视图。在 Chrome / Edge 地址栏点「安装应用」或 Safari 点「添加到程序坞 / 主屏幕」即可获得独立应用窗口，前端更新随服务端实时生效。
              </div>
              <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                <a class="btn pri" href="/" target="_top">打开 T3 对话界面 →</a>
              </div>
            </div>
          </div>` : ""}
          <div class="section-box" id="fleet-nodes-box">
            <div class="section-hd">
              <h2>T3 执行机节点</h2>
              <div style="display:flex;gap:8px;align-items:center">
                <button type="button" class="btn sm" id="refresh-providers-btn" onclick="refreshAllProviders()">刷新全部 Provider</button>
                <span class="badge" id="fleet-online-badge">-</span>
              </div>
            </div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>节点</th><th>名称</th><th>隔离范围</th><th>连通状态</th><th>已接入 Provider / 模型</th><th>主机运行状态 (CPU / 内存 / 磁盘 / 运行时长)</th><th>项目 / 线程</th><th>操作</th></tr></thead>
                <tbody id="envs-tbody"></tbody>
              </table>
            </div>
          </div>
          <div class="section-box">
            <div class="section-hd"><h2>T3 界面模式</h2><span class="badge" id="ui-mode-current">加载中</span></div>
            <div class="section-bd" style="display:flex;gap:8px;flex-wrap:wrap">
              <button type="button" class="btn" onclick="setUiMode('unified')">统一多机视图</button>
              <button type="button" class="btn" onclick="setUiMode('classic')">传统单机视图</button>
            </div>
          </div>
          <div class="section-box">
            <div class="section-hd">
              <h2>原生客户端安装包（可选：Android APK / macOS DMG）</h2>
              <span class="badge" id="apk-count-badge">检查中...</span>
            </div>
            <div class="section-bd" id="downloads-box">加载中...</div>
          </div>

          <div class="section-box" id="fleet-mobile-pair-box">
            <div class="section-hd">
              <h2>原生客户端一键配对（macOS 桌面端 / iPhone / Android）</h2>
              <button type="button" class="btn sm pri" id="mobile-pair-btn" onclick="generateMobilePairing()">生成我的在线主机配对码</button>
            </div>
            <div class="section-bd">
              <div style="font-size:12px;color:var(--muted-foreground);margin-bottom:10px">
                每台主机均分配了独立 HTTPS 子域名（<code class="inline">&lt;节点&gt;.${escHtml(publicHost)}</code>，支持原生 DPoP 自动续期与 WebSocket）。在 macOS 桌面端（T3 Code DMG）或手机端点击「添加环境」，直接点击「在桌面端打开」、扫描二维码或粘贴配对链接即可接入（配对码 5 分钟有效、单次使用）。
              </div>
              <div id="mobile-pair-grid" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:12px">
                <div style="font-size:12.5px;color:var(--muted-foreground)">点击右上角按钮即时签发已授权在线主机的配对二维码与桌面端配对链接。</div>
              </div>
            </div>
          </div>

          <div class="section-box">
            <div class="section-hd">
              <h2>浏览器 / 手机锁屏 Web Push（VAPID）</h2>
              <span class="badge" id="push-status-badge">检测中...</span>
            </div>
            <div class="section-bd">
              <div style="font-size:12px;color:var(--muted-foreground);margin-bottom:10px">
                当节点上下线、Agent 等待人工审批或长任务完成时，直接通过浏览器 Service Worker (<code class="inline">/sw.js</code>) 推送到手机/桌面锁屏通知栏。
              </div>
              <div class="toolbar" style="margin-bottom:0">
                <button type="button" class="btn pri" id="push-sub-btn" onclick="enableWebPush()">开启本设备锁屏推送</button>
                <button type="button" class="btn" id="push-unsub-btn" onclick="disableWebPush()">退订本设备</button>
                <button type="button" class="btn" id="push-test-btn" onclick="sendTestPush()">发送测试推送</button>
              </div>
            </div>
          </div>

          ${isAdmin ? `<div class="section-box">
            <div class="section-hd">
              <h2>跨会话个人长期记忆（Personal Memory）</h2>
              <span class="badge" id="memory-source-badge">-</span>
            </div>
            <div class="section-bd">
              <textarea class="field-area" id="memory-text" style="min-height:110px" placeholder="记录你的编码偏好、部署规范、主机约定等..."></textarea>
              <div class="toolbar" style="margin-top:8px;margin-bottom:0">
                <button type="button" class="btn pri" id="memory-save-btn" onclick="saveUserMemory()">保存个人记忆</button>
                <span style="font-size:11.5px;color:var(--muted-foreground)" id="memory-meta"></span>
              </div>
            </div>
          </div>

          <div class="section-box" id="fleet-users-box">
            <div class="section-hd">
              <h2>多用户账号与实例绑定</h2>
              <span class="badge">HAPI 继承 + Companion 独立管理</span>
            </div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>用户</th><th>角色 / 来源</th><th>授权 / Token</th><th>绑定 T3 实例</th><th>操作</th></tr></thead>
                <tbody id="users-tbody"></tbody>
              </table>
            </div>
            <div class="section-bd" style="border-top:1px solid var(--border)">
              <div style="font-size:12px;font-weight:500;margin-bottom:8px">新增独立账号（或重置本地密码）</div>
              <div class="form-inline">
                <input class="field-sm" id="nu-name" placeholder="用户名 (如 dev2)" />
                <input class="field-sm" id="nu-pass" type="password" placeholder="密码 (≥6位)" />
                <select class="ctrl" id="nu-role" style="height:30px;max-width:110px"><option value="user">user</option><option value="admin">admin</option></select>
                <select class="ctrl" id="nu-env" style="height:30px;max-width:160px"></select>
                <button type="button" class="btn pri" onclick="createStandaloneUser()">创建账号</button>
              </div>
              <div id="issued-token-box" class="token-callout hidden"></div>
            </div>
          </div>

          <div class="section-box" id="fleet-grants-box">
            <div class="section-hd">
              <h2>同机多用户 CLI 订阅授权（Admin 委托）</h2>
              <span class="badge ok">保留自行导入 · 支持按需共享</span>
            </div>
            <div class="section-bd" style="padding-bottom:8px;font-size:12px;color:var(--muted-foreground)">
              针对与 Admin 共用同一物理机的隔离实例，Admin 可按 CLI 粒度授权共享本机已有订阅，或保留「用户自行导入/登录」模式。授权同步仅分发凭据与 CLI 运行时路径，严格隔离对话记录、工作区与项目列表。
            </div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>目标隔离实例</th><th>CLI / Provider</th><th>授权模式</th><th>状态</th><th>操作</th></tr></thead>
                <tbody id="cli-grants-tbody"></tbody>
              </table>
            </div>
          </div>

          <div class="section-box" id="fleet-events-box">
            <div class="section-hd">
              <h2>ECS 监控动态与 Webhook 提醒</h2>
              <span class="badge" id="webhook-badge">未配置</span>
            </div>
            <div class="section-bd">
              <div class="form-inline" style="margin-bottom:12px">
                <input class="field-sm" id="webhook-url" placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/... 或其他 Webhook URL" style="flex:1;min-width:220px" />
                <button type="button" class="btn" onclick="saveWebhook(false)">保存</button>
                <button type="button" class="btn" onclick="saveWebhook(true)">保存并测试</button>
              </div>
              <div class="hlist" id="events-list"></div>
            </div>
          </div>` : ""}

          <div class="section-box" id="fleet-onboard-box">
            <div class="section-hd">
              <h2>新节点接入命令</h2>
            </div>
            <div class="section-bd" id="onboarding-cmds"></div>
          </div>
        </section>
      </div>
    </main>
  </div>
</div>

<div class="toast" id="toast" role="status" aria-live="polite"></div>

${bootstrapTag}
<script defer src="/_portal/static/${isAdmin ? staticAssets.jsAdminName : staticAssets.jsUserName}"></script>
</body>
</html>`;
}
