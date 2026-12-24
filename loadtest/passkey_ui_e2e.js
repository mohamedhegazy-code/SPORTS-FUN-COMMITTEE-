"use strict";
// Face ID / fingerprint sign-in in a real browser, with Chromium's built-in virtual authenticator (a pretend phone
// that says yes to Face ID). Usage (fresh server): BASE_URL=http://localhost:3951 node loadtest/passkey_ui_e2e.js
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
async function addPhone(ctx, page, { verified = true } = {}) {
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: verified, automaticPresenceSimulation: true },
  });
  return { cdp, authenticatorId };
}

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const stamp = Date.now().toString(36).toUpperCase();
  const MEM = "PKU" + stamp;
  const browser = await chromium.launch();
  const errors = [];
  const watch = (p) => { p.on("pageerror", (e) => errors.push(String(e))); p.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); }); };

  const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  const page = await ctx.newPage(); watch(page);
  await page.goto(BASE + "/", { waitUntil: "networkidle" });
  const phone = await addPhone(ctx, page);
  ok((await pageApi(page, "/api/auth/signup", "POST", { membershipNumber: MEM, name: "Face Id Member", password: "abc12345", phone: "0105" + String(Date.now()).slice(-7), agreeTerms: true, recoveryPin: "Secret#1x", memberType: "main", birthDate: "1990-06-15" })).status === 201, "member signs up");
  await pageApi(page, "/api/auth/logout", "POST", {});
  await page.reload({ waitUntil: "networkidle" });

  section("The login screen");
  await page.click('.tab-btn[data-view="register"]');
  ok(await page.locator("#li-passkey").isVisible(), "the Face ID / fingerprint button shows when the browser supports passkeys");
  ok(/Face ID/.test(await page.locator("#li-passkey").textContent()), "and says Face ID / fingerprint");
  await page.screenshot({ path: SHOTS + "/pk_login_button.png" });
  section("Turning it on from the profile");
  await page.fill("#li-membership", MEM);
  await page.fill("#li-password", "abc12345");
  await page.press("#li-password", "Enter");
  await page.waitForSelector("#reg-events-section:not(.hidden)", { timeout: 8000 });
  await page.waitForSelector("#pk-offer:not(.hidden)", { timeout: 8000 });
  ok(/Log in faster/.test(await page.locator("#pk-offer").textContent()), "after sign-in the one-time offer appears");
  await page.screenshot({ path: SHOTS + "/pk_offer.png" });
  await page.click("#pk-offer-no");
  ok(await page.locator("#pk-offer").evaluate((e) => e.classList.contains("hidden")), "'Not now' hides it");
  ok(/^\d+$/.test(await page.evaluate(() => localStorage.getItem("pkOffered"))), "and snoozes it for a while");
  await page.click('.tab-btn[data-view="mypoints"]');
  await page.waitForSelector("#pk-card:not(.hidden)");
  ok(/Not turned on yet/.test(await page.locator("#pk-list").textContent()), "profile card says it is not on yet");
  await page.click("#pk-add");
  await page.waitForFunction(() => document.querySelectorAll("#pk-list .pk-item").length === 1, null, { timeout: 10000 });
  ok(/Done/.test(await page.locator("#pk-msg").textContent()), "success message", await page.locator("#pk-msg").textContent());
  const item = await page.locator("#pk-list .pk-item").textContent();
  ok(/Not used yet/.test(item) && item.length > 10, "one device listed, not used yet", item);
  ok(await page.evaluate(() => localStorage.getItem("pkOffered")) === "done", "the offer will not come back on this device");
  await page.screenshot({ path: SHOTS + "/pk_card.png" });
  const creds = await phone.cdp.send("WebAuthn.getCredentials", { authenticatorId: phone.authenticatorId });
  ok(creds.credentials.length === 1 && creds.credentials[0].isResidentCredential === true && creds.credentials[0].rpId === new URL(BASE).hostname, "the phone holds one discoverable key for this site", creds.credentials.map((c) => c.rpId));
  // adding the same device again is refused politely
  await page.click("#pk-add");
  await page.waitForFunction(() => /already|Cancelled|passkey/i.test(document.getElementById("pk-msg").textContent) && document.querySelectorAll("#pk-list .pk-item").length === 1, null, { timeout: 10000 });
  ok((await page.locator("#pk-list .pk-item").count()) === 1, "the same device cannot be added twice", await page.locator("#pk-msg").textContent());

  section("Signing in with it");
  await pageApi(page, "/api/auth/logout", "POST", {});
  await page.reload({ waitUntil: "networkidle" });
  await page.click('.tab-btn[data-view="register"]');
  await page.click("#li-passkey");
  await page.waitForSelector("#reg-events-section:not(.hidden)", { timeout: 10000 });
  const who = await pageApi(page, "/api/me/passkeys", "GET");
  ok(who.status === 200 && who.json.passkeys.length === 1 && who.json.passkeys[0].lastUsedAt, "one tap signs the member in, and the device now shows 'last used'", who.json);
  await page.screenshot({ path: SHOTS + "/pk_signed_in.png" });
  ok(!(await page.locator("#pk-offer").isVisible()), "no offer once a passkey exists");
  ok(await pageApi(page, "/api/me/accept-terms", "POST", {}).then((r) => r.status !== 401), "the session is a real member session");

  section("A phone that says no");
  await pageApi(page, "/api/auth/logout", "POST", {});
  await page.reload({ waitUntil: "networkidle" });
  await page.click('.tab-btn[data-view="register"]');
  await phone.cdp.send("WebAuthn.setUserVerified", { authenticatorId: phone.authenticatorId, isUserVerified: false });
  await page.click("#li-passkey");
  await page.waitForFunction(() => document.getElementById("li-msg").classList.contains("show"), null, { timeout: 10000 });
  ok(!(await page.locator("#reg-events-section").isVisible()), "a failed Face ID check does not sign anyone in");
  ok((await page.locator("#li-msg").textContent()).length > 5, "a message explains", await page.locator("#li-msg").textContent());
  await phone.cdp.send("WebAuthn.setUserVerified", { authenticatorId: phone.authenticatorId, isUserVerified: true });

  section("Removing it");
  await page.fill("#li-membership", MEM);
  await page.fill("#li-password", "abc12345");
  await page.press("#li-password", "Enter");
  await page.waitForSelector("#reg-events-section:not(.hidden)");
  await page.click('.tab-btn[data-view="mypoints"]');
  await page.waitForSelector("#pk-list .pk-remove");
  page.once("dialog", (d) => d.accept());
  await page.click("#pk-list .pk-remove");
  await page.waitForFunction(() => /Not turned on yet/.test(document.getElementById("pk-list").textContent));
  ok(/removed/i.test(await page.locator("#pk-msg").textContent()), "removed, with a message");
  await pageApi(page, "/api/auth/logout", "POST", {});
  await page.reload({ waitUntil: "networkidle" });
  await page.click('.tab-btn[data-view="register"]');
  await page.click("#li-passkey");
  await page.waitForFunction(() => document.getElementById("li-msg").classList.contains("show"), null, { timeout: 10000 });
  ok(!(await page.locator("#reg-events-section").isVisible()), "the removed passkey no longer signs in");

  section("Arabic");
  await page.click("#lang-ar");
  ok(/بصمة/.test(await page.locator("#li-passkey").textContent()), "the login button is in Arabic");
  await page.screenshot({ path: SHOTS + "/pk_ar.png" });
  await page.click("#lang-en");

  section("Browser without passkeys");
  const ctx2 = await browser.newContext();
  const p2 = await ctx2.newPage(); watch(p2);
  await p2.addInitScript(() => { try { delete window.PublicKeyCredential; } catch (e) { window.PublicKeyCredential = undefined; } });
  await p2.goto(BASE + "/", { waitUntil: "networkidle" });
  await p2.click('.tab-btn[data-view="register"]');
  ok(!(await p2.locator("#li-passkey").isVisible()), "the button stays hidden where passkeys are not supported");

  ok(errors.length === 0, "no browser errors", errors.slice(0, 5));
  await browser.close();
  console.log(`\nPASSED ${pass}  FAILED ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
