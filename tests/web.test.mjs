// Drives a real browser against the web version: Spendline.html and web/sw.js served on this PC at /spendline/.
// Run:  node tests/web.test.mjs [chrome]     (Edge is the default)
// The served folder, browser profile and downloads go to work/, which git ignores.
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'spending-tracker-v1';
const RUN = join(ROOT, 'work', 'run-web'), SITE = join(RUN, 'site'), DOWN = join(RUN, 'downloads'), TMP = join(RUN, 'tmp');
const EXE = process.argv[2] === 'chrome' ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
rmSync(RUN, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); // only this script writes here
for (const d of [SITE, DOWN, TMP]) mkdirSync(d, { recursive: true });
copyFileSync(join(ROOT, 'Spendline.html'), join(SITE, 'index.html'));
copyFileSync(join(ROOT, 'web', 'sw.js'), join(SITE, 'sw.js'));

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(what, fn, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) { const v = await fn(); if (v) return v; }
  throw new Error('Timed out waiting for ' + what);
}
let passed = 0; const failures = [];
function check(name, actual, expected = true) {
  const ok = expected instanceof RegExp ? expected.test(actual) : isDeepStrictEqual(actual, expected);
  if (ok) passed++; else failures.push(name);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n       got      ${JSON.stringify(actual)}\n       expected ${expected instanceof RegExp ? expected : JSON.stringify(expected)}`}`);
}
const section = t => console.log('\n# ' + t);

/* ---------- the site, with the same caching headers as GitHub Pages ---------- */
const asked = []; // every path the browser asked the server for
let server, port = 0;
async function serve() {
  server = createServer((req, res) => {
    asked.push(req.url);
    const name = { '/spendline/': 'index.html', '/spendline/sw.js': 'sw.js' }[req.url];
    if (!name) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': name.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8', 'Cache-Control': 'max-age=600' });
    res.end(readFileSync(join(SITE, name)));
  });
  await new Promise(r => server.listen(port, '127.0.0.1', r));
  port = server.address().port;
}
async function stopServer() {
  server.closeAllConnections();
  await new Promise(r => server.close(r));
}

/* ---------- browser over raw CDP ---------- */
let child, socket, nextId = 0, waiting, listeners;
const requests = []; // every request the page itself made
const pageErrors = [];
function send(method, params = {}, sessionId) {
  const id = ++nextId;
  return new Promise((ok, no) => { waiting.set(id, { ok, no, method }); setTimeout(no, 30000, new Error('No answer to ' + method)).unref(); socket.send(JSON.stringify({ id, method, params, sessionId })); });
}
async function launch() {
  const profile = join(RUN, 'profile'), portFile = join(profile, 'DevToolsActivePort');
  rmSync(portFile, { force: true });
  child = spawn(EXE, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, `--disk-cache-dir=${join(RUN, 'cache')}`,
    '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-networking', '--disable-component-update', '--disable-breakpad',
    '--proxy-server=127.0.0.1:9', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--window-size=1366,768', '--lang=en-IN', 'about:blank'],
    { env: { ...process.env, TEMP: TMP, TMP }, stdio: 'ignore' });
  const [dport, path] = await until('browser to start', () => existsSync(portFile) && readFileSync(portFile, 'utf8').trim().split('\n').length === 2 && readFileSync(portFile, 'utf8').trim().split('\n'), 20000);
  waiting = new Map(); listeners = new Set();
  socket = new WebSocket(`ws://127.0.0.1:${dport}${path}`);
  await new Promise((ok, no) => { socket.onopen = ok; socket.onerror = no; });
  socket.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.no(new Error(`${w.method}: ${m.error.message}`)) : w.ok(m.result); return; }
    if (m.method === 'Network.requestWillBeSent' && !/^(blob|data):/.test(m.params.request.url)) requests.push(m.params.request.url);
    if (m.method === 'Network.webSocketCreated') requests.push(m.params.url);
    if (m.method === 'Runtime.exceptionThrown') pageErrors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') pageErrors.push(m.params.args.map(a => a.value ?? a.description).join(' '));
    if (m.method === 'Log.entryAdded' && (m.params.entry.level === 'error' || /Content Security Policy/i.test(m.params.entry.text))) pageErrors.push(m.params.entry.text);
    for (const l of [...listeners]) l(m);
  };
  socket.onclose = ({ code }) => { for (const w of waiting.values()) w.no(new Error(`Browser went away during ${w.method} (socket ${code}, exit ${child.exitCode} ${child.signalCode})`)); };
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DOWN });
}
async function quit() {
  const mine = child, gone = new Promise(r => mine.once('exit', r));
  const force = setTimeout(() => mine.kill(), 8000);
  await send('Browser.close').catch(() => {});
  await gone;
  clearTimeout(force);
  await sleep(700); // the profile lock is released a moment later
}

class Page {
  static async open(offline = false) {
    const p = new Page();
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    p.sid = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    for (const d of ['Page', 'Runtime', 'Network', 'Log']) await p.cdp(d + '.enable');
    if (offline) await p.cdp('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    await p.cdp('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
    await p.load();
    return p;
  }
  cdp(method, params) { return send(method, params, this.sid); }
  async load() {
    const loaded = new Promise(r => { const l = m => { if (m.sessionId === this.sid && m.method === 'Page.loadEventFired') { listeners.delete(l); r(); } }; listeners.add(l); });
    await this.cdp('Page.navigate', { url: `http://127.0.0.1:${port}/spendline/` });
    await loaded;
  }
  async run(code) {
    const r = await this.cdp('Runtime.evaluate', { expression: code, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`${code}: ${r.exceptionDetails.exception?.description}`);
    return r.result.value;
  }
  shown(sel) { return this.run(`document.querySelector(${JSON.stringify(sel)}).checkVisibility()`); }
  // A real mouse click in the middle of the element.
  async click(sel, contains) {
    const find = `[...document.querySelectorAll(${JSON.stringify(sel)})].find(e => e.checkVisibility() && (${JSON.stringify(contains ?? '')} === '' || (e.getAttribute('aria-label') || e.innerText).includes(${JSON.stringify(contains ?? '')})))`;
    const spot = await this.run(`(() => { const e = ${find}; if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    if (!spot) throw new Error(`Nothing to click: ${sel} ${contains ?? ''}`);
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await this.cdp('Input.dispatchMouseEvent', { type, ...spot, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
  }
  async key(key) {
    const code = { Enter: 13, Backspace: 8 }[key], text = key === 'Enter' ? '\r' : undefined;
    await this.cdp('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, text, windowsVirtualKeyCode: code });
    await this.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode: code });
  }
  async type(text) { for (const c of text) await this.cdp('Input.dispatchKeyEvent', { type: 'char', text: c }); }
  async add(cat, amount) {
    await this.click('#amount');
    await this.type(String(amount));
    await this.click('.chip', cat);
    await this.key('Enter');
  }
  async amounts() { return JSON.parse(await this.run(`localStorage.getItem('${KEY}')`) ?? 'null')?.entries.map(e => e.amount); }
  // The saved copy is ready once the worker is active and the page is in its cache.
  saved() { return until('the offline copy', () => this.run(`navigator.serviceWorker.getRegistration().then(async r => !!r?.active && !!(await caches.match('./', { cacheName: 'spendline' })))`)); }
}

try {
  await serve();
  await launch();
  let p = await Page.open();
  section('First visit, online');
  check('first run asks for payday', await p.shown('#setup'));
  await p.saved();
  // Stand-ins for another app on the same site.
  await p.run(`caches.open('patter test').then(c => c.put('/patter-test/x', new Response('keep me')))`);
  await p.run(`localStorage.setItem('patter test', 'keep me too')`);
  await p.click('#payday');
  await p.type('1');
  await p.key('Enter');
  await p.add('Groceries', 250);
  check('an entry is saved through the page', await p.amounts(), [25000]);
  await p.load();
  check('the entry survives a reload', [await p.shown('#app'), await p.amounts()], [true, [25000]]);
  check('no script or CSP errors', pageErrors, []);

  section('No server and no network, browser restarted');
  await quit();
  await stopServer();
  check('the server is really stopped', await fetch(`http://127.0.0.1:${port}/spendline/`).then(() => false, () => true));
  await launch();
  p = await Page.open(true);
  check('the network is off', await p.run('navigator.onLine'), false);
  check('the page opens', await p.run('document.title'), 'Spendline');
  check('the old entry is there', [await p.shown('#app'), await p.amounts()], [true, [25000]]);
  check('the entry is listed on screen', await p.run(`document.querySelector('#entries-sum').textContent`), '1 entry, ₹250 in all');
  await p.add('Fun', 99);
  check('a new entry can be saved', await p.amounts(), [25000, 9900]);
  await p.load();
  check('it survives another offline reload', [await p.run(`document.querySelector('#entries-sum').textContent`), await p.amounts()], ['2 entries, ₹349 in all', [25000, 9900]]);
  await p.click('#export-backup');
  const name = await until('a download', () => readdirSync(DOWN).find(f => !/\.(crdownload|tmp)$/.test(f)));
  await sleep(150);
  check('backup still downloads', name, /^spendline-backup-.*\.json$/);
  check('backup holds both entries', JSON.parse(readFileSync(join(DOWN, name), 'utf8')).entries.map(e => e.amount), [25000, 9900]);

  section('A new version on the server');
  writeFileSync(join(SITE, 'index.html'), readFileSync(join(SITE, 'index.html'), 'utf8').replace('<title>Spendline</title>', '<title>Spendline changed</title>'));
  await serve();
  await p.cdp('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await p.load();
  check('the new page is shown on the next load', await p.run('document.title'), 'Spendline changed');
  check('entries are kept', await p.amounts(), [25000, 9900]);
  await until('the new copy', () => p.run(`caches.match('./', { cacheName: 'spendline' }).then(r => r.text()).then(t => t.includes('Spendline changed'))`));
  await stopServer();
  await p.load();
  check('offline again, the new page is the saved one', [await p.run('document.title'), await p.amounts()], ['Spendline changed', [25000, 9900]]);

  section('Only its own things');
  check('the page asks for nothing except itself and sw.js', requests.filter(u => ![`http://127.0.0.1:${port}/spendline/`, `http://127.0.0.1:${port}/spendline/sw.js`].includes(u)), []);
  check('the server was asked for nothing else', asked.filter(u => u !== '/spendline/' && u !== '/spendline/sw.js'), []);
  check('only the two caches exist', (await p.run('caches.keys()')).sort(), ['patter test', 'spendline']);
  check('the other cache is untouched', await p.run(`caches.open('patter test').then(async c => [(await c.keys()).length, await (await c.match('/patter-test/x')).text()])`), [1, 'keep me']);
  check('the other saved item is untouched', await p.run(`localStorage.getItem('patter test')`), 'keep me too');
  check('no script or CSP errors anywhere', pageErrors, []);
  await quit();
} catch (e) {
  failures.push('the run stopped'); console.log('FAIL ' + (e.stack ?? e)); console.log('errors seen:', pageErrors, 'asked:', asked);
  child?.kill();
}
if (server?.listening) await stopServer();
console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? ': ' + failures.join('; ') : ''}`);
process.exit(failures.length ? 1 : 0);
