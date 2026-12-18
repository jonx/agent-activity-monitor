// Captures the demo window for the screenshot (see capture.sh), over the Chrome DevTools Protocol of the VS Code
// started with --remote-debugging-port: no screen recording permission is needed, and only that window is read.
//   node capture.js <port> <out.png>
'use strict';
const fs = require('fs');
const [port, out] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pending = new Map();
    ws.onmessage = (m) => {
      const j = JSON.parse(m.data);
      if (!j.id || !pending.has(j.id)) return;
      const [ok, ko] = pending.get(j.id);
      pending.delete(j.id);
      if (j.error) ko(new Error(JSON.stringify(j.error))); else ok(j.result);
    };
    ws.onerror = () => reject(new Error('cannot connect to the window'));
    ws.onopen = () => resolve({
      send: (method, params = {}) => new Promise((ok, ko) => { const n = ++id; pending.set(n, [ok, ko]); ws.send(JSON.stringify({ id: n, method, params })); }),
      close: () => ws.close(),
    });
  });
}

// The rows of the tree, top to bottom: label, whether it is unfolded, and where its twistie is.
const ROWS = `JSON.stringify([...document.querySelectorAll('.part.sidebar .monaco-list-row')].map((r) => {
  const b = r.getBoundingClientRect();
  const t = (r.querySelector('.monaco-tl-twistie') || r).getBoundingClientRect();
  return { label: (r.querySelector('.label-name') || r).textContent, expanded: r.getAttribute('aria-expanded'), x: t.x + t.width / 2, y: b.y + b.height / 2 };
}).sort((a, b) => a.y - b.y))`;
const SIDEBAR = `(() => { const s = document.querySelector('.part.sidebar').getBoundingClientRect();
  return JSON.stringify({ x: s.x, y: s.y, w: s.width, title: (document.querySelector('.part.sidebar .composite.title h2') || {}).textContent || '' }); })()`;
const ICON = `(() => { const a = [...document.querySelectorAll('.activitybar .action-item a.action-label')].find((x) => /^Agent Activity/.test(x.getAttribute('aria-label') || ''));
  if (!a) return ''; const b = a.getBoundingClientRect(); return JSON.stringify({ x: b.x + b.width / 2, y: b.y + b.height / 2 }); })()`;

(async () => {
  // The workbench page of the demo window, once it is there.
  let page = null;
  for (let i = 0; i < 60 && !page; i++) {
    try { page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page' && /workbench/.test(t.url)); } catch { /* not listening yet */ }
    if (!page) await sleep(500);
  }
  if (!page) throw new Error('no VS Code window on that port');
  const p = await connect(page.webSocketDebuggerUrl);
  const ev = async (expression) => {
    const r = await p.send('Runtime.evaluate', { expression, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
    return r.result.value;
  };
  const mouse = (type, x, y, extra = {}) => p.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...extra });
  const click = async (x, y) => { await mouse('mouseMoved', x, y, { button: 'none' }); await mouse('mousePressed', x, y); await mouse('mouseReleased', x, y); };
  const rows = async () => JSON.parse(await ev(ROWS));
  const side = async () => JSON.parse(await ev(SIDEBAR));
  // Unfold or fold the first row with that label, if it is not already so.
  const toggle = async (label, unfold) => {
    const r = (await rows()).find((x) => x.label === label && x.expanded === (unfold ? 'false' : 'true'));
    if (r) { await click(r.x, r.y); await sleep(350); }
  };

  // Open the view, and make the side bar wide enough for the status bar items below it.
  let icon = '';
  for (let i = 0; i < 40 && !(icon = await ev(ICON)); i++) await sleep(250);
  if (!icon) throw new Error('the extension is not in the activity bar');
  let s = await side();
  if (!/Agent Activity/.test(s.title)) { const at = JSON.parse(icon); await click(at.x, at.y); await sleep(1000); s = await side(); }
  if (Math.abs(s.x + s.w - 600) > 4) {
    const from = s.x + s.w + 1;
    await mouse('mouseMoved', from, 400, { button: 'none' });
    await mouse('mousePressed', from, 400);
    for (let i = 1; i <= 10; i++) { await mouse('mouseMoved', from + ((600 - from) * i) / 10, 400, { buttons: 1 }); await sleep(20); }
    await mouse('mouseReleased', 600, 400);
    await sleep(500);
  }
  for (let i = 0; i < 40 && !(await rows()).some((r) => r.label === 'webshop'); i++) await sleep(250);

  await toggle('Other agent processes', false);
  await toggle('Run the payment test suite', true);
  await toggle('Recent', true);
  // The last group lists the agents really running on this machine: not part of the demo.
  await ev(`(() => { for (const r of document.querySelectorAll('.part.sidebar .monaco-list-row')) if ((r.querySelector('.label-name') || r).textContent === 'Other agent processes') r.style.visibility = 'hidden'; })()`);
  // No hover, focus or selection left from the clicks.
  await mouse('mouseMoved', 1000, 500, { button: 'none' });
  await ev(`(() => { for (const e of document.querySelectorAll('.part.sidebar .monaco-list-row.focused, .part.sidebar .monaco-list-row.selected')) e.classList.remove('focused', 'selected'); if (document.activeElement) document.activeElement.blur(); })()`);
  await sleep(300);

  s = await side();
  const height = await ev('innerHeight');
  const shot = await p.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: s.y - 4, width: s.x + s.w + 6, height: height - (s.y - 4), scale: 1 } });
  fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
  for (const r of await rows()) if (r.label !== 'Other agent processes') console.log(r.label);
  console.log('status bar:', await ev(`[...document.querySelectorAll('.statusbar .statusbar-item')].map((i) => i.textContent.trim()).filter(Boolean).join(' | ')`));
  p.close();
})().catch((e) => { console.error(`capture: ${e.message}`); process.exit(1); });
