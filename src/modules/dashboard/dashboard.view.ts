import { dashboardText, type DashboardLanguage } from "./dashboard-language.js";

type Translate = (english: string) => string;

interface KeyRow {
  id: string;
  name: string;
  issued: string;
  legacy: boolean;
  pending: boolean;
  revoked: boolean;
  hasThread: boolean;
  threadUrl: string | null;
}

interface LegacyKeyRow {
  id: string;
  agent?: string | undefined;
  threadUrl: string | null;
}

export interface DashboardPageData {
  keys: KeyRow[];
  legacyKeys: LegacyKeyRow[];
  mcpUrl?: string;
  oauthConnections?: { id: string; keyId: string | null; name: string; expiresAt: number; revokedAt: string | null; keyRevoked: boolean }[];
  issuedKey?: string;
  error?: string;
  legacyConfirmation?: { id: string; threadName: string };
}

export function loginPage(nonce: string, language: DashboardLanguage, csrf: string, error?: string): string {
  const t = (english: string) => escapeHtml(dashboardText(language, english));
  const title = t("Notify Bot admin sign-in");
  return page(nonce, language, title, `<main class="login" id="main">
    <section class="panel login-card">
      <div class="login-header">${brand}${languageButton(language, t)}</div>
      <h1>${title}</h1>
      ${error ? `<p class="alert" role="alert">${t(error)}</p>` : ""}
      <form method="post" action="/dashboard/login" class="stack">
        ${csrfInput(csrf)}
        <label for="password">${t("Admin password")}</label>
        <input id="password" name="password" type="password" autocomplete="current-password" aria-describedby="password-hint" required autofocus>
        <p class="hint" id="password-hint">${t("Use the admin password configured by the bot owner.")}</p>
        <button class="primary">${t("Sign in")}</button>
      </form>
    </section>
  </main>`);
}

export function dashboardPage(nonce: string, language: DashboardLanguage, csrf: string, data: DashboardPageData): string {
  const t = (english: string) => escapeHtml(dashboardText(language, english));
  const issuedKey = data.issuedKey;
  const managed = data.keys.map((key) => keyRow(key, csrf, t)).join("");
  const legacy = data.legacyKeys.map((key) => legacyRow(key, csrf, t)).join("");
  const confirmation = data.legacyConfirmation;
  return page(nonce, language, `${t("Discord notification keys")} · Notify Bot`, `<header class="top"><div class="frame top-inner">
    <a class="home" href="/dashboard">${brand}</a>
    <div class="top-actions">${issuedKey ? "" : languageButton(language, t)}
      <form method="post" action="/dashboard/logout">${csrfInput(csrf)}<button>${t("Sign out")}</button></form>
    </div>
  </div></header>
  <main class="frame content" id="main">
    ${data.error ? `<p class="alert" role="alert">${t(data.error)}</p>` : ""}
    ${issuedKey ? `<section class="panel result">
      <h1>${t("API key created")}</h1>
      <p>${t("Copy this key now. It is shown once. Use it as the bearer token in your notification client.")}</p>
      <div class="secret"><input aria-label="${t("New API key")}" id="issued-key" type="text" value="${escapeHtml(issuedKey)}" readonly spellcheck="false" autocomplete="off">
        <button class="primary" data-copy data-copied="${t("Copied to clipboard.")}" data-selected="${t("Key selected. Use your device’s copy command.")}">${t("Copy key")}</button></div>
      <p class="copy-status" role="status" data-copy-status></p>
      ${data.mcpUrl ? `<div class="secret"><input id="mcp-url" aria-label="${t("MCP URL:")}" value="${escapeHtml(data.mcpUrl)}" readonly><button type="button" data-copy-url>${t("Copy MCP URL")}</button></div>` : ""}
      <p class="hint">${t("For ChatGPT, approve access using the OAuth owner secret and optionally an active Dashboard API key. OAuth tokens are only for MCP.")}</p>
      <a href="/dashboard">${t("Back to API keys")}</a>
    </section>` : confirmation ? `<section class="panel result">
      <h1>${t("Assign an environment key")}</h1>
      <p>${t("All clients using this key will send future notifications to the new thread after setup succeeds.")}</p>
      ${legacyForm(confirmation.id, csrf, t, confirmation.threadName)}
      <p><a href="/dashboard">${t("Cancel")}</a></p>
    </section>` : `<div class="heading">
      <h1>${t("Discord notification keys")}</h1>
      <p>${t("Assign a key to a named Discord thread.")}</p>
    </div>
    <div class="layout">
      <div class="lists">
        <section class="panel" aria-labelledby="keys-title">
          <h2 id="keys-title">${t("API keys")}</h2>
          ${managed ? `<ul class="rows">${managed}</ul>` : `<p class="empty">${t("No dashboard keys yet.")}</p>`}
        </section>
        ${legacy ? `<section class="panel" aria-labelledby="env-title"><h2 id="env-title">${t("Environment keys")}</h2><ul class="rows">${legacy}</ul></section>` : ""}
        <section class="panel" aria-labelledby="oauth-title">
          <h2 id="oauth-title">${t("OAuth connections")}</h2>
          <p class="hint">${t("For ChatGPT, approve access using the OAuth owner secret and optionally an active Dashboard API key. OAuth tokens are only for MCP.")}</p>
          <p class="hint">${t("MCP URL:") } <code>${escapeHtml(data.mcpUrl ?? "/mcp")}</code> · ${t("Direct clients can use the API key as a Bearer token.")}</p>
          ${data.oauthConnections?.length ? `<ul class="rows">${data.oauthConnections.map(connection => `<li class="row">
            <div class="row-name"><strong>${escapeHtml(connection.name)}</strong><span>${escapeHtml(connection.id.slice(0, 8))} · ${t("Expires")} ${escapeHtml(new Date(connection.expiresAt * 1000).toISOString().slice(0, 10))}</span></div>
            <div class="row-actions"><span class="status">${t(connection.revokedAt || connection.keyRevoked ? "Revoked" : connection.expiresAt <= Date.now() / 1000 ? "Expired" : "Active")}</span>
              ${connection.revokedAt ? "" : `<form method="post" action="/dashboard/oauth/${encodeURIComponent(connection.id)}/revoke">${csrfInput(csrf)}<button class="danger">${t("Revoke OAuth connection")}</button></form>`}
            </div></li>`).join("")}</ul>` : `<p class="empty">${t("No OAuth connections yet.")}</p>`}
        </section>
      </div>
      <section class="panel" aria-labelledby="issue-title">
        <h2 id="issue-title">${t("Create an API key")}</h2>
        <form class="stack issue" method="post" action="/dashboard/keys" autocomplete="off">
          ${csrfInput(csrf)}
          <label for="thread-name">${t("Discord thread name")}</label>
          <input id="thread-name" name="threadName" placeholder="${t("Bot notifications")}" maxlength="200" required>
          <label for="key-mode">${t("Key mode")}</label>
          <select id="key-mode" name="mode">
            <option value="generate">${t("Generate automatically")}</option>
            <option value="manual">${t("Enter a key manually")}</option>
            <option value="import">${t("Paste an existing key")}</option>
          </select>
          <div class="stack" data-supplied>
            <label for="supplied-key">${t("API key")}</label>
            <input id="supplied-key" type="password" name="token" maxlength="550" autocomplete="new-password" spellcheck="false" aria-describedby="key-hint">
            <p class="hint" id="key-hint">${t("Leave blank when generating a key. Import accepts one key or one environment entry.")}</p>
          </div>
          <button class="primary">${t("Create key")}</button>
        </form>
      </section>
    </div>`}
  </main>`);
}

function keyRow(key: KeyRow, csrf: string, t: Translate): string {
  const url = key.threadUrl;
  const state = key.revoked ? "Revoked" : key.pending ? "Setup pending" : key.hasThread ? "Active" : "Thread not created";
  return `<li class="row">
    <div class="row-name"><strong>${escapeHtml(key.name)}</strong><span>${t(key.legacy ? "Environment key" : "Dashboard key")} · ${escapeHtml(key.issued)}</span></div>
    <div class="row-actions">
      <span class="status ${key.hasThread && !key.revoked && !key.pending ? "live" : ""}">${t(state)}</span>
      ${url ? discordLink(url, t("Open in Discord")) : ""}
      ${!key.revoked && (!key.hasThread || key.pending) ? `<form method="post" action="/dashboard/keys/${encodeURIComponent(key.id)}/thread">${csrfInput(csrf)}<button>${t(key.pending ? "Retry setup" : "Create thread now")}</button></form>` : ""}
      ${key.revoked ? "" : `<details class="revoke"><summary>${t("Revoke")}</summary><form method="post" action="/dashboard/keys/${encodeURIComponent(key.id)}/revoke">${csrfInput(csrf)}<p>${t("This key will stop accepting new requests.")}</p><button class="danger">${t("Revoke key")}</button></form></details>`}
    </div>
  </li>`;
}

function legacyRow(key: LegacyKeyRow, csrf: string, t: Translate): string {
  return `<li class="row legacy">
    <div class="row-name"><strong>${key.agent ? escapeHtml(key.agent) : t("Shared key")}</strong><span>${t("Fingerprint")} ${escapeHtml(key.id)}</span></div>
    <div class="row-actions">
      ${key.threadUrl ? discordLink(key.threadUrl, t("Open platform thread")) : `<span class="status">${t("No dedicated thread")}</span>`}
      <details><summary>${t("Create dedicated thread")}</summary>${legacyForm(key.id, csrf, t)}</details>
    </div>
  </li>`;
}

function legacyForm(id: string, csrf: string, t: Translate, threadName = ""): string {
  return `<form class="stack assignment" method="post" action="/dashboard/legacy-keys/${encodeURIComponent(id)}/thread">
    ${csrfInput(csrf)}
    <label for="name-${escapeHtml(id)}">${t("Discord thread name")}</label>
    <input id="name-${escapeHtml(id)}" name="threadName" value="${escapeHtml(threadName)}" maxlength="200" required>
    <label class="confirm"><input name="confirm" type="checkbox" value="yes" required> ${t("Move future notifications from all clients using this key.")}</label>
    <button class="primary">${t("Create and assign thread")}</button>
  </form>`;
}

function discordLink(url: string, label: string): string {
  return `<a class="button" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
}

function languageButton(language: DashboardLanguage, t: Translate): string {
  const target = language === "vi" ? "en" : "vi";
  return `<form class="language" method="get" action="/dashboard" aria-label="${t("Language")}">
    <button type="submit" name="lang" value="${target}" lang="${target}">${target === "en" ? "English" : "Tiếng Việt"}</button>
  </form>`;
}

function csrfInput(csrf: string): string {
  return `<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char] ?? char));
}

function page(nonce: string, language: DashboardLanguage, title: string, content: string): string {
  return `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${title}</title><link rel="icon" href="/favicon.ico?v=notify-bot"><style nonce="${nonce}">${styles}</style></head>
    <body>${content}<script nonce="${nonce}">${script}</script></body></html>`;
}

const brand = '<span class="brand"><span class="brand-mark" aria-hidden="true"></span>Notify Bot</span>';

const script = `
  const mode = document.querySelector('#key-mode');
  if (mode) {
    const supplied = document.querySelector('[data-supplied]');
    const input = supplied.querySelector('input');
    const update = () => {
      const generated = mode.value === 'generate';
      supplied.hidden = generated;
      input.disabled = generated;
      input.required = !generated;
    };
    mode.addEventListener('change', update);
    update();
  }
  const copyUrl = document.querySelector('[data-copy-url]');
  if (copyUrl) copyUrl.addEventListener('click', async () => {
    const input = document.querySelector('#mcp-url');
    if (!input) return;
    try { await navigator.clipboard.writeText(input.value); copyUrl.textContent = 'Copied'; }
    catch { input.select(); }
  });
  const copy = document.querySelector('[data-copy]');
  if (copy) {
    const field = document.querySelector('#issued-key');
    const status = document.querySelector('[data-copy-status]');
    addEventListener('pagehide', () => { field.value = ''; });
    addEventListener('pageshow', (event) => { if (event.persisted) location.replace('/dashboard'); });
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(field.value);
        status.textContent = copy.dataset.copied;
      } catch {
        field.focus();
        field.select();
        status.textContent = copy.dataset.selected;
      }
    });
  }
`;

const styles = `
  :root{color-scheme:dark;--bg:#0c0e19;--surface:#151a2b;--edge:#2d354d;--text:#f0eff8;--muted:#abb2ca;--accent:#c0a9ff;--focus:#dacdff;font:16px/1.5 system-ui,sans-serif}
  *{box-sizing:border-box} [hidden]{display:none!important}
  body{margin:0;min-height:100vh;background:radial-gradient(ellipse at 78% 0, #242047 0, transparent 55%),var(--bg);color:var(--text)}
  h1,h2,p{margin:0} h1{font-size:clamp(1.7rem,4vw,2.5rem);line-height:1.15;letter-spacing:-.04em} h2{font-size:1.05rem;letter-spacing:-.01em}
  p,.row-name span{color:var(--muted)} a{color:var(--accent);text-underline-offset:.2em} a:hover{color:var(--focus)}
  :focus-visible{outline:2px solid var(--focus);outline-offset:3px} button,input,select{font:inherit}
  button,.button,summary{border:1px solid var(--edge);border-radius:.55rem;background:#1c2438;color:var(--text);padding:.5rem .72rem;min-height:2.5rem;cursor:pointer;font-size:.86rem;text-decoration:none}
  button:hover,.button:hover,summary:hover{background:#29324b} .primary{background:var(--accent);border-color:transparent;color:#1a1031;font-weight:700} .primary:hover{background:#d5c4ff} .danger{border-color:#8e5364;color:#ffd3dd}
  label{font-size:.88rem;font-weight:600} input:not([type=checkbox]),select{width:100%;min-width:0;min-height:2.65rem;padding:.55rem .75rem;border:1px solid var(--edge);border-radius:.5rem;background:#101423;color:var(--text)}
  input::placeholder{color:#939bb5} .hint,.row-name span,.empty,.status,.copy-status{font-size:.8rem}
  .frame{width:min(calc(100% - 2rem),76rem);margin-inline:auto} .top{background:#0e1120;border-bottom:1px solid var(--edge)} .top-inner{min-height:4.2rem;display:flex;align-items:center;justify-content:space-between;gap:.75rem;padding-block:.5rem;flex-wrap:wrap}
  .top-actions,.login-header{display:flex;align-items:center;gap:.65rem;flex-wrap:wrap} .login-header{justify-content:space-between} .language button{border-color:#7262a1;background:#211b37;color:var(--accent);margin:0;white-space:nowrap} .language button:hover{background:#30264d}
  .brand{display:inline-flex;align-items:center;gap:.65rem;font-weight:750;letter-spacing:-.025em;color:var(--text)} .brand-mark{width:1.45rem;height:1.45rem;background:var(--accent);border:5px double #26203b;border-radius:.38rem;transform:rotate(-12deg)} .home{text-decoration:none}
  .content{padding-block:2.6rem} .heading{margin-bottom:1.5rem} .heading p{margin-top:.45rem} .layout{display:grid;grid-template-columns:minmax(0,1.65fr) minmax(17rem,1fr);gap:1.25rem;align-items:start} .lists{display:grid;gap:1.15rem;min-width:0}
  .panel{padding:1.22rem;background:var(--surface);border:1px solid var(--edge);border-radius:.8rem;min-width:0} .panel h2{margin-bottom:1rem} .stack{display:grid;gap:.55rem} .issue .primary{margin-top:.45rem} .empty{padding:.85rem 0 .25rem}
  .rows{list-style:none;margin:0;padding:0} .row{display:grid;gap:.65rem;padding:.9rem 0;border-top:1px solid var(--edge)} .row:last-child{padding-bottom:0} .row-name{display:grid;gap:.12rem;overflow-wrap:anywhere} .row-actions{display:flex;align-items:flex-start;flex-wrap:wrap;gap:.45rem} .status{color:var(--muted);border:1px solid var(--edge);border-radius:1rem;padding:.23rem .55rem;align-self:center} .live{color:#abedc9;border-color:#375a52}
  details{max-width:100%} details[open]{flex-basis:100%;padding-bottom:.4rem} summary{width:fit-content;display:flex;align-items:center} .assignment,.revoke form{margin-top:.65rem;padding:.78rem;background:#101423;border:1px solid var(--edge);border-radius:.5rem} .assignment button{justify-self:start} .confirm{display:flex;align-items:start;gap:.55rem;color:var(--muted);font-weight:400} .confirm input{margin-top:.25rem} .revoke form p{margin-bottom:.5rem}
  .alert{border:1px solid #8e5364;color:#ffcfdb;background:#2a1d2b;border-radius:.55rem;padding:.6rem .8rem;margin-bottom:1rem} .result{max-width:43rem} .result p{margin:.6rem 0} .secret{display:flex;gap:.6rem;align-items:stretch} .secret input{font-family:ui-monospace,monospace;font-size:.88rem} .copy-status{min-height:1.2em}
  .login{display:grid;place-items:center;min-height:100vh;padding:1rem} .login-card{width:min(100%,25rem);padding:1.7rem} .login-card h1{margin:1.1rem 0;font-size:1.65rem} .login-card button{margin-top:.65rem}
  @media(max-width:760px){.layout{grid-template-columns:1fr}.layout>section{grid-row:1}.content{padding-block:1.65rem}.panel{padding:1rem}}
  @media(max-width:390px){.secret{display:grid}}
`;
