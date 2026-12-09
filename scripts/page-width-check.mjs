#!/usr/bin/env node
/**
 * The phone-width guard.
 *
 * A console page that scrolls sideways at 390 px is a page whose right-hand
 * column cannot be reached with a thumb: a table that is not wrapped, a header
 * row that will not wrap, a grid that never collapses. Those regressions are
 * invisible on a desktop and easy to reintroduce, so this drives a real Chrome
 * at phone width over the routes that matter and fails when the document is
 * wider than the viewport.
 *
 * Tables are allowed to overflow inside `.table-wrap` (that wrapper scrolls);
 * the document itself is not. The check is the document's `scrollWidth`, so a
 * wide cell inside a wrapper is fine and a wide card is not.
 *
 *   node scripts/page-width-check.mjs --base http://127.0.0.1:8080 \
 *     --cookie "telno_session=..." /estate /interviews
 *
 * The cookie is a signed-in session for a browser already open in Chrome behind
 * the DevTools protocol (default 127.0.0.1:9222), or pass `--port`. Exit status
 * is non-zero for any overflow, so it can run in CI or before a deploy.
 */

const args = process.argv.slice(2);
const value = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? fallback : args[index + 1];
};

const base = String(value('base', process.env.TELNO_BASE || 'http://127.0.0.1:8080')).replace(/\/$/, '');
const port = Number(value('port', process.env.CDP_PORT || 9222));
const cookie = value('cookie', process.env.TELNO_COOKIE || '');
const width = Number(value('width', 390));
const height = Number(value('height', 844));
const routes = args.filter((arg) => arg.startsWith('/'));
const paths = routes.length
  ? routes
  : ['/', '/estate', '/communications', '/billing', '/interviews', '/ontrak', '/numbers'];

const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json().catch(() => []);
const target = targets.find((entry) => entry.type === 'page');
if (!target) {
  console.error(`No Chrome page target on 127.0.0.1:${port}. Start Chrome with --remote-debugging-port=${port}.`);
  process.exit(2);
}

const ws = new WebSocket(target.webSocketDebuggerUrl);
let seq = 0;
const pending = new Map();
const opened = new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true });
  ws.addEventListener('error', reject, { once: true });
});
ws.addEventListener('message', (event) => {
  const message = JSON.parse(event.data);
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message);
    pending.delete(message.id);
  }
});
const send = (method, params = {}) =>
  new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (expression) => {
  const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (response.result?.exceptionDetails) throw new Error(response.result.exceptionDetails.text);
  return response.result?.result?.value;
};

await opened;
await send('Page.enable');
await send('Runtime.enable');
await send('Network.enable');
await send('Emulation.setDeviceMetricsOverride', {
  width,
  height,
  deviceScaleFactor: 2,
  mobile: true,
});

if (cookie) {
  const [name, ...rest] = cookie.split('=');
  const host = new URL(base).hostname;
  await send('Network.setCookie', {
    name,
    value: rest.join('='),
    domain: host,
    path: '/',
    // A session cookie for a plain-http LAN address is what the console uses.
    secure: base.startsWith('https'),
  });
}

const results = [];
for (const path of paths) {
  const url = new URL(path, `${base}/`).href;
  await send('Page.navigate', { url });
  // Wait for the document and one painted frame; a single-page app renders after
  // `complete`, so a short settle is what makes the measurement about the page
  // rather than about the shell.
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const ready = await evaluate('document.readyState');
    if (ready === 'complete') break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  await new Promise((resolve) => setTimeout(resolve, 600));

  const measured = await evaluate(`(() => {
    const docW = document.documentElement.scrollWidth;
    const wide = [...document.querySelectorAll('body *')]
      .filter((el) => el.getBoundingClientRect().right > innerWidth + 1)
      .filter((el) => !el.closest('.table-wrap') || el.classList.contains('table-wrap'))
      .slice(0, 5)
      .map((el) => el.tagName.toLowerCase() + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\\s+/)[0] : ''));
    return { docW, inner: innerWidth, title: document.title, wide };
  })()`);

  const overflows = measured.docW > measured.inner + 1;
  results.push({ path, ...measured, overflows });
  const mark = overflows ? 'FAIL' : 'ok  ';
  const title = measured.title ? `  ${measured.title.slice(0, 40)}` : '';
  console.log(
    `${mark} ${String(measured.docW).padStart(4)} / ${measured.inner} px  ${path}${title}` +
      (overflows && measured.wide.length ? `  — ${measured.wide.join(', ')}` : '')
  );
}

ws.close();
const bad = results.filter((entry) => entry.overflows);
console.log(
  `\n${results.length - bad.length}/${results.length} pages fit ${width} px` +
    (bad.length ? ` — ${bad.map((entry) => entry.path).join(', ')} overflow` : '')
);
process.exit(bad.length ? 1 : 0);
