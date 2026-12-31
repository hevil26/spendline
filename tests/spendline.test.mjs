// Drives a real browser, cut off from the network, against the real file:// page.
// Run:  node tests/spendline.test.mjs [chrome]     (Edge is the default)
// The browser profile, downloads and screenshots go to work/, which git ignores.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const WORK = join(dirname(fileURLToPath(import.meta.url)), '..', 'work'); // made below if missing
const APP = join(WORK, '..', 'Spendline.html');
const URL_ = pathToFileURL(APP).href;
const KEY = 'spending-tracker-v1';
const RUN = join(WORK, 'run'), DOWN = join(RUN, 'downloads'), TMP = join(RUN, 'tmp'), FILES = join(RUN, 'files');
const EXE = process.argv[2] === 'chrome' ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' : 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
rmSync(RUN, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); // only this script writes here
for (const d of [DOWN, TMP, FILES]) mkdirSync(d, { recursive: true });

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

/* ---------- browser over raw CDP ---------- */
let child, socket, nextId = 0, waiting, listeners;
const outside = []; // every request that is not file:, blob: or data:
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
    '--proxy-server=127.0.0.1:9', '--host-resolver-rules=MAP * ~NOTFOUND', '--window-size=1366,768', '--lang=en-IN', 'about:blank'],
    { env: { ...process.env, TEMP: TMP, TMP }, stdio: 'ignore' });
  const [port, path] = await until('browser to start', () => existsSync(portFile) && readFileSync(portFile, 'utf8').trim().split('\n').length === 2 && readFileSync(portFile, 'utf8').trim().split('\n'), 20000);
  waiting = new Map(); listeners = new Set();
  socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  await new Promise((ok, no) => { socket.onopen = ok; socket.onerror = no; });
  socket.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.no(new Error(`${w.method}: ${m.error.message}`)) : w.ok(m.result); return; }
    if (m.method === 'Network.requestWillBeSent' && !/^(file|blob|data):/.test(m.params.request.url)) outside.push(m.params.request.url);
    if (m.method === 'Network.webSocketCreated') outside.push(m.params.url);
    if (m.method === 'Runtime.exceptionThrown') pageErrors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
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

const at = (date, time = '01:00') => Date.parse(`${date}T${time}:00+05:30`); // 1 am in India is still yesterday in UTC
class Page {
  static async open(date) {
    const p = new Page();
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    p.sid = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    p.targetId = targetId;
    for (const d of ['Page', 'Runtime', 'Network', 'DOM']) await p.cdp(d + '.enable');
    await p.cdp('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    await p.cdp('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Kolkata' });
    await p.cdp('Page.setInterceptFileChooserDialog', { enabled: true });
    await p.size(1366, 768);
    await p.load(date);
    return p;
  }
  cdp(method, params) { return send(method, params, this.sid); }
  size(width, height, mobile = false) { return this.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile }); }
  async load(date, time) {
    if (this.script) await this.cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: this.script });
    this.script = (await this.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
      const Real = Date; let shift = ${at(date, time)} - Real.now();
      window.__clock = t => { shift = t - Real.now(); };
      window.Date = class extends Real { constructor(...a) { a.length ? super(...a) : super(Real.now() + shift); } static now() { return Real.now() + shift; } };
    })()` })).identifier;
    const loaded = new Promise(r => { const l = m => { if (m.sessionId === this.sid && m.method === 'Page.loadEventFired') { listeners.delete(l); r(); } }; listeners.add(l); });
    await this.cdp('Page.navigate', { url: this.url ?? URL_ });
    await loaded;
  }
  async run(code) {
    const r = await this.cdp('Runtime.evaluate', { expression: code, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`${code}: ${r.exceptionDetails.exception?.description}`);
    return r.result.value;
  }
  text(sel) { return this.run(`document.querySelector(${JSON.stringify(sel)}).innerText.replace(/\\s+/g, ' ').trim()`); }
  texts(sel) { return this.run(`[...document.querySelectorAll(${JSON.stringify(sel)})].map(e => e.innerText.replace(/\\s+/g, ' ').trim())`); }
  shown(sel) { return this.run(`document.querySelector(${JSON.stringify(sel)}).checkVisibility()`); }
  value(sel) { return this.run(`document.querySelector(${JSON.stringify(sel)}).value`); }
  // A real mouse click in the middle of the element.
  async click(sel, contains) {
    const find = `[...document.querySelectorAll(${JSON.stringify(sel)})].find(e => e.checkVisibility() && (${JSON.stringify(contains ?? '')} === '' || (e.getAttribute('aria-label') || e.innerText).includes(${JSON.stringify(contains ?? '')})))`;
    const spot = await this.run(`(() => { const e = ${find}; if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    if (!spot) throw new Error(`Nothing to click: ${sel} ${contains ?? ''}`);
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await this.cdp('Input.dispatchMouseEvent', { type, ...spot, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
  }
  async key(key, modifiers = 0) {
    const code = { Enter: 13, Escape: 27, Tab: 9, ' ': 32, Backspace: 8, a: 65 }[key];
    const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined;
    await this.cdp('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, text, windowsVirtualKeyCode: code, modifiers });
    await this.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode: code, modifiers });
  }
  async type(text) { for (const c of text) await this.cdp('Input.dispatchKeyEvent', { type: 'char', text: c }); }
  async fill(sel, text) { await this.click(sel); await this.run('document.activeElement.select()'); await this.key('Backspace'); await this.type(text); }
  pickDate(date) { return this.run(`{ const d = document.querySelector('#date'); d.value = '${date}'; d.dispatchEvent(new Event('input', { bubbles: true })); }`); }
  // Clicks the day part of the date box, then presses real digit keys.
  async keyDate(digits) {
    const { x, y } = await this.run("(() => { const r = document.querySelector('#date').getBoundingClientRect(); return { x: r.x + 18, y: r.y + r.height / 2 }; })()");
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await this.cdp('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
    for (const c of digits) {
      const k = { key: c, code: 'Digit' + c, windowsVirtualKeyCode: c.charCodeAt(0) };
      await this.cdp('Input.dispatchKeyEvent', { type: 'keyDown', text: c, ...k });
      await this.cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
      await sleep(30);
    }
  }
  async secondYes(name) {
    await until('the second question', () => this.run(`document.querySelector('#ask').open && document.querySelector('#ask-text').textContent.includes(${JSON.stringify(`Check that ${name}`)})`));
    await this.click('#ask-yes');
    await until('the question to close', () => this.run("!document.querySelector('#ask').open"));
    await sleep(50);
  }
  // amount, chip, Enter: how a person does it. Relies on the amount box already having focus.
  async add(cat, amount, { note, date, repeat } = {}) {
    await this.type(String(amount));
    if (date) await this.pickDate(date);
    if (note) { await this.click('#note'); await this.type(note); }
    if (repeat) await this.click('#repeat-row');
    await this.click('.chip', cat);
    await this.key('Enter');
  }
  stored() { return this.run(`localStorage.getItem('${KEY}')`); }
  async data() { return JSON.parse(await this.stored()); }
  async seed(value, date) {
    await this.run(value === null ? 'localStorage.removeItem("' + KEY + '")' : `localStorage.setItem('${KEY}', ${JSON.stringify(typeof value === 'string' ? value : JSON.stringify(value))})`);
    await this.load(date);
  }
  async setUp(payday, salary) { await this.fill('#payday', payday); if (salary) await this.fill('#salary', salary); await this.key('Enter'); }
  async clock(date, time) { await this.run(`__clock(${at(date, time)}); window.dispatchEvent(new Event('focus'))`); }
  async chooseFile(path) {
    const chooser = new Promise(r => { const l = m => { if (m.sessionId === this.sid && m.method === 'Page.fileChooserOpened') { listeners.delete(l); r(m.params); } }; listeners.add(l); });
    await this.click('.restore');
    await this.cdp('DOM.setFileInputFiles', { files: [path], backendNodeId: (await chooser).backendNodeId });
  }
  async shot(name, full = false) {
    const { data } = await this.cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: full });
    writeFileSync(join(WORK, name), Buffer.from(data, 'base64'));
  }
  close() { return send('Target.closeTarget', { targetId: this.targetId }); }
}
// Runs the click, then returns the new file it produced.
async function downloaded(action) {
  const before = new Set(readdirSync(DOWN));
  await action();
  const name = await until('a download', () => readdirSync(DOWN).find(f => !before.has(f) && !/\.(crdownload|tmp)$/.test(f)));
  await sleep(150);
  // Moved away because headless mode overwrites a file of the same name; a normal browser adds (1).
  const path = join(FILES, `${readdirSync(FILES).length}-${name}`);
  renameSync(join(DOWN, name), path);
  return { name, path, text: readFileSync(path, 'utf8') };
}

/* ---------- expected numbers, worked out here and not taken from the app ---------- */
function inr(paise) { // hand-written Indian grouping, so the app's formatter is really checked
  let [whole, dec] = (paise / 100).toFixed(2).split('.'), out = whole.slice(-3);
  for (whole = whole.slice(0, -3); whole; whole = whole.slice(0, -2)) out = whole.slice(-2) + ',' + out;
  return '₹' + out + (dec === '00' ? '' : '.' + dec);
}
const cats = [['rent', 'Rent', true], ['food-delivery', 'Food delivery'], ['groceries', 'Groceries'], ['bills', 'Bills', true], ['fun', 'Fun']]
  .map(([id, name, fixed = false]) => ({ id, name, fixed, limit: null }));
const made = (list, { payday = 1, salary = null, bills = [] } = {}) => ({ version: 1, settings: { payday, salary }, categories: cats,
  entries: list.map(([date, categoryId, rupees], i) => ({ id: 'e' + i, date, amount: rupees * 100, categoryId, note: '' })), bills });

const FOOD = { 1: 420, 2: 465, 3: 510, 5: 640, 6: 495, 7: 380, 8: 455, 9: 430, 10: 520, 12: 690, 13: 545, 14: 360, 15: 475, 16: 440, 18: 615, 19: 580, 20: 530, 21: 390, 22: 410, 23: 450, 24: 505, 26: 525, 27: 350, 28: 300 };
const OTHER = [[1, 'Rent', 10000], [1, 'Transport', 500], [2, 'Groceries', 1850], [5, 'Bills', 2350], [6, 'Shopping', 1499], [8, 'Transport', 500], [9, 'Groceries', 1420],
  [10, 'Health', 320], [12, 'Eating out', 1240], [15, 'Transport', 500], [16, 'Groceries', 1610], [22, 'Transport', 500], [23, 'Groceries', 1275.5], [26, 'Fun', 450]];
const SALARY = 30000;

try {
  await launch();
  const html = readFileSync(APP, 'utf8');
  section('One file, nothing from outside');
  check('no web address anywhere in the file', html.match(/(https?|wss?):\/\/|\bsrc=|@import|\burl\(/g), null);
  check('no innerHTML', /innerHTML|insertAdjacentHTML|document\.write/.test(html), false);

  /* ================= the exact situation ================= */
  section('The situation: four weeks of quick entries, December 2026, payday 1');
  let p = await Page.open('2026-12-01');
  check('first run asks for payday', await p.text('#setup h2'), 'When does your salary arrive?');
  check('entry form waits for the first run', await p.shown('#app'), false);
  check('restore is offered on first run', await p.shown('#setup .restore'));
  await p.shot('first-run.png');
  await p.setUp('32', '30,000');
  check('payday 32 is refused', await p.text('#payday-error'), 'Type a day from 1 to 31.');
  check('nothing stored after a refused payday', await p.stored(), null);
  await p.fill('#payday', '1');
  await p.key('Enter');
  check('payday and salary stored in paise', (await p.data()).settings, { payday: 1, salary: SALARY * 100 });
  check('cursor is in the amount box', await p.run('document.activeElement.id'), 'amount');
  check('no category is picked for you', await p.run('document.querySelectorAll("#chips :checked").length'), 0);
  check('ten default categories', await p.texts('.chip'), ['Rent', 'Food delivery', 'Groceries', 'Eating out', 'Transport', 'Bills', 'Shopping', 'Health', 'Fun', 'Other']);

  await p.click('#cats-box summary');
  await p.fill('.cat:nth-child(2) .cat-limit input', '8,000');
  await p.fill('.cat:nth-child(4) .cat-limit input', '1500');
  await p.key('Enter');
  check('limits saved', (await p.data()).categories.filter(c => c.limit).map(c => [c.name, c.limit]), [['Food delivery', 800000], ['Eating out', 150000]]);

  const all = [], spent = {}; let total = 0, crossed = null, foodCrossed = null;
  for (let day = 1; day <= 28; day++) {
    const date = `2026-12-${String(day).padStart(2, '0')}`;
    await p.load(date);
    const todays = [...OTHER.filter(o => o[0] === day).map(o => [o[1], o[2]]), ...(FOOD[day] ? [['Food delivery', FOOD[day]]] : [])];
    for (const [cat, rupees] of todays) {
      await p.add(cat, rupees, { note: cat === 'Rent' ? 'December rent' : undefined });
      const paise = Math.round(rupees * 100);
      all.push([date, cat, paise]); spent[cat] = (spent[cat] ?? 0) + paise; total += paise;
      if (!crossed && total > SALARY * 100) crossed = day;
      if (cat === 'Food delivery' && !foodCrossed && spent[cat] > 800000) {
        foodCrossed = day;
        check(`day ${day}: saving says the limit is crossed`, await p.text('#said'), `Saved ${inr(paise)} for Food delivery. Food delivery is now ${inr(spent[cat] - 800000)} over its ₹8,000 limit.`);
      }
    }
    if (day === 2) check('day 2: too early to forecast', await p.text('#left'), `${inr(SALARY * 100 - total)} left of ₹30,000. It needs a few more days to work out how long that will last.`);
    if (day === 10) {
      // Walk forward a day at a time instead of using the app's formula.
      const pace = (total - spent.Rent - spent.Bills) / day;
      let left = SALARY * 100 - total, d = day;
      while (left > 0) { left -= pace; d++; }
      check('day 10: the date it runs out at this pace', await p.text('#left'), `${inr(SALARY * 100 - total)} left of ₹30,000. At this pace it runs out on ${d} Dec.`);
    }
    if (day === 19) check('day 19: money still left', await p.text('#left'), new RegExp(`^${inr(SALARY * 100 - total)} left of ₹30,000`));
    if (day === 20) check('day 20: salary ran out today', await p.text('#left'), `Your salary ran out on 20 Dec. You are ${inr(total - SALARY * 100)} over ₹30,000.`);
  }
  check('(test data) spending passes the salary on the 20th', crossed, 20);
  check('(test data) food is more than rent', spent['Food delivery'] > spent.Rent);

  const order = Object.entries(spent).sort((a, b) => b[1] - a[1]).map(([n]) => n);
  async function result(when) {
    check(`${when}: headline`, await p.text('#headline'), `Food delivery took ${inr(spent['Food delivery'])}. That is ${inr(spent['Food delivery'] - spent.Rent)} more than Rent.`);
    check(`${when}: ran-out date`, await p.text('#left'), `Your salary ran out on 20 Dec. You are ${inr(total - SALARY * 100)} over ₹30,000.`);
    check(`${when}: bars, biggest first`, await p.texts('#chart .name'), order);
    check(`${when}: bar amounts`, await p.texts('#chart .amt'), order.map(n => inr(spent[n])));
    check(`${when}: over-limit text`, await p.text('#chart li:first-child .state'), `${inr(spent['Food delivery'] - 800000)} over limit`);
    check(`${when}: near-limit text`, (await p.texts('#chart li')).find(t => t.startsWith('Eating out')), 'Eating out ₹1,240 Near limit, ₹260 left');
    check(`${when}: entries`, await p.text('#entries-sum'), `${all.length} entries, ${inr(total)} in all`);
    check(`${when}: stored entries`, (await p.data()).entries.map(e => [e.date, e.amount]), all.map(([d, , a]) => [d, a]));
  }
  await result('after four weeks');
  check('bar length matches the amount', await p.run(`(() => { const w = [...document.querySelectorAll('#chart li')].slice(0, 2).map(li => [...li.querySelectorAll('.bar')].reduce((t, b) => t + parseFloat(b.style.width), 0)); return Math.round(w[1] / w[0] * 1000); })()`), Math.round(spent.Rent / spent['Food delivery'] * 1000));

  await quit();
  await launch();
  p = await Page.open('2026-12-28');
  await result('after a full browser restart');

  section('Looks: sizes, light and dark');
  const fits = () => p.run('document.documentElement.scrollWidth <= innerWidth');
  check('1366 wide: no sideways scroll', await fits());
  check('1366x768: Save button and whole chart are visible without scrolling', await p.run(`['#save', '#left', '#chart'].every(s => { const r = document.querySelector(s).getBoundingClientRect(); return r.top >= 0 && r.bottom <= 768; })`));
  await p.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await p.shot('result-light-1366x768.png');
  await p.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await p.shot('result-dark-1366x768.png');
  await p.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await p.run(`document.querySelectorAll('details').forEach(d => d.open = true)`);
  await p.shot('result-open-sections-1366.png', true);
  for (const w of [360, 375, 700, 899, 900, 1024]) { await p.size(w, 812, w < 700); check(`${w} wide, sections open: no sideways scroll`, await fits()); }
  await p.run(`document.querySelectorAll('details').forEach(d => d.open = false)`);
  await p.size(375, 812, true);
  await p.shot('result-375-wide.png', true);
  await p.size(1366, 768);

  /* ================= files ================= */
  section('Spreadsheet, backup and restore');
  await p.load('2026-12-28');
  await p.add('Other', '12.5', { note: '=1+1' });
  await p.add('Other', '1,250.50', { note: 'pens, "blue"', date: '2026-12-27' });
  await p.click('#use-today');
  await p.add('Other', '7', { note: '<img src=x onerror=alert(1)>' });
  check('a note with HTML is shown as plain text', (await p.texts('#entries .what span'))[0], '<img src=x onerror=alert(1)>');
  const csv = await downloaded(() => p.click('#export-csv'));
  check('CSV name', csv.name, /^spendline-2026-12-28-\d{6}\.csv$/);
  const bytes = readFileSync(csv.path);
  check('CSV starts with a UTF-8 BOM', [...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const lines = bytes.toString('utf8').slice(1).split('\r\n');
  check('CSV uses CRLF only', /[^\r]\n/.test(bytes.toString('utf8')), false);
  check('CSV headings', lines[0], 'Date,Month starting,Category,Note,Amount');
  check('CSV has every entry', lines.length, all.length + 3 + 2);
  check('CSV rent row', lines[1], '2026-12-01,2026-12-01,Rent,December rent,10000.00');
  check('CSV formula note is made harmless', lines.includes(`2026-12-28,2026-12-01,Other,'=1+1,12.50`));
  check('CSV comma and quote note', lines.includes('2026-12-27,2026-12-01,Other,"pens, ""blue""",1250.50'));
  const csvTotal = lines.slice(1, -1).reduce((t, l) => t + Math.round(Number(l.split(',').at(-1)) * 100), 0);
  check('CSV total', csvTotal, total + 1250 + 125050 + 700);

  check('no backup yet', await p.text('#last-backup'), 'No backup yet');
  const backup = await downloaded(() => p.click('#export-backup'));
  check('backup name has date and time', backup.name, /^spendline-backup-2026-12-28-01\d{4}\.json$/);
  check('last backup date shown', await p.text('#last-backup'), 'Backup last started on 28 Dec. Check that the file is in your Downloads folder.');
  const saved = await p.data();
  check('backup holds everything', JSON.parse(backup.text), saved);

  await p.click('#amount');
  await p.add('Fun', 99);
  const n = saved.entries.length;
  await p.chooseFile(backup.path);
  await until('the question', () => p.shown('#ask'));
  check('restore asks with counts', await p.text('#ask-text'), `Replace your ${n + 1} entries with ${n} entries from this file? A backup of what you have now is downloaded first.`);
  await p.key('Escape');
  await sleep(100);
  check('Escape changes nothing', (await p.data()).entries.length, n + 1);
  await p.chooseFile(backup.path);
  await until('the question', () => p.shown('#ask'));
  const safety = await downloaded(() => p.click('#ask-yes'));
  check('nothing is replaced until the download is confirmed', (await p.data()).entries.length, n + 1);
  await p.secondYes(safety.name);
  check('the replaced data was downloaded first', JSON.parse(safety.text).entries.length, n + 1);
  check('restore brings back exactly the backup', await p.data(), saved);

  const untouched = await p.stored();
  const broken = {
    'not JSON': '{"version":1,', 'other JSON': '[1,2]', 'null': 'null',
    'wrong version': { ...saved, version: 2 },
    'unknown category': { ...saved, entries: [{ ...saved.entries[0], categoryId: 'nope' }] },
    'amount as text': { ...saved, entries: [{ ...saved.entries[0], amount: '100' }] },
    'part of a paisa': { ...saved, entries: [{ ...saved.entries[0], amount: 10.5 }] },
    'negative amount': { ...saved, entries: [{ ...saved.entries[0], amount: -100 }] },
    '30 February': { ...saved, entries: [{ ...saved.entries[0], date: '2026-02-30' }] },
    'same id twice': { ...saved, entries: [saved.entries[0], saved.entries[0]] },
    'missing bills': { ...saved, bills: undefined },
    'bad payday': { ...saved, settings: { payday: 0, salary: null } },
    'bad bill': { ...saved, bills: [{ id: 'b', amount: 100, categoryId: 'rent', note: '', day: 31, nextDue: '2027-01-05' }] },
  };
  for (const [name, content] of Object.entries(broken)) {
    const file = join(FILES, 'bad.json');
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    await p.run(`document.querySelector('#side .said').textContent = document.querySelector('#export-csv').closest('section').querySelector('.said').textContent = ''`);
    await p.chooseFile(file);
    await until('the refusal', () => p.run(`document.querySelector('#export-csv').closest('section').querySelector('.said').textContent.startsWith('Nothing was changed.')`));
    check(`bad file (${name}) is refused, data untouched`, [await p.stored() === untouched, await p.shown('#ask')], [true, false]);
  }

  await p.seed(null, '2026-12-28');
  await p.chooseFile(backup.path);
  await until('the question', () => p.shown('#ask'));
  await p.click('#ask-yes');
  await until('the restore', () => p.shown('#app'));
  check('restore works on a new PC', await p.data(), saved);

  section('Unreadable saved data');
  const junk = '{"version":1,"entries":[{"broken';
  await p.seed(junk, '2026-12-28');
  check('says so and hides the form', [await p.text('#blocked h2'), await p.shown('#app')], ['Your saved data cannot be read', false]);
  await p.clock('2026-12-29');
  check('raw text is not overwritten', await p.stored(), junk);
  check('raw text can be downloaded', (await downloaded(() => p.click('#raw-download'))).text, junk);
  await p.click('#start-empty');
  await p.click('#ask-no');
  check('Start empty can be cancelled', await p.stored(), junk);
  await p.chooseFile(backup.path);
  await until('the question', () => p.shown('#ask'));
  let copy = await downloaded(() => p.click('#ask-yes'));
  check('raw text is downloaded before a restore', [copy.text, await p.stored()], [junk, junk]);
  await p.secondYes(copy.name);
  check('restore repairs it', [await p.data(), await p.shown('#app')], [saved, true]);
  await p.seed(junk, '2026-12-28');
  await p.click('#start-empty');
  copy = await downloaded(() => p.click('#ask-yes'));
  check('Start empty downloads the raw text first', [copy.text, await p.stored()], [junk, junk]);
  await p.secondYes(copy.name);
  check('then goes to first run', [await p.stored(), await p.shown('#setup')], [null, true]);

  /* ================= entry form ================= */
  section('Entry form');
  await p.setUp('1');
  check('no salary: money-left part is hidden', await p.shown('#left'), false);
  check('empty month headline', await p.text('#headline'), 'Nothing entered this month yet. Type what you just spent.');
  for (const [bad, msg] of [['', 'Type an amount.'], ['0', 'The amount must be more than zero.'], ['0.00', 'The amount must be more than zero.'], ['-5', 'The amount must be more than zero.'], ['1.234', 'Use at most 2 digits after the dot.'],
    ['abc', 'Type a number, like 250 or 1,250.50.'], ['1e5', 'Type a number, like 250 or 1,250.50.'], ['1,2,3', 'Type a number, like 250 or 1,250.50.'], ['9999999999999', 'That amount is too large.']]) {
    await p.fill('#amount', bad || ' ');
    await p.key('Enter');
    check(`amount "${bad}" is refused`, [await p.text('#amount-error'), (await p.data()).entries.length], [msg, 0]);
  }
  await p.fill('#amount', '1,25,000.50');
  await p.key('Enter');
  check('category is required', [await p.text('#category-error'), (await p.data()).entries.length], ['Pick a category.', 0]);
  await p.click('.chip', 'Rent');
  await p.key('Enter');
  check('Enter right after tapping a chip saves', (await p.data()).entries.map(e => [e.amount, e.categoryId, e.date]), [[12500050, 'rent', '2026-12-28']]);
  check('Indian number grouping', await p.text('#headline'), 'Rent took ₹1,25,000.50. It is the only category with spending.');
  check('form is cleared and ready', await p.run(`[amount.value, note.value, document.querySelectorAll('#chips :checked').length, repeat.checked, document.activeElement.id]`), ['', '', 0, false, 'amount']);
  await p.pickDate('2026-12-29');
  await p.type('5'); await p.click('.chip', 'Fun'); await p.key('Enter');
  check('a future date is refused', [await p.text('#date-error'), (await p.data()).entries.length], ['The date cannot be in the future.', 1]);
  await p.pickDate('2026-11-28');
  check('a date that is not today stands out', await p.text('#not-today p'), 'Not today: Sat 28 Nov');
  await p.click('#amount'); await p.key('Enter');
  check('says when the entry is in another month', await p.text('#said'), 'Saved ₹5 for Fun on 28 Nov. It is in 1 Nov – 30 Nov 2026, not the month on screen.');
  check('the picked date stays for catching up', await p.value('#date'), '2026-11-28');
  await p.clock('2026-12-29', '00:01');
  check('a picked date does not move at midnight', await p.value('#date'), '2026-11-28');
  await p.click('#use-today');
  check('Today button', [await p.value('#date'), await p.shown('#not-today')], ['2026-12-29', false]);
  await p.clock('2026-12-30', '00:01');
  check('an untouched date moves on at midnight', await p.value('#date'), '2026-12-30');

  await p.click('#entries button', 'Edit');
  check('Edit loads the entry', [await p.value('#amount'), await p.value('#date'), await p.text('#save')], ['1,25,000.50', '2026-12-28', 'Save changes']);
  await p.click('#cancel');
  check('Cancel leaves edit mode', [await p.value('#amount'), await p.value('#date'), await p.text('#save')], ['', '2026-12-30', 'Save']);
  await p.click('#entries button', 'Edit');
  await p.fill('#amount', '9000');
  await p.key('Enter');
  check('Edit changes that entry only', (await p.data()).entries.map(e => [e.amount, e.date]), [[900000, '2026-12-28'], [500, '2026-11-28']]);
  check('date goes back to today after an edit', await p.value('#date'), '2026-12-30');
  await p.click('#entries button', 'Delete');
  check('Delete names the entry', await p.text('#ask-text'), 'Delete ₹9,000 for Rent on 28 Dec?');
  await p.key('Enter');
  await sleep(100);
  check('Enter on the question does not delete', (await p.data()).entries.length, 2);
  await p.click('#entries button', 'Delete');
  await p.click('#ask-yes');
  await sleep(100);
  check('Delete works', (await p.data()).entries.map(e => e.amount), [500]);
  await p.click('#prev');
  check('Previous month', [await p.text('#range'), await p.text('#entries-sum')], ['1 Nov – 30 Nov 2026', '1 entry, ₹5 in all']);
  await p.click('#next');
  check('cannot go past the current month', [await p.text('#range'), await p.run('next.disabled')], ['1 Dec – 31 Dec 2026', true]);

  await p.run(`Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); }`);
  await p.click('#amount');
  await p.add('Fun', 77);
  check('a failed save says so and keeps what you typed', [await p.shown('#problem'), await p.text('#said'), await p.value('#amount'), (await p.data()).entries.length], [true, 'Not saved.', '77', 1]);

  section('Categories');
  await p.load('2026-12-30');
  await p.click('#cats-box summary');
  const cat = i => `.cat:nth-child(${i})`;
  await p.fill(`${cat(3)} .cat-name input`, 'food DELIVERY ');
  await p.key('Enter');
  check('duplicate name refused', await p.text('#cats-error'), 'There is already a category called food DELIVERY.');
  await p.fill(`${cat(3)} .cat-name input`, ' ');
  await p.key('Enter');
  check('empty name refused', await p.text('#cats-error'), 'Every category needs a name.');
  await p.fill(`${cat(3)} .cat-name input`, 'Kirana');
  await p.fill(`${cat(9)} .cat-limit input`, '-1');
  await p.key('Enter');
  check('bad limit refused, nothing saved yet', [await p.text('#cats-error'), (await p.data()).categories[2].name], ['Limit for Fun: The amount must be more than zero. Leave it blank for no limit.', 'Groceries']);
  await p.fill(`${cat(9)} .cat-limit input`, '');
  await p.click(`${cat(9)} button`);
  check('a used category cannot be removed', await p.text('#cats-error'), 'Fun has entries or an automatic bill, so it cannot be removed.');
  await p.click(`${cat(8)} button`);
  await p.click('#cat-add');
  await p.type('School fees');
  await p.click(`${cat(10)} input[type=checkbox]`);
  await p.click('#cats .main');
  check('rename, remove, add, fixed', (await p.data()).categories.map(c => c.name + (c.fixed ? '*' : '')), ['Rent*', 'Food delivery', 'Kirana', 'Eating out', 'Transport', 'Bills*', 'Shopping', 'Fun', 'Other', 'School fees*']);
  check('the chips follow', (await p.texts('.chip')).at(-1), 'School fees');

  section('Headline rules');
  const headline = async list => { await p.seed(made(list.map(x => ['2026-12-10', ...x])), '2026-12-28'); return p.text('#headline'); };
  check('biggest is fixed: compare with the second', await headline([['rent', 100], ['groceries', 60], ['bills', 50]]), 'Rent took ₹100. That is ₹40 more than Groceries.');
  check('biggest not fixed: compare with the biggest fixed, not the second', await headline([['fun', 100], ['groceries', 90], ['bills', 50], ['rent', 20]]), 'Fun took ₹100. That is ₹50 more than Bills.');
  check('no fixed spending: compare with the second', await headline([['fun', 100], ['groceries', 90]]), 'Fun took ₹100. That is ₹10 more than Groceries.');
  check('two at the top', await headline([['food-delivery', 100], ['rent', 100], ['fun', 5]]), 'Rent and Food delivery took the same: ₹100 each.');
  check('two behind', await headline([['food-delivery', 100], ['rent', 40], ['bills', 40]]), 'Food delivery took ₹100. That is ₹60 more than Rent or Bills.');

  section('Money left rules');
  const left = async (list, o, day = '2026-12-10') => { await p.seed(made([['2026-10-01', 'fun', 1], ...list], { salary: 3000000, ...o }), day); return p.text('#left'); };
  check('lasts until payday', await left([['2026-12-01', 'rent', 10000], ['2026-12-05', 'fun', 1000]]), '₹19,000 left of ₹30,000. At this pace it lasts until payday.');
  const bill = (rupees, day, nextDue) => ({ id: 'b' + day, amount: rupees * 100, categoryId: 'bills', note: '', day, nextDue });
  // 10,000 spent in 10 days = 1,000 a day; 20,000 left less the 15,000 bill = 5 days.
  check('bills still to come are set aside', await left([['2026-12-05', 'fun', 10000]], { bills: [bill(15000, 25, '2026-12-25')] }), '₹20,000 left of ₹30,000. At this pace it runs out on 15 Dec. This allows for ₹15,000 of automatic bills still to come.');
  check('bills still to come are more than what is left', await left([['2026-12-05', 'fun', 10000]], { bills: [bill(21000, 25, '2026-12-25')] }), '₹20,000 left of ₹30,000. But ₹21,000 of automatic bills are still to come before payday, so you will be ₹1,000 short.');
  check('exactly used up', await left([['2026-12-05', 'fun', 30000]]), 'Your salary is all used up. You spent exactly ₹30,000.');
  await left([['2026-11-07', 'fun', 29000], ['2026-11-20', 'fun', 1500], ['2026-11-25', 'fun', 100]]);
  await p.click('#prev');
  check('past month that ran out', await p.text('#left'), 'Your salary ran out on 20 Nov. You went ₹600 over ₹30,000.');

  /* ================= pay months ================= */
  section('Pay months: payday 25 and 31, with February');
  await p.seed(made([['2027-02-24', 'fun', 1], ['2027-02-25', 'fun', 2], ['2027-03-24', 'fun', 4], ['2026-12-25', 'fun', 8], ['2027-01-24', 'fun', 16]], { payday: 25 }), '2027-03-24');
  const month = async () => [await p.text('#range'), await p.text('#entries-sum')];
  check('payday 25: last day of the month', await month(), ['25 Feb – 24 Mar 2027', '2 entries, ₹6 in all']);
  await p.click('#prev');
  check('payday 25: the month before', await month(), ['25 Jan – 24 Feb 2027', '1 entry, ₹1 in all']);
  await p.click('#prev');
  check('payday 25: across new year', await month(), ['25 Dec 2026 – 24 Jan 2027', '2 entries, ₹24 in all']);
  await p.clock('2027-03-25');
  await p.click('#next'); await p.click('#next'); await p.click('#next');
  check('payday 25: payday starts a new month', await month(), ['25 Mar – 24 Apr 2027', 'No entries in this month.']);
  await p.seed(made([['2027-01-31', 'fun', 1], ['2027-02-27', 'fun', 2], ['2027-02-28', 'fun', 4], ['2027-03-30', 'fun', 8], ['2027-03-31', 'fun', 16]], { payday: 31 }), '2027-03-31');
  check('payday 31: March', await month(), ['31 Mar – 29 Apr 2027', '1 entry, ₹16 in all']);
  await p.click('#prev');
  check('payday 31: starts on 28 February', await month(), ['28 Feb – 30 Mar 2027', '2 entries, ₹12 in all']);
  await p.click('#prev');
  check('payday 31: ends on 27 February', await month(), ['31 Jan – 27 Feb 2027', '2 entries, ₹3 in all']);
  await p.seed(made([], { payday: 31 }), '2028-02-29');
  check('payday 31: leap year', (await month())[0], '29 Feb – 30 Mar 2028');

  /* ================= bills ================= */
  section('Rent: automatic and by hand');
  await p.seed(null, '2027-01-31');
  await p.setUp('1', '40000');
  await p.add('Rent', 10000, { note: 'flat', repeat: true });
  check('says when it comes again', await p.text('#said'), 'Saved ₹10,000 for Rent. It will be added again on 28 Feb.');
  check('bill is listed', await p.texts('#bills p'), ['₹10,000 for Rent (flat). Next on 28 Feb.']);
  await p.load('2027-02-27');
  check('not added a day early', (await p.data()).entries.length, 1);
  await p.load('2027-04-30');
  const dates = async () => (await p.data()).entries.map(e => e.date);
  check('missed months are added, on the right days', await dates(), ['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
  check('tells you what was added', await p.text('#notice p'), 'Added automatically: Rent ₹10,000 on 28 Feb, Rent ₹10,000 on 31 Mar, Rent ₹10,000 on 30 Apr.');
  await p.type('250'); await p.pickDate('2027-04-29'); await p.click('.chip', 'Food delivery');
  await p.shot('form-in-use.png');
  check('next one is on the 31st again', await p.texts('#bills p'), ['₹10,000 for Rent (flat). Next on 31 May.']);
  await p.click('#entries button', 'Delete');
  await p.click('#ask-yes');
  await sleep(100);
  await p.clock('2027-04-30', '12:00');
  await p.load('2027-05-01');
  check('a deleted automatic entry does not come back', await dates(), ['2027-01-31', '2027-02-28', '2027-03-31']);
  await p.clock('2027-05-31', '00:02');
  check('added when the page is left open', (await dates()).at(-1), '2027-05-31');
  await p.click('#bills button');
  check('Stop asks first', await p.text('#ask-text'), 'Stop adding ₹10,000 for Rent (flat) every month? Entries already added stay.');
  await p.click('#ask-yes');
  await sleep(100);
  await p.load('2027-09-01');
  check('after Stop nothing is added, old entries stay, list is hidden', [await dates(), await p.shown('#bills-box')], [['2027-01-31', '2027-02-28', '2027-03-31', '2027-05-31'], false]);
  await p.add('Rent', '10,000');
  check('rent typed by hand counts the same, with no bill', [await p.text('#headline'), (await p.data()).bills], ['Rent took ₹10,000. It is the only category with spending.', []]);

  /* ================= two tabs ================= */
  section('Two tabs');
  await p.seed(made([], { bills: [{ id: 'r', amount: 1000000, categoryId: 'rent', note: '', day: 5, nextDue: '2027-10-05' }] }), '2027-10-04');
  const q = await Page.open('2027-10-04');
  await p.cdp('Page.bringToFront'); // a tab behind another takes no clicks
  await p.click('#amount');
  await p.add('Fun', 11);
  await until('the other tab to follow', async () => /^1 entry/.test(await q.text('#entries-sum')));
  check('the other tab shows the new entry', await q.text('#entries-sum'), '1 entry, ₹11 in all');
  await q.cdp('Page.bringToFront');
  await q.click('#amount');
  await q.add('Fun', 22);
  await p.cdp('Page.bringToFront');
  await p.click('#amount');
  await p.add('Fun', 33);
  check('neither tab wipes the other', (await p.data()).entries.map(e => e.amount), [1100, 2200, 3300]);
  await Promise.all([p.clock('2027-10-05'), q.clock('2027-10-05')]);
  await sleep(300);
  await Promise.all([p.clock('2027-10-05', '09:00'), q.clock('2027-10-05', '09:00')]);
  await sleep(300);
  check('two tabs add a bill once', (await p.data()).entries.filter(e => e.billId).map(e => [e.id, e.date]), [['r-2027-10-05', '2027-10-05']]);

  section('Tabs: only what you changed is saved');
  await p.seed(made([['2027-10-04', 'groceries', 10], ['2027-10-04', 'food-delivery', 20]]), '2027-10-05');
  await q.load('2027-10-05');
  const front = async x => { await x.cdp('Page.bringToFront'); return x; };
  await front(p); await p.click('#cats-box summary');
  await p.fill('.cat:nth-child(3) .cat-limit input', '500');
  await front(q); await q.click('#cats-box summary');
  await q.fill('.cat:nth-child(2) .cat-limit input', '900');
  await q.fill('.cat:nth-child(1) .cat-name input', 'House rent');
  await q.key('Enter');
  await front(p); await p.click('#cats .main');
  check('Save categories keeps the other tab\'s changes', (await p.data()).categories.slice(0, 3).map(c => [c.name, c.limit]), [['House rent', null], ['Food delivery', 90000], ['Groceries', 50000]]);
  await p.click('#entries button', 'Edit ₹20');
  await p.fill('#amount', '25');
  await front(q); await q.click('#entries button', 'Edit ₹20');
  await q.click('#note'); await q.type('biryani'); await q.key('Enter');
  await front(p); await p.click('#amount'); await p.key('Enter');
  check('saving an edit keeps the other tab\'s changes', (await p.data()).entries.map(e => [e.amount, e.note]), [[1000, ''], [2500, 'biryani']]);
  await p.click('#settings-box summary');
  await p.fill('#payday', '7');
  await front(q); await q.click('#settings-box summary');
  await q.fill('#salary', '40000'); await q.key('Enter');
  await front(p); await p.click('#payday'); await p.key('Enter');
  check('saving the payday keeps the other tab\'s salary', (await p.data()).settings, { payday: 7, salary: 4000000 });

  await p.click('.cat:nth-child(5) button', 'Remove Fun');
  await front(q); await q.click('#amount'); await q.add('Fun', 5);
  await front(p); await p.click('#cats .main');
  check('a removed category that got used comes back, with the reason', [await p.text('#cats-error'), await p.value('.cat:nth-child(5) .cat-name input')], ['Fun has entries or an automatic bill, so it cannot be removed. It is back in the list.', 'Fun']);
  await p.fill('.cat:nth-child(5) .cat-limit input', '70');
  await p.key('Enter');
  check('and the next save works', [await p.text('#cats-said'), (await p.data()).categories[4].limit], ['Categories saved.', 7000]);
  await q.close();
  await front(p);

  section('Typing in the date box with real keys');
  await p.seed(made([['2026-12-10', 'fun', 1]]), '2026-12-28');
  await p.keyDate('27');
  check('27 on 28 Dec', await p.value('#date'), '2026-12-27');
  await p.keyDate('05112026');
  check('a full date', await p.value('#date'), '2026-11-05');
  await p.click('#amount'); await p.add('Fun', 3);
  check('that date is what is saved', (await p.data()).entries.at(-1).date, '2026-11-05');
  await p.load('2027-01-02');
  await p.keyDate('21122026'); // the first 2 is today's date for a moment
  check('early in the month', await p.value('#date'), '2026-12-21');
  await p.load('2026-12-28');
  await p.click('#entries button', 'Edit');
  await p.keyDate('27');
  check('27 in the edit form', await p.value('#date'), '2026-12-27');
  await p.keyDate('28122026');
  await p.keyDate('09112026');
  await p.key('Enter');
  check('a full date in the edit form is saved', (await p.data()).entries[0].date, '2026-11-09');

  section('A safety download that never arrives');
  const mine = made([['2026-12-10', 'fun', 1], ['2026-12-11', 'fun', 2]]), other = join(FILES, 'other.json');
  writeFileSync(other, JSON.stringify(made([['2026-12-12', 'rent', 9]])));
  await p.seed(mine, '2026-12-28');
  await send('Browser.setDownloadBehavior', { behavior: 'deny' });
  await p.click('#export-backup');
  const beside = () => p.run("document.querySelector('#export-csv').closest('section').querySelector('.said').textContent");
  check('Export backup does not claim success', await beside(), /^Check your Downloads folder for spendline-backup-2026-12-28-01\d{4}\.json\.$/);
  const start = async () => { await p.chooseFile(other); await until('the question', () => p.shown('#ask')); await p.click('#ask-yes'); await until('the second question', () => p.run("document.querySelector('#ask').open && document.querySelector('#ask-text').textContent.startsWith('Check that ')")); };
  await start();
  check('data stays while it asks', await p.data(), mine);
  await p.shot('second-question.png');
  await p.click('#ask-no'); await sleep(100);
  check('Cancel keeps the data', [await p.data(), await beside()], [mine, 'Nothing was replaced.']);
  await start();
  const newer = { ...mine, entries: mine.entries.slice(0, 1) };
  await p.run(`localStorage.setItem('${KEY}', ${JSON.stringify(JSON.stringify(newer))})`);
  await p.click('#ask-yes'); await sleep(100);
  check('data that changed meanwhile is not replaced', [await p.data(), await beside()], [newer, 'Nothing was replaced. Your data changed after that copy was made. Try again.']);
  await start();
  await p.click('#ask-yes'); await sleep(100);
  check('the second yes replaces', (await p.data()).entries.map(e => e.amount), [900]);
  await p.seed(junk, '2026-12-28');
  await p.click('#start-empty'); await p.click('#ask-yes');
  await until('the second question', () => p.run("document.querySelector('#ask').open && document.querySelector('#ask-text').textContent.startsWith('Check that ')"));
  check('Start empty: data stays while it asks', await p.stored(), junk);
  await p.click('#ask-no'); await sleep(100);
  check('Start empty: Cancel keeps it', [await p.stored(), await p.shown('#blocked')], [junk, true]);
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DOWN });

  section('Forecast honesty');
  const say = async (d, day) => { await p.seed(d, day); return p.text('#left'); };
  const auto = made([['2026-10-01', 'fun', 1], ['2026-12-05', 'fun', 9000], ['2026-12-06', 'groceries', 1000]], { salary: 3000000 });
  auto.entries[1].billId = 'gone';
  check('an automatic bill in any category is left out of the pace', await say(auto, '2026-12-10'), '₹20,000 left of ₹30,000. At this pace it lasts until payday.');
  const mid = made([['2026-12-15', 'fun', 3000], ['2026-12-16', 'fun', 3000]], { salary: 3000000 });
  const missing = ' Anything you spent before 15 Dec is not counted here.';
  check('started mid-month: two days are too few', await say(mid, '2026-12-16'), '₹24,000 left of ₹30,000. It needs a few more days to work out how long that will last.' + missing);
  // 6,000 in 3 days is 2,000 a day, so 24,000 is 12 more days.
  check('started mid-month: pace counts from the first entry', await say(mid, '2026-12-17'), '₹24,000 left of ₹30,000. At this pace it runs out on 29 Dec.' + missing);
  await p.shot('late-start.png');
  check('no entries this month: no forecast', await say(made([['2026-11-15', 'fun', 5]], { salary: 3000000 }), '2026-12-17'), '₹30,000 left of ₹30,000. Enter this month’s spending to see how long that will last.');

  section('Entries dated in the future');
  const ahead = made([['2026-10-01', 'fun', 1], ['2026-12-10', 'fun', 100], ['2026-12-30', 'fun', 40000], ['2027-02-10', 'rent', 5]], { salary: 3000000 });
  check('they do not use up the salary', await say(ahead, '2026-12-28'), '₹29,900 left of ₹30,000. At this pace it lasts until payday.');
  await p.shot('future-entries.png');
  check('they are not in the headline', await p.text('#headline'), 'Fun took ₹100. It is the only category with spending.');
  check('they are listed and marked', [(await p.texts('#entries .what'))[0], await p.text('#entries-sum')], ['Fun Dated in the future', '1 entry, ₹100 in all. 1 more is dated in the future and not counted.']);
  await p.click('#next'); await p.click('#next');
  check('Next goes as far as the latest entry', [await p.text('#range'), await p.run('next.disabled'), (await p.texts('#entries .what'))[0], await p.text('#headline')], ['1 Feb – 28 Feb 2027', true, 'Rent Dated in the future', 'This month has not started yet.']);
  await p.click('#entries button', 'Delete');
  await p.click('#ask-yes'); await sleep(100);
  check('they can be deleted, and the view comes back', [(await p.data()).entries.length, await p.text('#range')], [3, '1 Dec – 31 Dec 2026']);

  section('Repeat on an old entry');
  await p.seed(made([['2026-10-05', 'rent', 100], ['2026-11-05', 'rent', 100], ['2026-12-05', 'rent', 100]]), '2026-12-28');
  await p.click('#prev'); await p.click('#prev');
  await p.click('#entries button', 'Edit');
  await p.click('#repeat-row'); await p.click('#amount'); await p.key('Enter');
  check('rent already typed by hand is not added again', [(await p.data()).entries.length, (await p.data()).bills.map(b => [b.day, b.nextDue])], [3, [[5, '2027-01-05']]]);
  check('and the next date is given', await p.text('#said'), /It will be added again on 5 Jan 2027\.$/);
  await p.add('Fun', 7, { date: '2026-10-28', repeat: true });
  check('same for a new entry with an old date, due today', [(await p.data()).entries.length, (await p.data()).bills[1].nextDue], [4, '2027-01-28']);

  section('Edit does not throw away a half-typed entry');
  await p.load('2026-12-28');
  await p.type('250');
  await p.click('#entries button', 'Edit');
  check('asks first', await p.run("document.querySelector('#ask').open"));
  if (await p.run("document.querySelector('#ask').open")) await p.click('#ask-no');
  await sleep(100);
  check('Cancel keeps what was typed', [await p.value('#amount'), await p.text('#save')], ['250', 'Save']);
  await p.click('#entries button', 'Edit');
  if (await p.run("document.querySelector('#ask').open")) await p.click('#ask-yes');
  await sleep(100);
  check('yes opens the entry', [await p.value('#amount'), await p.text('#save')], ['100', 'Save changes']);
  await p.click('#cancel');

  section('Common ways to write an amount');
  await p.seed(made([]), '2026-12-28');
  const forms = { '250.': 25000, '.5': 50, 'Rs 250': 25000, 'Rs. 250': 25000, 'rs.1,250.50': 125050, '250/-': 25000, '₹ 1,25,000/-': 12500000, '₹.75': 75 };
  for (const text of Object.keys(forms)) { await p.fill('#amount', text); await p.click('.chip', 'Fun'); await p.key('Enter'); }
  check('all are accepted', (await p.data()).entries.map(e => e.amount), Object.values(forms));
  for (const text of ['.', 'Rs', '/-', 'Rs 0', '.00', '-250/-', 'Rs -5', '.123', '1.2.3', '250-', 'Rs Rs 5', '5 6']) {
    await p.fill('#amount', text); await p.key('Enter');
    check(`"${text}" is refused`, [(await p.text('#amount-error')) !== '', (await p.data()).entries.length], [true, 8]);
  }

  section('Renamed app keeps existing entries');
  const oldPlace = join(RUN, 'old place'), oldApp = join(oldPlace, 'Spending Tracker.html');
  mkdirSync(oldPlace);
  writeFileSync(oldApp, readFileSync(APP));
  p.url = pathToFileURL(oldApp).href;
  await p.seed(null, '2026-12-28');
  await p.setUp('1');
  await p.add('Fun', 42);
  p.url = URL_;
  await p.load('2026-12-28');
  check('an entry saved under the old file name is there under the new one', [await p.run('location.href'), (await p.data()).entries.map(e => e.amount), await p.text('#entries-sum')], [URL_, [4200], '1 entry, ₹42 in all']);

  section('No network');
  check('the page asked for nothing outside itself', outside, []);
  check('no script errors', pageErrors, []);
  check('the page could not reach the web even if it tried', await p.run(`new Promise(r => { addEventListener('securitypolicyviolation', e => r(e.effectiveDirective), { once: true }); fetch('https://example.com/').catch(() => setTimeout(r, 500, 'not blocked by the page rules')); })`), 'connect-src');
} catch (e) {
  failures.push('stopped early');
  console.error('\nSTOPPED EARLY:', e);
} finally {
  if (socket?.readyState === WebSocket.OPEN) await quit(); else child?.kill();
}
console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? ': ' + failures.join('; ') : ''}`);
process.exit(failures.length ? 1 : 0);
