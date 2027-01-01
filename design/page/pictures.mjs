// Takes the two button pictures for the GitHub page from page.html.
// Run: node design/page/pictures.mjs
import {spawn} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {pathToFileURL} from "node:url";

const root = path.resolve(import.meta.dirname, "../.."), work = path.join(root, "work/page"), CHROME = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const wait = ms => new Promise(r => setTimeout(r, ms)), profile = path.join(work, "profile"), portFile = path.join(profile, "DevToolsActivePort");
fs.rmSync(profile, {recursive: true, force: true}); fs.mkdirSync(profile, {recursive: true});
const child = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--disable-background-networking", "--hide-scrollbars", "about:blank"], {env: {...process.env, TEMP: work, TMP: work}, stdio: "ignore"});
for (let i = 0; !fs.existsSync(portFile); i++) { if (i > 100) throw Error("Chrome did not start"); await wait(100); } await wait(300);
const tab = (await (await fetch(`http://127.0.0.1:${fs.readFileSync(portFile, "utf8").split("\n")[0]}/json`)).json()).find(t => t.type === "page"), ws = new WebSocket(tab.webSocketDebuggerUrl), calls = new Map(); let n = 0;
await new Promise(r => { ws.onopen = r; }); ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id) { calls.get(m.id)(m); calls.delete(m.id); } };
const send = (method, params = {}) => new Promise((yes, no) => { calls.set(++n, m => m.error ? no(Error(method + ": " + m.error.message)) : yes(m.result)); ws.send(JSON.stringify({id: n, method, params})); });

await send("Page.enable");
await send("Emulation.setDeviceMetricsOverride", {width: 360, height: 80, deviceScaleFactor: 2, mobile: false});
await send("Emulation.setDefaultBackgroundColorOverride", {color: {r: 0, g: 0, b: 0, a: 0}});
for (const name of ["download", "web"]) {
  await send("Page.navigate", {url: "about:blank"}); await send("Page.navigate", {url: pathToFileURL(path.join(import.meta.dirname, "page.html")).href + "#" + name}); await wait(600);
  fs.writeFileSync(path.join(root, "docs", name + ".png"), Buffer.from((await send("Page.captureScreenshot", {format: "png"})).data, "base64")); console.log("docs/" + name + ".png");
}
const gone = new Promise(r => child.once("exit", r)); await send("Browser.close").catch(() => {}); await Promise.race([gone, wait(4000)]); if (child.exitCode === null) child.kill(); process.exit(0);
