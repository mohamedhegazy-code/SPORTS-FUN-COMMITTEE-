"use strict";
// "Forgot password" by mobile number, the committee queue and the already-registered notice - in a real browser.
// Usage (fresh server): BASE_URL=http://localhost:3951 node loadtest/forgot_ui_e2e.js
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
  const PH = "01011" + String(Date.now()).slice(-6);
  const H = "FUI" + stamp;
  const browser = await chromium.launch();
  const errors = [];
  const watch = (p) => { p.on("pageerror", (e) => errors.push(String(e))); p.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); }); };

  // seed the household through the API
  const sctx = await browser.newContext();
  const sp = await sctx.newPage(); watch(sp);
  await sp.goto(BASE + "/", { waitUntil: "networkidle" });
  const su = (club, name, type) => pageApi(sp, "/api/auth/signup", "POST", Object.assign({ membershipNumber: club, name, password: "abc12345", phone: PH, agreeTerms: true, recoveryPin: "Secret#1x", memberType: type, birthDate: "1985-03-10" }, type === "follower" ? { relationshipToMain: "Spouse" } : {}));
  ok((await su(H, "Ahmed Hassan Ali", "main")).status === 201, "seed main");
  await sp.evaluate(() => fetch("/api/auth/logout", { method: "POST", credentials: "include", headers: { "X-CSRF-Token": (document.cookie.match(/csrfToken=([^;]+)/) || [])[1] || "" } }));
  ok((await su(H, "Sara Mostafa Ahmed", "follower")).status === 201, "seed follower");
  await sctx.close();

  // ---- visitor ----
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  const page = await ctx.newPage(); watch(page);
  await page.goto(BASE + "/", { waitUntil: "networkidle" });
  await page.click('.tab-btn[data-view="register"]');
  section("Forgot password window");
  await page.click("#li-forgot-link");
  ok(await page.locator("#forgot-password-modal").isVisible(), "window opens");
  ok(await page.locator("#fp-phone-pane").isVisible() && !(await page.locator("#fp-pin-pane").isVisible()), "starts on the mobile-number screen");
  await page.click("#fp-find");
  ok((await page.locator("#fp-phone-msg").textContent()).length > 0 && !(await page.locator("#fp-accounts .fp-account").count()), "empty number is refused with a message");
  await page.fill("#fp-phone", "01099999999");
  await page.click("#fp-find");
  await page.waitForFunction(() => /main member or a sub member/i.test(document.getElementById("fp-phone-msg").textContent));
  ok(true, "number without a membership type is refused with a clear message");
  ok(await page.locator("#fp-type-main").isVisible() && await page.locator("#fp-type-follower").isVisible(), "both membership types are offered");
  ok(!(await page.locator("#fp-type-main").isChecked()) && !(await page.locator("#fp-type-follower").isChecked()), "neither is pre-selected");
  await page.check("#fp-type-main");
  await page.click("#fp-find");
  await page.waitForFunction(() => /No active account/i.test(document.getElementById("fp-phone-msg").textContent));
  ok(true, "unknown number says no account and tells them not to create another");
  await page.fill("#fp-phone", "+20 " + PH.slice(1, 4) + " " + PH.slice(4));
  await page.check("#fp-type-follower");
  await page.click("#fp-find");
  await page.waitForSelector("#fp-accounts .fp-account");
  let rows = await page.locator("#fp-accounts .fp-account").allTextContents();
  ok(rows.length === 1, "only the sub member is listed when 'sub member' is chosen", rows);
  ok(/Sara M\*\*\* A\*\*\*/.test(rows[0]) && /Sub member \(follower\) - Spouse/.test(rows[0]) && rows[0].includes(H + "-2"), "sub row shows masked name, relationship and own login ID", rows[0]);
  await page.screenshot({ path: SHOTS + "/forgot_pick.png" });
  await page.check("#fp-type-main");
  await page.click("#fp-find");
  await page.waitForFunction(() => /Ahmed H/.test(document.getElementById("fp-accounts").textContent));
  rows = await page.locator("#fp-accounts .fp-account").allTextContents();
  ok(rows.length === 1 && /Ahmed H\*\*\* A\*\*\*/.test(rows[0]) && /Main member/.test(rows[0]) && rows[0].includes(H), "choosing 'main member' lists only the main account", rows);
  await page.check("#fp-type-follower");
  await page.click("#fp-find");
  await page.waitForFunction(() => /Sara M/.test(document.getElementById("fp-accounts").textContent));
  await page.locator("#fp-accounts .fp-account").nth(0).click();
  await page.waitForFunction(() => /Request sent/i.test(document.getElementById("fp-phone-msg").textContent));
  const sent = await page.locator("#fp-phone-msg").textContent();
  ok(sent.includes(H + "-2"), "confirmation names the login ID", sent);
  ok(await page.locator("#fp-accounts .fp-account").evaluateAll((els) => els.every((e) => e.disabled)), "buttons are locked after asking");
  await page.screenshot({ path: SHOTS + "/forgot_sent.png" });
  // asking again shows it is already with the committee
  await page.click("#forgot-password-modal-close");
  await page.click("#li-forgot-link");
  await page.fill("#fp-phone", PH);
  await page.check("#fp-type-follower");
  await page.click("#fp-find");
  await page.waitForSelector("#fp-accounts .fp-account");
  ok(await page.locator("#fp-accounts .fp-account").nth(0).isDisabled(), "the account that already asked is disabled");
  ok(/Request sent/.test(await page.locator("#fp-accounts .fp-account").nth(0).textContent()), "and is tagged 'Request sent'");
  await page.check("#fp-type-main");
  await page.click("#fp-find");
  await page.waitForFunction(() => /Ahmed H/.test(document.getElementById("fp-accounts").textContent));
  ok(!(await page.locator("#fp-accounts .fp-account").nth(0).isDisabled()), "the main member's button is still available");
  section("Wrong membership type");
  await page.fill("#fp-phone", "01099999999");
  await page.check("#fp-type-main");
  await page.click("#fp-find");
  await page.waitForFunction(() => /No active account/i.test(document.getElementById("fp-phone-msg").textContent));
  ok(true, "unknown number still says no account");
  section("Recovery PIN option still there");
  await page.click("#fp-use-pin");
  ok(await page.locator("#fp-pin-pane").isVisible() && !(await page.locator("#fp-phone-pane").isVisible()), "PIN screen shows");
  ok(await page.locator("#fp-pin").isVisible() && await page.locator("#fp-new-password").isVisible(), "PIN fields available");
  await page.click("#fp-use-phone");
  ok(await page.locator("#fp-phone-pane").isVisible(), "can come back to the mobile-number screen");
  await page.click("#forgot-password-modal-close");
  section("Staff forgot link goes straight to the PIN screen");
  await page.click('.tab-btn[data-view="admin"]');
  await page.click("#admin-forgot-link");
  ok(await page.locator("#fp-pin-pane").isVisible() && !(await page.locator("#fp-phone-pane").isVisible()), "staff see only the PIN screen");
  ok(!(await page.locator("#fp-use-phone").isVisible()), "no mobile-number switch for staff");
  await page.click("#forgot-password-modal-close");

  section("Arabic");
  await page.click("#lang-ar");
  await page.click('.tab-btn[data-view="register"]');
  await page.click("#li-forgot-link");
  ok(/رقم الهاتف المحمول/.test(await page.locator("#fp-phone-pane").textContent()), "mobile-number screen is in Arabic");
  await page.fill("#fp-phone", PH);
  ok(/نوع عضويتك/.test(await page.locator("#fp-phone-pane").textContent()) && /عضو تابع/.test(await page.locator(".fp-type").textContent()), "membership type choice is in Arabic");
  await page.check("#fp-type-follower");
  await page.click("#fp-find");
  await page.waitForSelector("#fp-accounts .fp-account");
  ok(/عضو تابع/.test(await page.locator("#fp-accounts").textContent()), "account type in Arabic");
  await page.screenshot({ path: SHOTS + "/forgot_ar.png" });
  await page.click("#forgot-password-modal-close");
  await page.click("#lang-en");

  section("Already registered at sign-up");
  await page.click('.tab-btn[data-view="register"]');
  await page.fill("#su-membership", H);
  await page.click("#su-type-main");
  await page.fill("#su-name", "ahmed ali hassan");
  await page.fill("#su-password", "abc12345");
  await page.fill("#su-claimcode", "Secret#1x");
  await page.fill("#su-phone", "01234567890");
  await page.fill("#su-birthdate", "1985-03-10");
  await page.check("#su-agree-terms");
  await page.click("#su-submit");
  await page.waitForSelector("#su-dup-panel:not(.hidden)");
  ok(!(await page.locator("#su-form-fields").isVisible()), "the form is hidden behind the notice");
  const dup = await page.locator("#su-dup-panel").textContent();
  ok(/already have an account/i.test(dup) && dup.includes(H) && /Ahmed H\*\*\* A\*\*\*/.test(dup), "notice names the existing login (masked name)", dup);
  await page.screenshot({ path: SHOTS + "/signup_dup.png" });
  await page.click("#su-dup-forgot");
  ok(await page.locator("#forgot-password-modal").isVisible() && await page.locator("#fp-phone-pane").isVisible(), "'Forgot your password?' opens the recovery window");
  await page.click("#forgot-password-modal-close");
  await page.click("#su-dup-login");
  ok(await page.locator("#li-membership").inputValue() === H && !(await page.locator("#su-dup-panel").isVisible()), "'Log in' fills the existing login ID and closes the notice");
  await page.click("#su-submit");
  await page.waitForSelector("#su-dup-panel:not(.hidden)");
  await page.click("#su-dup-back");
  ok(await page.locator("#su-form-fields").isVisible() && !(await page.locator("#su-dup-panel").isVisible()), "'Go back' returns to the form");

  // same phone as the existing main member, different name -> asks first, then lets a different person through
  await page.fill("#su-name", "Mona Different Person");
  await page.fill("#su-phone", PH);
  await page.click("#su-type-main");
  await page.click("#su-submit");
  await page.waitForSelector("#su-dup-panel:not(.hidden)");
  ok(/Is this you\?/.test(await page.locator("#su-dup-title").textContent()) && await page.locator("#su-dup-continue").isVisible(), "same number as the main member -> 'Is this you?' with a continue button");
  await page.screenshot({ path: SHOTS + "/signup_maybe.png" });
  await page.click("#su-dup-continue");
  await page.waitForSelector("#su-newid-panel:not(.hidden)");
  ok(new RegExp(H + "-\\d+").test(await page.locator("#su-newid-msg").textContent()), "'I am a different person' creates the account with its own login ID", await page.locator("#su-newid-msg").textContent());
  await page.click("#su-newid-continue");
  await pageApi(page, "/api/auth/logout", "POST", {});
  await page.reload({ waitUntil: "networkidle" });
  await page.click('.tab-btn[data-view="register"]');

  // ---- committee ----
  section("Committee queue");
  const actx = await browser.newContext({ viewport: { width: 1300, height: 1000 } });
  const ap = await actx.newPage(); watch(ap);
  await ap.goto(BASE + "/", { waitUntil: "networkidle" });
  ok((await pageApi(ap, "/api/auth/staff-login", "POST", { username: ADMIN_USER, password: ADMIN_PASS })).status === 200, "admin login");
  await ap.reload({ waitUntil: "networkidle" });
  await ap.click('.tab-btn[data-view="admin"]');
  await ap.click('.admin-tab[data-admin-tab="alerts"]');
  await ap.waitForSelector("#rr-list .rr-row");
  ok((await ap.locator("#rr-count").textContent()).trim() === "1", "badge shows one waiting request");
  const row = await ap.locator("#rr-list .rr-row").first().textContent();
  ok(row.includes("Sara Mostafa Ahmed") && /Sub member \(follower\) - Spouse/.test(row) && row.includes(H + "-2") && row.includes(PH), "row shows full name, type, login ID and phone", row);
  await ap.locator("#reset-req-card").screenshot({ path: SHOTS + "/reset_queue.png" });
  // dismiss path first (a second request is needed afterwards for the send path)
  ap.once("dialog", (d) => d.accept());
  await ap.click("#rr-list .rr-dismiss");
  await ap.waitForFunction(() => /No open requests/.test(document.getElementById("rr-list").textContent));
  ok(await ap.locator("#rr-count").evaluate((e) => e.classList.contains("hidden")), "badge hides when nothing is waiting");
  ok(/Dismissed/.test(await ap.locator("#rr-list .rr-recent").textContent()), "dismissed one is listed under recently handled");
  // new request from the visitor, then the committee sends the password
  await page.click("#li-forgot-link");
  await page.fill("#fp-phone", PH);
  await page.check("#fp-type-follower");
  await page.click("#fp-find");
  await page.waitForSelector("#fp-accounts .fp-account:not([disabled])");
  await page.locator("#fp-accounts .fp-account").nth(0).click();
  await page.waitForFunction(() => /Request sent/i.test(document.getElementById("fp-phone-msg").textContent));
  await ap.click('.admin-tab[data-admin-tab="events"]');
  await ap.click('.admin-tab[data-admin-tab="alerts"]');
  await ap.evaluate(() => loadResetRequests());
  await ap.waitForSelector("#rr-list .rr-send");
  await ap.click("#rr-list .rr-send");
  await ap.waitForSelector("#creds-modal:not(.hidden)");
  // the sandbox cannot reach WhatsApp itself - answer the request locally so the address stays readable
  await actx.route(/wa\.me|whatsapp\.com/, (route) => route.fulfill({ status: 200, contentType: "text/html", body: "ok" }));
  const popup = actx.waitForEvent("page", { timeout: 8000 });
  await ap.click("#creds-open");
  const wa = await popup;
  ok(/wa\.me|whatsapp/.test(wa.url()) && decodeURIComponent(wa.url()).includes(H + "-2"), "WhatsApp opens with the follower's own login ID in the message", wa.url().slice(0, 120));
  await wa.close().catch(() => {});
  await ap.click("#creds-skip"); // closes the finished queue
  await ap.waitForFunction(() => /No open requests/.test(document.getElementById("rr-list").textContent));
  ok(/Password sent/.test(await ap.locator("#rr-list .rr-recent").textContent()), "request closed itself after sending");
  await ap.screenshot({ path: SHOTS + "/reset_queue_after.png" });

  section("Password manager (Google / Apple)");
  const pctx = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  const pp = await pctx.newPage(); watch(pp);
  await pp.addInitScript(() => {
    window.__stored = [];
    window.PasswordCredential = function (d) { this.id = d.id; this.password = d.password; this.name = d.name; };
    const store = (c) => { window.__stored.push({ id: c.id, password: c.password }); return Promise.resolve(c); };
    if (navigator.credentials) navigator.credentials.store = store;
    else Object.defineProperty(navigator, "credentials", { value: { store }, configurable: true });
  });
  await pp.goto(BASE + "/", { waitUntil: "networkidle" });
  await pp.click('.tab-btn[data-view="register"]');
  const attr = (sel, a) => pp.locator(sel).getAttribute(a);
  ok((await pp.locator("#li-form").evaluate((e) => e.tagName)) === "FORM" && (await pp.locator("#su-form-fields").evaluate((e) => e.tagName)) === "FORM", "sign-in and sign-up are real forms");
  ok((await attr("#li-membership", "autocomplete")) === "username" && (await attr("#li-password", "autocomplete")) === "current-password", "sign-in fields are labelled for password managers");
  ok((await attr("#su-password", "autocomplete")) === "new-password" && (await attr("#su-membership", "autocomplete")) === "username" && (await attr("#su-phone", "autocomplete")) === "tel", "sign-up fields are labelled (new-password, username, tel)");
  ok((await attr("#fp-new-password", "autocomplete")) === "new-password", "reset-password field asks the manager to save the new password");
  await pp.fill("#li-membership", H);
  await pp.fill("#li-password", "abc12345");
  await pp.press("#li-password", "Enter");
  await pp.waitForFunction(() => window.__stored.length > 0, null, { timeout: 8000 });
  const st = await pp.evaluate(() => window.__stored[0]);
  ok(st.id === H && st.password === "abc12345", "pressing Enter signs in and hands the pair to the browser's password manager", st);
  ok(await pp.locator("#li-password").inputValue() === "", "password box is emptied after sign-in");
  await pp.screenshot({ path: SHOTS + "/signed_in_pm.png" });
  await pctx.close();

  ok(errors.length === 0, "no browser errors", errors.slice(0, 5));
  await browser.close();
  console.log(`\nPASSED ${pass}  FAILED ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
