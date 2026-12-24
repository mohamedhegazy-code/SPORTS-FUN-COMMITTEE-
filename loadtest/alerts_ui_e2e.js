"use strict";
// Admin > "Alert from members" in a real browser. Server must run with the alert test drivers (rs.sh / run_all.sh).
// Usage: BASE_URL=http://localhost:3951 node loadtest/alerts_ui_e2e.js
const { chromium } = require("/opt/node-tools/node_modules/playwright");
const fs = require("fs");
const BASE = process.env.BASE_URL || "http://localhost:3951";
const ADMIN_USER = process.env.ADMIN_USER || "e2eadmin";
const ADMIN_PASS = process.env.ADMIN_PASS || "E2ETest!2026xyz";
const SHOTS = process.env.SHOTS || "/tmp/shots";
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) pass++; else { fail++; console.log("FAIL:", l, x === undefined ? "" : JSON.stringify(x).slice(0, 400)); } };
const section = (s) => console.log("\n=== " + s + " ===");
async function pageApi(page, path, method, body) {
  return page.evaluate(async ({ path, method, body }) => {
    const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1];
    const r = await fetch(path, { method, credentials: "include", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf || "" }, body: body ? JSON.stringify(body) : undefined });
    let j = null; try { j = await r.json(); } catch (e) { /* none */ }
    return { status: r.status, json: j };
  }, { path, method, body });
}
(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const stamp = Date.now().toString(36).toUpperCase();
  const tail = String(Date.now()).slice(-6);
  const browser = await chromium.launch();
  const errors = [];
  const watch = (p) => { p.on("pageerror", (e) => errors.push(String(e))); p.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); }); };
  // a member asks for a new password
  const mctx = await browser.newContext();
  const mp = await mctx.newPage(); watch(mp);
  await mp.goto(BASE + "/", { waitUntil: "networkidle" });
  const club = "ALU" + stamp, phone = "01091" + tail;
  ok((await pageApi(mp, "/api/auth/signup", "POST", { membershipNumber: club, name: "Ui Alert Member", password: "abc12345", phone, agreeTerms: true, recoveryPin: "Secret#1x", memberType: "main", birthDate: "1991-03-03" })).status === 201, "member signs up");
  await pageApi(mp, "/api/auth/logout", "POST", {});
  ok((await pageApi(mp, "/api/auth/forgot-request", "POST", { phone, membershipNumber: club, memberType: "main" })).status === 200, "member asks the committee for a new password");

  const actx = await browser.newContext({ viewport: { width: 1200, height: 1000 }, deviceScaleFactor: 1 });
  const ap = await actx.newPage(); watch(ap);
  await ap.goto(BASE + "/", { waitUntil: "networkidle" });
  ok((await pageApi(ap, "/api/auth/staff-login", "POST", { username: ADMIN_USER, password: ADMIN_PASS })).status === 200, "admin login");
  await ap.reload({ waitUntil: "networkidle" });
  await ap.click('.tab-btn[data-view="admin"]');

  section("The tab and its badge");
  const tab = ap.locator('.admin-tab[data-admin-tab="alerts"]');
  ok(await tab.isVisible(), "'Alert from members' tab is there");
  ok(/Alert from members/.test(await tab.textContent()), "named as asked");
  await ap.waitForFunction(() => !document.getElementById("admin-tab-badge-alerts").classList.contains("hidden"), null, { timeout: 8000 });
  ok((await ap.locator("#admin-tab-badge-alerts").textContent()).trim() === "1", "badge shows 1 waiting request");
  await tab.click();
  await ap.waitForSelector("#rr-list .rr-row");
  ok(/Ui A\w*/.test(await ap.locator("#rr-list .rr-row").first().textContent()), "the password request is listed on this tab");
  await ap.click('.admin-tab[data-admin-tab="members"]');
  ok(!(await ap.locator("#reset-req-card").isVisible()), "and no longer clutters the Members tab");
  await tab.click();

  section("Channels and my settings");
  await ap.waitForSelector("#al-channels .al-chan");
  const ch = await ap.locator("#al-channels").textContent();
  ok(/Email/.test(ch) && /SMS/.test(ch) && (ch.match(/Ready/g) || []).length === 2, "both channels show as Ready", ch);
  await ap.fill("#al-email", "not-an-email");
  await ap.click("#al-save");
  await ap.waitForFunction(() => document.getElementById("al-msg").classList.contains("err"));
  ok(/email/i.test(await ap.locator("#al-msg").textContent()), "a bad email is explained", await ap.locator("#al-msg").textContent());
  await ap.fill("#al-email", "ui.committee@example.com");
  await ap.fill("#al-phone", "+20 10 9876 5432");
  await ap.check("#al-email-on");
  await ap.check("#al-sms-on");
  await ap.click("#al-save");
  await ap.waitForFunction(() => document.getElementById("al-msg").classList.contains("ok"));
  ok(/Saved/.test(await ap.locator("#al-msg").textContent()), "saved");
  await ap.reload({ waitUntil: "networkidle" });
  await ap.click('.tab-btn[data-view="admin"]');
  await ap.click('.admin-tab[data-admin-tab="alerts"]');
  await ap.waitForFunction(() => document.getElementById("al-email").value !== "");
  ok((await ap.inputValue("#al-email")) === "ui.committee@example.com" && (await ap.inputValue("#al-phone")) === "+201098765432" && (await ap.isChecked("#al-email-on")) && (await ap.isChecked("#al-sms-on")), "settings are remembered after reload");

  section("Test message and log");
  await ap.click("#al-test");
  await ap.waitForFunction(() => /Sent/.test(document.getElementById("al-msg").textContent), null, { timeout: 8000 });
  ok(/Email: Sent/.test(await ap.locator("#al-msg").textContent()) && /SMS: Sent/.test(await ap.locator("#al-msg").textContent()), "test reports email and SMS as sent", await ap.locator("#al-msg").textContent());
  await ap.waitForFunction(() => document.querySelectorAll("#al-log .al-log-row").length >= 2);
  const logTxt = await ap.locator("#al-log").textContent();
  ok(/Test/.test(logTxt) && /u\*\*\*@example\.com/.test(logTxt) && !/ui\.committee@/.test(logTxt), "log shows the test with a masked address", logTxt);
  await ap.locator("#al-mine-card").scrollIntoViewIfNeeded();
  await ap.screenshot({ path: SHOTS + "/al_tab.png", fullPage: true });

  section("Pausing a channel");
  await ap.uncheck('#al-channels input[data-chan="sms"]');
  await ap.waitForFunction(() => /Switched off/.test(document.getElementById("al-channels").textContent));
  ok(true, "administrator can pause SMS; the tab says so");
  ok(!(await pageApi(ap, "/api/admin/alerts", "GET")).json.channels.sms.enabled, "and the server agrees");
  await ap.check('#al-channels input[data-chan="sms"]');

  section("Arabic");
  await ap.click("#lang-ar");
  ok(/تنبيهات من الأعضاء/.test(await ap.locator('.admin-tab[data-admin-tab="alerts"]').textContent()), "tab name in Arabic");
  ok(/نبّهني/.test(await ap.locator("#al-mine-card h2").textContent()), "settings card in Arabic");
  await ap.screenshot({ path: SHOTS + "/al_tab_ar.png", fullPage: true });
  await ap.click("#lang-en");

  ok(errors.length === 0, "no browser errors", errors.slice(0, 4));
  await browser.close();
  console.log(`\nPASSED ${pass}  FAILED ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
