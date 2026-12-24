"use strict";
// Login screen with mobile number or membership number, in a real browser.
// Usage (fresh server): BASE_URL=http://localhost:3951 node loadtest/login_phone_ui_e2e.js
const { chromium } = require("/opt/node-tools/node_modules/playwright");
const fs = require("fs");
const BASE = process.env.BASE_URL || "http://localhost:3951";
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
  const PH1 = "01055" + tail, PH2 = "01066" + tail;
  const H1 = "LUA" + stamp, H2 = "LUB" + stamp;
  const browser = await chromium.launch();
  const errors = [];
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 1000 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  await page.goto(BASE + "/", { waitUntil: "networkidle" });
  const su = (club, name, phone, type, password) => pageApi(page, "/api/auth/signup", "POST", Object.assign({ membershipNumber: club, name, password, phone, agreeTerms: true, recoveryPin: "Secret#1x", memberType: type, birthDate: "1988-02-02" }, type === "follower" ? { relationshipToMain: "Spouse" } : {}));
  ok((await su(H1, "Solo Mobile Member", PH1, "main", "abc12345")).status === 201, "solo member");
  await pageApi(page, "/api/auth/logout", "POST", {});
  ok((await su(H2, "Household Head Person", PH2, "main", "headpass1")).status === 201, "household main");
  await pageApi(page, "/api/auth/logout", "POST", {});
  ok((await su(H2, "Household Wife Person", PH2, "follower", "samepass1")).status === 201, "follower 1");
  await pageApi(page, "/api/auth/logout", "POST", {});
  ok((await su(H2, "Household Kid Person", PH2, "follower", "samepass1")).status === 201, "follower 2");
  await pageApi(page, "/api/auth/logout", "POST", {});
  await page.reload({ waitUntil: "networkidle" });
  await page.click('.tab-btn[data-view="register"]');

  section("The login screen");
  ok(/Mobile number or membership number/.test(await page.locator("#li-form label").first().textContent()), "label asks for mobile OR membership number");
  ok(/01012345678/.test((await page.locator("#li-membership").getAttribute("placeholder")) || ""), "placeholder shows both examples");
  

  section("Log in with a mobile number");
  await page.fill("#li-membership", "+2" + PH1);
  await page.fill("#li-password", "abc12345");
  await page.press("#li-password", "Enter");
  await page.waitForSelector("#reg-events-section:not(.hidden)", { timeout: 8000 });
  ok((await pageApi(page, "/api/me/passkeys", "GET")).json.passkeys !== undefined, "signed in as a member with the mobile number (+20 format)");
  await pageApi(page, "/api/auth/logout", "POST", {});
  await page.reload({ waitUntil: "networkidle" });
  await page.click('.tab-btn[data-view="register"]');

  section("Wrong password by mobile");
  await page.fill("#li-membership", PH1);
  await page.fill("#li-password", "bad-password");
  await page.press("#li-password", "Enter");
  await page.waitForFunction(() => document.getElementById("li-msg").classList.contains("show"));
  ok(/Incorrect mobile number, membership number or password/.test(await page.locator("#li-msg").textContent()), "clear error message", await page.locator("#li-msg").textContent());
  ok(await page.locator("#li-pick").evaluate((e) => e.classList.contains("hidden")), "no pick-list after a wrong password");

  section("Shared mobile number: pick who you are");
  await page.fill("#li-membership", PH2);
  await page.fill("#li-password", "headpass1");
  await page.press("#li-password", "Enter");
  await page.waitForSelector("#reg-events-section:not(.hidden)", { timeout: 8000 });
  ok(true, "password that fits only the main member logs straight in");
  await pageApi(page, "/api/auth/logout", "POST", {});
  await page.reload({ waitUntil: "networkidle" });
  await page.click('.tab-btn[data-view="register"]');
  await page.fill("#li-membership", PH2);
  await page.fill("#li-password", "samepass1");
  await page.press("#li-password", "Enter");
  await page.waitForSelector("#li-pick:not(.hidden)", { timeout: 8000 });
  const btns = page.locator("#li-pick-list .li-pick-btn");
  ok((await btns.count()) === 2, "two accounts offered", await btns.count());
  const listText = await page.locator("#li-pick-list").textContent();
  ok(/\*\*\*/.test(listText) && !/Person/.test(listText), "names are masked", listText);
  ok(!(await page.locator("#reg-events-section").isVisible()), "not signed in yet");
  await page.locator("#li-form").locator("xpath=..").screenshot({ path: SHOTS + "/lp_pick.png" });
  await btns.nth(1).click();
  await page.waitForSelector("#reg-events-section:not(.hidden)", { timeout: 8000 });
  ok(true, "tapping an account signs that person in");
  await pageApi(page, "/api/auth/logout", "POST", {});
  await page.reload({ waitUntil: "networkidle" });
  await page.click('.tab-btn[data-view="register"]');

  section("Membership number still works; Arabic");
  await page.fill("#li-membership", H1);
  await page.fill("#li-password", "abc12345");
  await page.press("#li-password", "Enter");
  await page.waitForSelector("#reg-events-section:not(.hidden)", { timeout: 8000 });
  ok(true, "membership number login unchanged");
  await pageApi(page, "/api/auth/logout", "POST", {});
  await page.reload({ waitUntil: "networkidle" });
  await page.click('.tab-btn[data-view="register"]');
  await page.click("#lang-ar");
  ok(/رقم الموبايل أو رقم العضوية/.test(await page.locator("#li-form label").first().textContent()), "Arabic label");
  await page.fill("#li-membership", PH1);
  await page.fill("#li-password", "wrongwrong");
  await page.press("#li-password", "Enter");
  await page.waitForFunction(() => document.getElementById("li-msg").classList.contains("show"));
  ok(/غير صحيحة/.test(await page.locator("#li-msg").textContent()), "Arabic error message", await page.locator("#li-msg").textContent());

  ok(errors.length === 0, "no browser errors", errors.slice(0, 4));
  await browser.close();
  console.log(`\nPASSED ${pass}  FAILED ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
