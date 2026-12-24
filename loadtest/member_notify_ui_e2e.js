"use strict";
// Notifications in a real browser: bell + inbox, email settings + banner, forgot-by-email, reset page from the link,
// admin announcement form, committee reminders bell, Arabic. Server needs the test mail driver (rs.sh / run_all.sh).
// Usage: BASE_URL=http://localhost:3951 node loadtest/member_notify_ui_e2e.js
const { chromium } = require("/opt/node-tools/node_modules/playwright");
const fs = require("fs");
const BASE = process.env.BASE_URL || "http://localhost:3951";
const ADMIN_USER = process.env.ADMIN_USER || "e2eadmin";
const ADMIN_PASS = process.env.ADMIN_PASS || "E2ETest!2026xyz";
const SHOTS = process.env.SHOTS || "/tmp/shots";
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) pass++; else { fail++; console.log("FAIL:", l, x === undefined ? "" : JSON.stringify(x).slice(0, 400)); } };
const section = (s) => console.log("\n=== " + s + " ===");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pageApi(page, path, method, body, form) {
  return page.evaluate(async ({ path, method, body }) => {
    const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1];
    const r = await fetch(path, { method, credentials: "include", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf || "" }, body: body ? JSON.stringify(body) : undefined });
    let j = null; try { j = await r.json(); } catch (e) { /* none */ }
    return { status: r.status, json: j };
  }, { path, method, body });
}
const cairoDay = (plus) => { const d = new Date(new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" }) + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + plus); return d.toISOString().slice(0, 10); };
(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const stamp = Date.now().toString(36).toUpperCase();
  const tail = String(Date.now()).slice(-6);
  const browser = await chromium.launch();
  const errors = [];
  const watch = (p) => { p.on("pageerror", (e) => errors.push(String(e))); p.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); }); p.on("dialog", (d) => d.accept()); };

  // ---- admin context: creates an event for tomorrow so the committee bell has something to show
  const actx = await browser.newContext({ viewport: { width: 1200, height: 1000 }, deviceScaleFactor: 1 });
  const ap = await actx.newPage(); watch(ap);
  await ap.goto(BASE + "/", { waitUntil: "networkidle" });
  ok((await pageApi(ap, "/api/auth/staff-login", "POST", { username: ADMIN_USER, password: ADMIN_PASS })).status === 200, "admin login");
  const evId = await ap.evaluate(async ({ stamp, day }) => {
    const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1];
    const f = new FormData();
    f.set("nameEn", "UINF Cup " + stamp); f.set("nameAr", "بطولة الإشعارات " + stamp); f.set("sport", "Padel"); f.set("date", day); f.set("startTime", "19:00"); f.set("locationEn", "Court 3");
    const r = await fetch("/api/events", { method: "POST", credentials: "include", headers: { "X-CSRF-Token": csrf }, body: f });
    return (await r.json()).id;
  }, { stamp, day: cairoDay(1) });
  ok(!!evId, "event for tomorrow created");

  // ---- member context
  const mctx = await browser.newContext({ viewport: { width: 1100, height: 900 }, deviceScaleFactor: 1 });
  const mp = await mctx.newPage(); watch(mp);
  await mp.goto(BASE + "/", { waitUntil: "networkidle" });
  const club = "UNF" + stamp, phone = "01092" + tail;
  ok((await pageApi(mp, "/api/auth/signup", "POST", { membershipNumber: club, name: "Ui Notify Member", password: "abc12345", phone, agreeTerms: true, recoveryPin: "Secret#1x", memberType: "main", birthDate: "1991-03-03" })).status === 201, "member signs up (no email)");
  const reg = await pageApi(mp, "/api/register", "POST", { eventId: evId });
  ok(reg.status === 201, "member registers for the event", reg.json);
  await mp.reload({ waitUntil: "networkidle" });

  section("Bell and inbox");
  ok(await mp.locator("#nf-bell").isVisible(), "bell visible when signed in");
  await mp.waitForFunction(() => !document.getElementById("nf-badge").classList.contains("hidden"), null, { timeout: 8000 });
  ok((await mp.locator("#nf-badge").textContent()).trim() === "1", "badge shows 1 unread");
  await mp.click("#nf-bell");
  await mp.waitForSelector("#nf-list .nf-item");
  const first = await mp.locator("#nf-list .nf-item").first().textContent();
  ok(/Registration confirmed: UINF Cup/.test(first) && /QR code/.test(first), "the confirmation is listed in English", first);
  ok(await mp.locator("#nf-list .nf-item.unread").count() === 1, "shown as unread");
  await mp.screenshot({ path: SHOTS + "/nf_bell_en.png", clip: { x: 0, y: 0, width: 1100, height: 520 } });
  await mp.locator("#nf-list .nf-item").first().click();
  ok(await mp.locator("#nf-panel").isHidden(), "clicking an item closes the panel");
  ok((await mp.locator("#view-mypoints.active").count()) === 1, "and opens Member Profile");
  await mp.waitForFunction(() => document.getElementById("nf-badge").classList.contains("hidden"));
  ok(true, "badge cleared once read");
  await mp.click("#nf-bell");
  ok(await mp.locator("#nf-list .nf-item.unread").count() === 0, "item now read");
  await mp.keyboard.press("Escape");
  ok(await mp.locator("#nf-panel").isHidden(), "Escape closes the panel");

  section("Add-your-email banner and settings");
  await mp.click('.tab-btn[data-view="events"]');
  ok(await mp.locator("#email-reminder").isVisible(), "banner asks for an email");
  await mp.click("#email-reminder-btn");
  ok((await mp.locator("#view-mypoints.active").count()) === 1, "'Add email' goes to Member Profile");
  await mp.waitForSelector("#nf-settings-card", { state: "visible" });
  ok(/No email address saved yet/.test(await mp.locator("#nf-email-status").textContent()), "status says no email yet");
  await mp.click("#nf-email-save");
  ok(/fill|required|مطلوب/i.test(await mp.locator("#nf-email-msg").textContent()) || (await mp.locator("#nf-email-msg").textContent()).length > 0, "empty form gives a message");
  await mp.fill("#nf-email-input", "not-an-email");
  await mp.fill("#nf-email-pw", "abc12345");
  await mp.click("#nf-email-save");
  await mp.waitForFunction(() => /valid email/i.test(document.getElementById("nf-email-msg").textContent));
  ok(true, "bad address refused");
  await mp.fill("#nf-email-input", `ui.${stamp.toLowerCase()}@example.com`);
  await mp.fill("#nf-email-pw", "wrong-password");
  await mp.click("#nf-email-save");
  await mp.waitForFunction(() => /incorrect/i.test(document.getElementById("nf-email-msg").textContent));
  ok(true, "wrong password refused");
  await mp.fill("#nf-email-pw", "abc12345");
  await mp.click("#nf-email-save");
  await mp.waitForFunction(() => /saved/i.test(document.getElementById("nf-email-msg").textContent));
  ok(/\*\*\*@example\.com/.test(await mp.locator("#nf-email-status").textContent()), "status now shows the masked address");
  ok(await mp.locator("#email-reminder").isHidden(), "banner is gone");
  await mp.locator("#nf-settings-card").scrollIntoViewIfNeeded();
  await mp.screenshot({ path: SHOTS + "/nf_settings_en.png", fullPage: false });
  await mp.uncheck("#nf-sw-ann");
  await mp.waitForFunction(() => /saved/i.test(document.getElementById("nf-sw-msg").textContent));
  await mp.reload({ waitUntil: "networkidle" });
  await mp.click('.tab-btn[data-view="mypoints"]');
  await mp.waitForSelector("#nf-sw-ann");
  await mp.waitForFunction(() => document.getElementById("nf-email-status").textContent.includes("***"));
  ok(!(await mp.isChecked("#nf-sw-ann")) && (await mp.isChecked("#nf-sw-events")), "switch choice survives a reload");

  section("Forgot password: reset link by email");
  const fctx = await browser.newContext({ viewport: { width: 1000, height: 900 }, deviceScaleFactor: 1 });
  const fp = await fctx.newPage(); watch(fp);
  await fp.goto(BASE + "/", { waitUntil: "networkidle" });
  await fp.click("#header-login-btn");
  await fp.click("#li-forgot-link");
  await fp.fill("#fp-phone", phone);
  await fp.check("#fp-type-main");
  await fp.click("#fp-find");
  await fp.waitForSelector("#fp-accounts .fp-account");
  ok(await fp.locator(".fp-email-btn").count() === 1, "'Email me a reset link' offered");
  ok(/\*\*\*@example\.com/.test(await fp.locator(".fp-email-btn").textContent()), "shows only the masked address");
  ok(await fp.locator("#fp-accounts .fp-account").count() === 1, "'ask the committee' still there as the fallback");
  await fp.screenshot({ path: SHOTS + "/nf_forgot_email_en.png", fullPage: false });
  await fp.click(".fp-email-btn");
  await fp.waitForFunction(() => /reset link/i.test(document.getElementById("fp-phone-msg").textContent) && /30/.test(document.getElementById("fp-phone-msg").textContent));
  ok(true, "told the link was sent");
  await sleep(300);
  const out = (await pageApi(ap, "/api/admin/alerts/test-outbox", "GET")).json.outbox;
  const mail = out.filter((m) => m.to === `ui.${stamp.toLowerCase()}@example.com` && /reset your password/.test(m.subject)).pop();
  ok(!!mail, "reset email in the outbox");
  const link = /https?:\/\/[^\s"<]+\?reset=[A-Za-z0-9_-]+/.exec(mail.text)[0];

  section("The reset page (opened from the link)");
  const rctx = await browser.newContext({ viewport: { width: 1000, height: 900 }, deviceScaleFactor: 1 });
  const rp = await rctx.newPage(); watch(rp);
  const path = link.replace(/^https?:\/\/[^/]+/, "");
  await rp.goto(BASE + path, { waitUntil: "networkidle" });
  await rp.waitForSelector("#reset-token-modal:not(.hidden)");
  ok(/Ui N\*{3} M\*{3}/.test(await rp.locator("#rs-who").textContent()) && (await rp.locator("#rs-who").textContent()).includes(club), "shows which account (masked name)", await rp.locator("#rs-who").textContent());
  ok(!rp.url().includes("reset="), "the token is removed from the address bar");
  await rp.fill("#rs-new", "BrandNew#88");
  await rp.fill("#rs-new2", "Different#99");
  await rp.click("#rs-submit");
  await rp.waitForFunction(() => /different/i.test(document.getElementById("rs-msg").textContent));
  ok(true, "mismatch caught before sending");
  await rp.fill("#rs-new2", "BrandNew#88");
  await rp.screenshot({ path: SHOTS + "/nf_reset_en.png", fullPage: false });
  await rp.click("#rs-submit");
  await rp.waitForFunction(() => /changed/i.test(document.getElementById("rs-msg").textContent));
  ok(!(await rp.locator("#rs-login").isHidden()), "success + a Log In button");
  await rp.click("#rs-login");
  ok(await rp.locator("#rs-login").isHidden(), "reset window closes");
  // the old browser session of the member was signed out; the new password works
  const lg = await pageApi(rp, "/api/auth/login", "POST", { membershipNumber: club, password: "BrandNew#88" });
  ok(lg.status === 200, "signs in with the new password", lg.json);
  const used = await rctx.newPage(); watch(used);
  await used.goto(BASE + path, { waitUntil: "networkidle" });
  await used.waitForSelector("#reset-token-modal:not(.hidden)");
  await used.waitForFunction(() => /expired or was already used/i.test(document.getElementById("rs-msg").textContent));
  ok(await used.locator("#rs-form").isHidden(), "the same link a second time shows 'expired' and no form");

  section("Admin: announcement form");
  await ap.reload({ waitUntil: "networkidle" });
  await ap.click('.tab-btn[data-view="admin"]');
  await ap.click('.admin-tab[data-admin-tab="messages"]');
  await ap.waitForSelector("#an-card", { state: "visible" });
  ok(await ap.locator("#an-send").isVisible(), "announcement card on the Messages tab");
  await ap.click("#an-send");
  await ap.waitForFunction(() => document.getElementById("an-msg").textContent.length > 0);
  ok(/title|عنوان/i.test(await ap.locator("#an-msg").textContent()), "empty announcement refused");
  await ap.fill("#an-title-ar", "مواعيد الصيانة");
  await ap.fill("#an-body-ar", "ستغلق الملاعب غدًا للصيانة.");
  await ap.fill("#an-title-en", "Maintenance times");
  await ap.fill("#an-body-en", "The courts close tomorrow for maintenance.");
  await ap.selectOption("#an-audience", "event");
  await ap.selectOption("#an-event", String(evId));
  await ap.click("#an-check");
  await ap.waitForFunction(() => /will see it/.test(document.getElementById("an-preview").textContent));
  ok(/1 members will see it/.test(await ap.locator("#an-preview").textContent()), "preview: 1 member in this event", await ap.locator("#an-preview").textContent());
  await ap.screenshot({ path: SHOTS + "/nf_announce_en.png", fullPage: false });
  await ap.click("#an-send");
  await ap.waitForFunction(() => /sent/i.test(document.getElementById("an-msg").textContent));
  await ap.waitForSelector("#an-history .an-row");
  ok(/Maintenance times/.test(await ap.locator("#an-history").textContent()), "listed under recent announcements");

  section("Member sees the announcement (portal inbox; email switched off)");
  ok((await pageApi(mp, "/api/me/notifications", "GET")).status === 401, "the member's old browser session was signed out by the reset");
  ok((await pageApi(mp, "/api/auth/login", "POST", { membershipNumber: club, password: "BrandNew#88" })).status === 200, "member signs in again with the new password");
  await mp.reload({ waitUntil: "networkidle" });
  await mp.waitForFunction(() => !document.getElementById("nf-badge").classList.contains("hidden"), null, { timeout: 8000 });
  await mp.click("#nf-bell");
  await mp.waitForSelector("#nf-list .nf-item.unread");
  ok(/Maintenance times/.test(await mp.locator("#nf-list").textContent()), "announcement in the inbox");

  section("Committee bell (reminders)");
  await ap.click("#nf-bell");
  await ap.waitForSelector("#nf-list .nf-item");
  const bellText = await ap.locator("#nf-list").textContent();
  ok(/UINF Cup/.test(bellText) && /Tomorrow/.test(bellText), "tomorrow's event is listed", bellText.slice(0, 200));
  ok(!(await ap.locator("#nf-markall").isVisible()), "no 'mark all read' on the committee bell");
  await ap.screenshot({ path: SHOTS + "/nf_staff_bell_en.png", clip: { x: 0, y: 0, width: 1200, height: 460 } });
  await ap.locator("#nf-list .nf-item").first().click();
  ok(await ap.locator('.admin-tab[data-admin-tab="events"].active').count() === 1 || (await ap.locator('[data-admin-panel="events"]:not(.hidden)').count()) === 1, "click jumps to Admin > Events");

  section("Arabic");
  await mp.keyboard.press("Escape");
  await mp.click("#lang-ar");
  await mp.click("#nf-bell");
  await mp.waitForSelector("#nf-list .nf-item");
  const ar = await mp.locator("#nf-list").textContent();
  ok(/مواعيد الصيانة/.test(ar) && /تأكيد التسجيل/.test(ar), "inbox in Arabic", ar.slice(0, 200));
  ok((await mp.locator("#nf-head-title").textContent()).trim() === "الإشعارات", "panel title in Arabic");
  await mp.screenshot({ path: SHOTS + "/nf_bell_ar.png", clip: { x: 0, y: 0, width: 1100, height: 520 } });
  await mp.keyboard.press("Escape");
  await mp.click('.tab-btn[data-view="mypoints"]');
  await mp.locator("#nf-settings-card").scrollIntoViewIfNeeded();
  ok(/البريد الإلكتروني والإشعارات/.test(await mp.locator("#nf-settings-card h3").textContent()), "settings card in Arabic");
  await mp.screenshot({ path: SHOTS + "/nf_settings_ar.png", fullPage: false });
  const fp2 = await fctx.newPage(); watch(fp2);
  await fp2.goto(BASE + "/", { waitUntil: "networkidle" });
  await fp2.click("#lang-ar");
  await fp2.click("#header-login-btn");
  await fp2.click("#li-forgot-link");
  await fp2.fill("#fp-phone", phone);
  await fp2.check("#fp-type-main");
  await fp2.click("#fp-find");
  await fp2.waitForSelector("#fp-accounts .fp-account");
  ok(/أرسل لي رابط إعادة التعيين/.test(await fp2.locator(".fp-email-btn").textContent()), "email button in Arabic");
  await fp2.screenshot({ path: SHOTS + "/nf_forgot_email_ar.png", fullPage: false });

  section("Signed-out visitors see no bell");
  const vctx = await browser.newContext();
  const vp = await vctx.newPage(); watch(vp);
  await vp.goto(BASE + "/", { waitUntil: "networkidle" });
  ok(await vp.locator("#nf-wrap").isHidden(), "no bell before signing in");
  ok(await vp.locator("#email-reminder").isHidden(), "no banner before signing in");

  ok(errors.length === 0, "no console errors or page errors", errors);
  await browser.close();
  console.log(`\nPASSED ${pass}  FAILED ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("CRASH", e); process.exit(2); });
