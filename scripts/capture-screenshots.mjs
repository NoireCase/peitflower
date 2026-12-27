#!/usr/bin/env node
// 用本机 Chrome headless + CDP 打开真实产品页面，注入每日存档并截取地图/差异视图。
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = process.cwd();
const OUT = resolve(process.env.PEITFLOWER_SIM_OUT ?? resolve(tmpdir(), 'peitflower-acceptance', 'deliver', '花田规划-14天验收'));
const SHOT_DIR = resolve(OUT, '02-每日截图');
const URL = process.env.PEITFLOWER_URL ?? 'http://127.0.0.1:5186/';
const PORT = Number(process.env.CDP_PORT ?? 9333);

function resolveChrome() {
  const envPath = process.env.PEITFLOWER_CHROME ?? process.env.CHROME_PATH;
  if (envPath && existsSync(envPath)) return envPath;
  const candidates = process.platform === 'darwin'
    ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
      ]
    : process.platform === 'win32'
      ? [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
          .filter(Boolean)
          .flatMap((base) => [
            join(String(base), 'Google/Chrome/Application/chrome.exe'),
            join(String(base), 'Microsoft/Edge/Application/msedge.exe'),
          ])
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/snap/bin/chromium',
        ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found) return found;
  throw new Error('未找到 Chrome/Chromium/Edge，请通过 PEITFLOWER_CHROME 或 CHROME_PATH 指定浏览器路径');
}

const CHROME = resolveChrome();
const PROFILE = mkdtempSync(join(tmpdir(), 'peitflower-chrome-'));

mkdirSync(SHOT_DIR, { recursive: true });

const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
  '--disable-background-networking', '--disable-extensions', '--mute-audio',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, '--window-size=1440,900', 'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getWsUrl() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await res.json();
      const page = list.find((x) => x.type === 'page');
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(150);
  }
  throw new Error('Chrome CDP 未启动');
}

const wsUrl = await getWsUrl();
const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let seq = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(String(ev.data));
  if (msg.id && pending.has(msg.id)) {
    const { resolve: rr, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(msg.error.message));
    else rr(msg.result);
  }
};
function send(method, params = {}) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + JSON.stringify(r.exceptionDetails.exception?.description ?? ''));
  return r.result?.value;
}
async function waitFor(expression, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ok = await evaluate(`Boolean(${expression})`).catch(() => false);
    if (ok) return;
    await sleep(120);
  }
  throw new Error('等待超时：' + expression);
}

await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url: URL });
await sleep(600);

async function injectSave(savePath) {
  const raw = readFileSync(savePath, 'utf-8');
  JSON.parse(raw); // ensure valid JSON
  // 传入完整 JSON 字符串（通过 JSON.stringify 再嵌入，避免转义问题）
  const expr = `(async () => {
    const saveText = ${JSON.stringify(raw)};
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('peitflower-store', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('save')) db.createObjectStore('save');
      };
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('save', 'readwrite');
        tx.objectStore('save').put(saveText, 'current');
        tx.oncomplete = () => { db.close(); resolve(true); };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });
    return true;
  })()`;
  await evaluate(expr);
}

async function openPlanner(savePath, wantDiff) {
  await injectSave(savePath);
  await send('Page.reload');
  await sleep(500);
  await waitFor(`document.querySelector('.pf-nav') && !document.querySelector('.pf-boot')`, 20000);
  await sleep(250);
  await evaluate(`(() => {
    const btn = [...document.querySelectorAll('.pf-nav button')].find((b) => {
      const text = b.textContent.replace(/\\s+/g, '');
      return text.includes('花田') || text.includes('问田');
    });
    if (!btn) throw new Error('未找到花田/问田导航按钮');
    btn.click();
    return true;
  })()`);
  await waitFor(`document.querySelector('.pfp-map-col') && document.querySelector('.pfp-map-bar')`, 15000);
  await sleep(500);
  if (wantDiff) {
    const ok = await evaluate(`(() => {
      const btn = [...document.querySelectorAll('.pfp-seg button')].find((b) => b.textContent.trim() === '差异');
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`);
    if (!ok) throw new Error('差异视图按钮不可用：' + savePath);
    await sleep(450);
  }
  await evaluate(`window.scrollTo(0, 0); document.documentElement.scrollTop = 0; document.fonts && document.fonts.ready;`);
  await sleep(250);
  const state = await evaluate(`(() => {
    const badge = document.querySelector('.pfp-view-badge');
    const stage = document.querySelector('.pfp-map-stage');
    const map = document.querySelector('.pfp-map-stage svg') || document.querySelector('.pfp-map-stage');
    const rect = stage ? stage.getBoundingClientRect() : null;
    return {
      badge: badge ? badge.textContent.trim() : '',
      badgeClass: badge ? badge.className : '',
      scrollHeight: stage ? stage.scrollHeight : 0,
      clientHeight: stage ? stage.clientHeight : 0,
      scrollTop: document.documentElement.scrollTop,
      fields: stage ? stage.querySelectorAll('[aria-label]').length : 0,
    };
  })()`);
  return state;
}

async function shot(filename) {
  const res = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  writeFileSync(resolve(SHOT_DIR, filename), Buffer.from(res.data, 'base64'));
}

const targets = [];
for (let day = 0; day <= 14; day += 1) {
  const nn = String(day).padStart(2, '0');
  targets.push({ day, nn, kind: 'map', save: resolve(OUT, `03-每日存档/Day${nn}-确认后.json`), file: `Day${nn}-确认后地图.png`, wantDiff: false });
  targets.push({ day, nn, kind: 'diff', save: resolve(OUT, `03-每日存档/Day${nn}-建议生成后.json`), file: `Day${nn}-生成建议后差异视图.png`, wantDiff: true });
}
const onlyDay = process.env.PEITFLOWER_ONLY_DAY;
const onlyKind = process.env.PEITFLOWER_ONLY_KIND;
const selected = targets.filter((t) => (onlyDay === undefined || String(t.day) === onlyDay) && (onlyKind === undefined || t.kind === onlyKind));
const log = [];
for (const t of selected) {
  if (!existsSync(t.save)) throw new Error('缺少存档：' + t.save);
  const state = await openPlanner(t.save, t.wantDiff);
  if (t.wantDiff && !String(state.badgeClass).includes('is-diff')) throw new Error(`Day${t.nn} 未进入差异视图：${JSON.stringify(state)}`);
  if (!t.wantDiff && String(state.badgeClass).includes('is-plan') ) throw new Error(`Day${t.nn} 地图仍处于推荐视图：${JSON.stringify(state)}`);
  await shot(t.file);
  log.push({ file: t.file, state });
  console.log(`${t.file} ${JSON.stringify(state)}`);
}
writeFileSync(resolve(OUT, '02-每日截图/截图索引.json'), JSON.stringify(log, null, 2));
ws.close();
chrome.kill('SIGTERM');
await sleep(300);
try {
  rmSync(PROFILE, { recursive: true, force: true });
} catch {
  // 临时浏览器 profile 清理失败不影响截图结果。
}
