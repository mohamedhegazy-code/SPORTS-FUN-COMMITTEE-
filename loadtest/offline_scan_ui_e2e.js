"use strict";
// Offline gate scanning in a real browser: a fake camera shows real member QR codes, the network is switched off
// with Playwright, and the whole path runs - pack download, PASS/FAILED from the saved list, the queue, the manual
// list, reloading the app with no signal (service worker + saved sign-in), and the sync when the signal returns.
// Usage (fresh server, empty data dir): BASE_URL=http://localhost:3951 node loadtest/offline_scan_ui_e2e.js
const { chromium } = require("/opt/node-tools/node_modules/playwright");
const QRCode = require("qrcode");
const crypto = require("crypto");
const BASE = process.env.BASE_URL || "http://localhost:3951";
const ADMIN_USER = process.env.ADMIN_USER || "e2eadmin";
const ADMIN_PASS = process.env.ADMIN_PASS || "E2ETest!2026xyz";
const QR_SECRET = process.env.QR_SECRET || "ahlawy-qr-secret-change-me";
const SHOTS = process.env.SHOTS || "/tmp/shots";
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) pass++; else { fail++; console.log("FAIL:", l, x === undefined ? "" : JSON.stringify(x).slice(0, 400)); } };
const section = (s) => console.log("\n=== " + s + " ===");
function applySetCookies(jar, res) {
  const sc = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const raw of sc) { const [pair] = raw.split(";"); const i = pair.indexOf("="); if (i > 0) jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim(); }
}
async function api(path, { method = "GET", body, jar = {}, form } = {}) {
  const headers = {};
  const ck = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
  if (ck) headers.Cookie = ck;
  if (method !== "GET" && jar.csrfToken) headers["X-CSRF-Token"] = jar.csrfToken;
  let b;
  if (form) b = form; else if (body !== undefined) { headers["Content-Type"] = "application/json"; b = JSON.stringify(body); }
  const res = await fetch(BASE + path, { method, headers, body: b, redirect: "manual" });
  applySetCookies(jar, res);
  let json = null; try { json = await res.json(); } catch (e) { /* none */ }
  return { status: res.status, json };
}
const prime = async (jar) => { await api("/", { jar }); return jar; };
const payload = (reg, eventId, mem) => `AHLAWY:${reg}:${crypto.createHmac("sha256", QR_SECRET).update(`${reg}.${mem}.${eventId}`).digest("hex").slice(0, 16)}`;
const stamp = Date.now().toString(36);
const today = new Date().toISOString().slice(0, 10);

const FAKE_CAMERA = () => {
  window.__img = null; window.__vib = [];
  window.__showQr = (url) => { if (!url) { window.__img = null; return; } const i = new Image(); i.onload = () => { window.__img = i; }; i.src = url; };
  const cv = document.createElement("canvas"); cv.width = 1280; cv.height = 720;
  const c2 = cv.getContext("2d");
  setInterval(() => { c2.fillStyle = "#fff"; c2.fillRect(0, 0, 1280, 720); if (window.__img) c2.drawImage(window.__img, 440, 160, 400, 400); }, 33);
  const stream = cv.captureStream(30);
  navigator.mediaDevices.getUserMedia = async () => stream;
  navigator.vibrate = (p) => { window.__vib.push(p); return true; };
};

(async () => {
  const admin = await prime({});
  ok((await api("/api/auth/staff-login", { method: "POST", jar: admin, body: { username: ADMIN_USER, password: ADMIN_PASS } })).status === 200, "admin login");
  const f = new FormData(); f.set("nameEn", "Offline UI " + stamp); f.set("nameAr", "فعالية بدون اتصال"); f.set("sport", "Padel"); f.set("date", today); f.set("maxCapacity", "9");
  const evR = await api("/api/events", { method: "POST", jar: admin, form: f });
  const eventId = evR.json.id;
  ok(!!eventId, "event created", evR.json);
  const names = ["Omar Aly", "Basma Said", "Chris Naguib", "Dina Farouk", "Eman Fouad", "Fadi Rashed", "Gamal Hosny", "Hana Salem", "Iman Waleed", "Jana Kamel"];
  const people = [];
  for (let i = 0; i < names.length; i++) {
    const jar = await prime({});
    const mem = `OUI${i}${stamp}`;
    await api("/api/auth/signup", { method: "POST", jar, body: { membershipNumber: mem, name: names[i], password: "abc12345", phone: `0100${String(2000 + i).padStart(7, "0")}`, agreeTerms: true, recoveryPin: "Secret#1x", memberType: "main", birthDate: "1990-06-15" } });
    let reg = await api("/api/register", { method: "POST", jar, body: { eventId } });
    if (reg.status === 200 && reg.json.needsWaitlistConfirmation) reg = await api("/api/register", { method: "POST", jar, body: { eventId, joinWaitlist: true } });
    ok(reg.status === 201, "register " + names[i], reg.json);
    people.push({ name: names[i], mem, regId: reg.json.registration.id, waitlisted: !!reg.json.waitlisted });
  }
  ok(people[9].waitlisted && !people[8].waitlisted, "the tenth person is on the waiting list");
  const qrOf = (p) => QRCode.toDataURL(payload(p.regId, eventId, p.mem), { margin: 1, width: 300 });
  const qr = {}; for (const p of people) qr[p.name] = await qrOf(p);
  const junk = await QRCode.toDataURL("not-an-ahlawy-code", { margin: 1, width: 300 });
  const stranger = await QRCode.toDataURL(`AHLAWY:99999:0123456789abcdef`, { margin: 1, width: 300 }); // looks right, not in the list
  const roster = async () => (await api(`/api/staff/events/${eventId}/roster`, { jar: admin })).json;
  const rowOf = async (name) => (await roster()).find((r) => r.attendeeName === name);
  const gateUser = "gate" + stamp;
  ok((await api("/api/staff/accounts", { method: "POST", jar: admin, body: { username: gateUser, password: "Role!Pass2026xyz", role: "staff", name: "Gate " + stamp } })).status === 201, "gate staff created");
  // a new account must choose its own password first: do that here so the browser can sign straight in
  const gj = await prime({});
  await api("/api/auth/staff-login", { method: "POST", jar: gj, body: { username: gateUser, password: "Role!Pass2026xyz" } });
  ok((await api("/api/auth/change-password", { method: "POST", jar: gj, body: { oldPassword: "Role!Pass2026xyz", newPassword: "Gate!Final2026xyz" } })).status === 200, "gate staff chose a password");
  const GATE_PASS = "Gate!Final2026xyz";

  const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
  async function openScanner(opts = {}) {
    const ctx = await browser.newContext({ viewport: { width: 520, height: 1100 }, serviceWorkers: opts.sw === false ? "block" : "allow" });
    await ctx.addInitScript(FAKE_CAMERA);
    const page = await ctx.newPage(); const errs = [];
    page.on("pageerror", (e) => errs.push(String(e)));
    page.on("console", (m) => { if (m.type() === "error" && !/ERR_TUNNEL|Failed to load resource|ERR_INTERNET_DISCONNECTED|net::ERR|Failed to fetch/.test(m.text())) errs.push(m.text()); });
    await page.goto(BASE + "/"); await page.waitForTimeout(500);
    await page.click('[data-view="scan"]');
    const inputs = await page.locator("#scan-lock input").all();
    await inputs[0].fill(gateUser); await inputs[1].fill(GATE_PASS);
    await page.click("#scan-unlock");
    await page.waitForSelector("#scan-panel:not(.hidden)", { timeout: 8000 });
    await page.selectOption("#checkin-event-select", String(eventId));
    await page.click("#scan-start"); await page.waitForTimeout(400);
    return { ctx, page, errs };
  }
  async function present(page, dataUrl, timeout = 5000) {
    await page.evaluate(() => { const b = document.getElementById("scan-flash"); b.classList.add("hidden"); b.dataset.kind = ""; });
    const t0 = Date.now();
    await page.evaluate((u) => window.__showQr(u), dataUrl);
    try { await page.waitForFunction(() => { const b = document.getElementById("scan-flash"); return !b.classList.contains("hidden") && b.dataset.kind; }, null, { timeout }); } catch (e) { return { ms: -1 }; }
    const ms = Date.now() - t0;
    return page.evaluate((m) => ({ ms: m, kind: document.getElementById("scan-flash").dataset.kind, word: document.getElementById("scan-flash-word").textContent, name: document.getElementById("scan-flash-name").textContent, detail: document.getElementById("scan-flash-detail").textContent }), ms);
  }
  // Lets the same QR be shown again after an answer.
  const clear = async (page) => { await page.evaluate(() => window.__showQr(null)); await page.waitForTimeout(3000); };
  const bar = (page) => page.evaluate(() => ({ cls: document.getElementById("scan-net").className, text: document.getElementById("scan-net-text").textContent, queue: document.getElementById("scan-net-queue").textContent, report: document.getElementById("scan-net-report").innerText }));
  const qlen = (page) => page.evaluate(() => offQueue().length);

  section("Online first: the phone downloads the list");
  const A = await openScanner();
  const { ctx: ctxA, page: pA } = A;
  await pA.waitForFunction(() => typeof OFF_PACK !== "undefined" && OFF_PACK && OFF_PACK.regs.length === 10, null, { timeout: 8000 }).catch(() => {});
  ok(await pA.evaluate(() => !!OFF_PACK && OFF_PACK.regs.length === 10), "scan pack saved on the phone (10 people)");
  let b = await bar(pA);
  ok(/^scan-net on/.test(b.cls) && /Online/.test(b.text) && /10 people/.test(b.text), "status bar: online, list ready, 9 people", b);
  ok(await pA.evaluate(() => !!offGet(OFF_KEYS.session) && offGet(OFF_KEYS.session).staff.role === "staff"), "gate sign-in remembered for offline use");
  await pA.evaluate(() => navigator.serviceWorker.ready); await pA.waitForTimeout(800);
  ok(await pA.evaluate(async () => (await caches.keys()).some((k) => k.startsWith("myahlawy-shell-")) && !!(await (await caches.open((await caches.keys())[0])).match("/app.js"))), "service worker saved the app files");
  ok(await pA.evaluate(async () => { const c = await caches.open((await caches.keys())[0]); return !(await c.keys()).some((r) => /\/api\/(auth|staff|checkin|admin|me)/.test(r.url)); }), "no private API answer is saved by the service worker");
  let r = await present(pA, qr["Omar Aly"]);
  ok(r.kind === "pass" && r.name === "Omar Aly", "live scan still works: PASS", r);
  ok(!/offline/i.test(r.detail), "live PASS does not say 'offline'", r.detail);
  ok((await rowOf("Omar Aly")).checkedIn, "Omar is checked in on the server");
  await clear(pA);

  section("No signal: scans are judged from the saved list and queued");
  await ctxA.setOffline(true);
  await pA.waitForFunction(() => document.getElementById("scan-net").classList.contains("off"), null, { timeout: 6000 }).catch(() => {});
  b = await bar(pA);
  ok(/OFFLINE/.test(b.text) && /^scan-net off/.test(b.cls), "status bar turns red: OFFLINE", b);
  r = await present(pA, qr["Basma Said"]);
  ok(r.kind === "pass" && r.word === "PASS" && r.name === "Basma Said" && /saved offline/.test(r.detail) && /\+\d+/.test(r.detail), "offline scan -> PASS 'saved offline' with points", r);
  ok(r.ms > 0 && r.ms < 1500, "answer is immediate (no waiting for the network)", r.ms);
  await pA.screenshot({ path: `${SHOTS}/offline_scan_pass_en.png` });
  ok((await qlen(pA)) === 1, "one scan waiting in the queue");
  await clear(pA);
  r = await present(pA, qr["Basma Said"]);
  ok(r.kind === "fail" && /already scanned on this phone/.test(r.detail), "the same person again -> FAILED, already scanned on this phone", r);
  ok((await qlen(pA)) === 1, "not queued twice");
  await clear(pA);
  r = await present(pA, qr["Omar Aly"]);
  ok(r.kind === "fail" && /Already checked in/.test(r.detail) && r.name === "Omar Aly", "someone already in (from the pack) -> FAILED", r);
  await clear(pA);
  r = await present(pA, qr["Jana Kamel"]);
  ok(r.kind === "fail" && r.name === "Jana Kamel" && /waiting list/i.test(r.detail), "waiting-list person -> FAILED", r);
  await clear(pA);
  r = await present(pA, stranger);
  ok(r.kind === "fail" && /not in this phone/i.test(r.detail), "an Ahlawy-looking code that is not in the list -> FAILED (not in list)", r);
  await clear(pA);
  r = await present(pA, junk);
  ok(r.kind === "fail" && r.detail.length > 3 && r.detail !== "", "a QR that is not ours -> FAILED", r);
  await clear(pA);
  r = await present(pA, qr["Chris Naguib"]);
  ok(r.kind === "pass" && r.name === "Chris Naguib", "second offline PASS", r);
  await pA.screenshot({ path: `${SHOTS}/offline_status_en.png` });
  ok((await qlen(pA)) === 2, "two scans in the queue");
  b = await bar(pA);
  ok(/2 saved scans waiting/.test(b.queue), "status bar shows 2 waiting", b);
  ok(!(await rowOf("Basma Said")).checkedIn && !(await rowOf("Chris Naguib")).checkedIn, "server does not know about them yet");
  await clear(pA);

  section("No signal: manual list");
  await pA.selectOption("#checkin-event-select", String(eventId)); await pA.waitForTimeout(500);
  await pA.evaluate(() => loadCheckinRoster());
  await pA.waitForSelector("#checkin-roster-wrap [data-checkin-reg]", { timeout: 6000 }).catch(() => {});
  ok(/Offline - showing the list saved/.test(await pA.locator("#checkin-roster-msg").innerText()), "manual list says it is the saved list");
  const rowsText = await pA.locator("#checkin-roster-wrap").innerText();
  ok(/Dina Farouk/.test(rowsText) && /Checked in 3/.test(rowsText), "saved list shows the people (the scans saved on this phone already count as in)", rowsText.slice(0, 120));
  await pA.fill("#checkin-search", "Dina");
  await pA.waitForTimeout(300);
  await pA.locator('#checkin-roster-wrap [data-checkin-reg]').first().click();
  await pA.waitForTimeout(500);
  ok(/saved on this phone/.test(await pA.locator("#checkin-roster-msg").innerText()), "manual check-in offline: saved message");
  ok((await qlen(pA)) === 3, "three in the queue");
  ok(!(await rowOf("Dina Farouk")).checkedIn, "server does not know about Dina yet");
  await pA.screenshot({ path: `${SHOTS}/offline_manual_en.png` });
  await pA.fill("#checkin-search", "");
  await pA.evaluate(() => stopScanner());

  section("No signal: the app opens again");
  await pA.reload(); await pA.waitForTimeout(1500);
  await pA.click('[data-view="scan"]').catch(() => {});
  await pA.waitForTimeout(500);
  ok(await pA.evaluate(() => !document.getElementById("scan-panel").classList.contains("hidden")), "scanner opens without signing in again (saved sign-in)");
  ok(await pA.evaluate(() => CURRENT_SESSION && CURRENT_SESSION.type === "staff" && CURRENT_SESSION.offlineCached === true), "session came from the saved sign-in");
  ok((await qlen(pA)) === 3, "queue survived the reload", await qlen(pA));
  b = await bar(pA);
  ok(/OFFLINE/.test(b.text), "still OFFLINE after the reload", b);
  await pA.selectOption("#checkin-event-select", String(eventId)).catch(() => {});
  await pA.click("#scan-start"); await pA.waitForTimeout(400);
  r = await present(pA, qr["Eman Fouad"]);
  ok(r.kind === "pass" && r.name === "Eman Fouad", "scanning works after the reload, still offline", r);
  ok((await qlen(pA)) === 4, "four in the queue");
  await clear(pA);
  // an idle sign-out must not log a gate phone out while it is offline / holds scans
  await pA.evaluate(() => performIdleLogout());
  ok(await pA.evaluate(() => !!CURRENT_SESSION && CURRENT_SESSION.type === "staff"), "idle sign-out is held back while offline with saved scans");

  section("Signal returns: everything is sent");
  await ctxA.setOffline(false);
  await pA.waitForFunction(() => offQueue().length === 0, null, { timeout: 40000 }).catch(() => {});
  ok((await qlen(pA)) === 0, "queue is empty after the signal returned", await qlen(pA));
  for (const n of ["Basma Said", "Chris Naguib", "Dina Farouk", "Eman Fouad"]) ok((await rowOf(n)).checkedIn, "server now has " + n);
  const basma = await rowOf("Basma Said");
  ok(basma.checkInAt && Date.now() - new Date(basma.checkInAt) > 5000, "Basma's check-in time is her scan time, not the sync time", basma.checkInAt);
  await pA.waitForTimeout(800);
  b = await bar(pA);
  ok(/^scan-net on/.test(b.cls) && /Online/.test(b.text), "status bar back to online", b);
  ok(/4 accepted, 0 need a look/.test(b.report), "report: 4 accepted, none to look at", b.report);
  await pA.screenshot({ path: `${SHOTS}/offline_synced_en.png` });
  await pA.click("#scan-net-dismiss");
  ok(await pA.evaluate(() => document.getElementById("scan-net-report").classList.contains("hidden")), "report can be dismissed");
  ok(await pA.evaluate(() => OFF_PACK && OFF_PACK.regs.find((x) => x.n === "Basma Said").c === 1), "list on the phone refreshed (Basma is in)");

  section("Two phones: the first scan wins");
  const B = await openScanner();
  const { ctx: ctxB, page: pB } = B;
  await pB.waitForFunction(() => typeof OFF_PACK !== "undefined" && OFF_PACK && OFF_PACK.regs.length === 10, null, { timeout: 8000 }).catch(() => {});
  await ctxB.setOffline(true);
  await pB.waitForFunction(() => document.getElementById("scan-net").classList.contains("off"), null, { timeout: 6000 }).catch(() => {});
  // meanwhile phone A (still online) checks Fadi in
  r = await present(pA, qr["Fadi Rashed"]);
  ok(r.kind === "pass" && r.name === "Fadi Rashed", "phone A (online) checks Fadi in", r);
  r = await present(pB, qr["Fadi Rashed"]);
  ok(r.kind === "pass" && r.name === "Fadi Rashed" && /saved offline/.test(r.detail), "phone B (offline, older list) cannot know: PASS saved", r);
  await clear(pB);
  r = await present(pB, qr["Gamal Hosny"]);
  ok(r.kind === "pass" && r.name === "Gamal Hosny", "phone B also saves Gamal", r);
  await ctxB.setOffline(false);
  await pB.waitForFunction(() => offQueue().length === 0, null, { timeout: 40000 }).catch(() => {});
  await pB.waitForTimeout(800);
  b = await bar(pB);
  ok(/1 accepted, 1 need a look/.test(b.report) && /Fadi Rashed/.test(b.report) && /already checked in at/.test(b.report), "phone B's report names Fadi as already checked in", b.report);
  await pB.screenshot({ path: `${SHOTS}/offline_conflict_en.png` });
  const fadi = await rowOf("Fadi Rashed");
  const fadiLog = JSON.stringify((await api("/api/admin/activity-log?limit=200", { jar: admin })).json);
  ok(fadi.checkedIn && !/Fadi Rashed[^"]*scanned offline/.test(fadiLog), "Fadi was counted once, by phone A's live scan");
  ok((await rowOf("Gamal Hosny")).checkedIn, "Gamal accepted from phone B");

  section("Signal reported 'on' but the server cannot be reached");
  const C = await openScanner({ sw: false });
  const { ctx: ctxC, page: pC } = C;
  await pC.waitForFunction(() => typeof OFF_PACK !== "undefined" && OFF_PACK && OFF_PACK.regs.length === 10, null, { timeout: 8000 }).catch(() => {});
  let dead = true;
  await pC.route("**/api/**", (route) => (dead ? route.abort() : route.continue()));
  r = await present(pC, qr["Hana Salem"], 9000);
  ok(r.kind === "pass" && r.name === "Hana Salem" && /saved offline/.test(r.detail), "dead link, browser says online: PASS saved offline", r);
  ok(await pC.evaluate(() => OFF_LINK_DOWN === true), "phone noticed the link is down");
  dead = false;
  await pC.waitForFunction(() => offQueue().length === 0, null, { timeout: 40000 }).catch(() => {});
  ok((await qlen(pC)) === 0 && (await rowOf("Hana Salem")).checkedIn, "link back: saved scan sent by itself, Hana is in");

  section("Offline with no saved list");
  dead = true;
  await pC.waitForFunction(() => !OFF_PACK_BUSY && !OFF_SYNCING, null, { timeout: 15000 }).catch(() => {});
  await pC.evaluate(() => { offForgetSession(); OFF_LINK_DOWN = true; });
  await pC.evaluate(() => { CURRENT_SESSION = { type: "staff", staff: { username: "x", role: "staff", name: "x" } }; offRenderStatus(); });
  await clear(pC);
  r = await present(pC, qr["Iman Waleed"]);
  ok(r.kind === "retry" && /no offline list/i.test(r.detail), "no saved list and no signal -> TRY AGAIN with the reason", r);
  b = await bar(pC);
  ok(/OFFLINE/.test(b.text) && /no saved list/.test(b.text), "status bar explains there is no list", b);
  await ctxC.close();

  section("Arabic");
  await pB.evaluate(() => { setLang("ar"); }); await pB.waitForTimeout(500);
  await ctxB.setOffline(true);
  await pB.waitForFunction(() => document.getElementById("scan-net").classList.contains("off"), null, { timeout: 6000 }).catch(() => {});
  await pB.evaluate(() => offRenderStatus());
  await clear(pB);
  b = await bar(pB);
  ok(/دون اتصال/.test(b.text), "status bar in Arabic", b.text);
  r = await present(pB, qr["Dina Farouk"]);
  ok(r.kind === "fail" && r.word === "مرفوض", "FAILED word in Arabic, offline", r);
  await pB.screenshot({ path: `${SHOTS}/offline_status_ar.png` });
  await ctxB.setOffline(false);

  section("Signing out forgets the saved list but keeps unsent scans");
  await ctxB.setOffline(true);
  await pB.waitForTimeout(500);
  await pB.evaluate(() => { OFF_LINK_DOWN = true; });
  await clear(pB);
  r = await present(pB, qr["Iman Waleed"]);
  ok(r.kind === "pass" && r.name === "Iman Waleed", "one more scan saved on phone B", r);
  ok((await qlen(pB)) === 1, "one scan waiting");
  // sign out before the phone gets a chance to send it (sending is held back for this check)
  await pB.evaluate(() => { OFF_SYNCING = true; clearInterval(OFF_TICK); OFF_TICK = null; });
  await ctxB.setOffline(false);
  await pB.evaluate(() => { OFF_LINK_DOWN = false; });
  await pB.evaluate(() => api("/api/auth/logout", { method: "POST" }).then(() => { CURRENT_SESSION = null; updateUIForSession(); }));
  await pB.waitForTimeout(500);
  await pB.evaluate(() => { OFF_SYNCING = false; });
  ok(await pB.evaluate(() => offGet(OFF_KEYS.pack) === null && offGet(OFF_KEYS.session) === null), "saved list and saved sign-in removed at sign-out");
  ok((await qlen(pB)) === 1, "the unsent scan is still on the phone after sign-out");
  ok(!(await rowOf("Iman Waleed")).checkedIn, "and the server has not got it yet");
  // signing in again sends it
  await pB.click('[data-view="scan"]');
  const inB = await pB.locator("#scan-lock input").all();
  await inB[0].fill(gateUser); await inB[1].fill(GATE_PASS);
  await pB.click("#scan-unlock");
  await pB.waitForFunction(() => offQueue().length === 0, null, { timeout: 30000 }).catch(() => {});
  ok((await qlen(pB)) === 0 && (await rowOf("Iman Waleed")).checkedIn, "after signing in again the saved scan is sent");

  ok(A.errs.length === 0 && B.errs.length === 0 && C.errs.length === 0, "no page errors", [A.errs, B.errs, C.errs]);
  await browser.close();
  console.log(`\nOffline scan UI E2E: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
