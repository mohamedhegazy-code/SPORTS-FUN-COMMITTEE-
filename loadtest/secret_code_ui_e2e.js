"use strict";
// Mandatory secret code in a real browser: the sign-up box, and the non-skippable screen after login.
// Usage (fresh server): BASE_URL=http://localhost:3951 node loadtest/secret_code_ui_e2e.js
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
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 1000 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  await page.goto(BASE + "/", { waitUntil: "networkidle" });
  // committee loads two profiles with a claim code (these members will have no personal secret code)
  ok((await pageApi(page, "/api/auth/staff-login", "POST", { username: ADMIN_USER, password: ADMIN_PASS })).status === 200, "admin login");
  const CL1 = "SUA" + stamp, CL2 = "SUB" + stamp, PH1 = "01011" + tail, PH2 = "01022" + tail;
  for (const [n, ph, code] of [[CL1, PH1, "Committee-111222"], [CL2, PH2, "Committee-333444"]]) {
    ok((await pageApi(page, "/api/admin/members", "POST", { membershipNumber: n, name: "Loaded Member " + n.slice(-1), phone: ph, ageGroup: "18to45", claimCode: code })).status < 300, "committee loads " + n);
  }
  await pageApi(page, "/api/auth/logout", "POST", {});
  const claim = async (n, ph, code) => pageApi(page, "/api/auth/signup", "POST", { membershipNumber: n, name: "Loaded Member " + n.slice(-1), password: "abc12345", phone: ph, agreeTerms: true, memberType: "main", birthDate: "1988-08-08", recoveryPin: code, claimCode: code });
  ok((await claim(CL1, PH1, "Committee-111222")).status === 201, "member 1 claims the loaded profile");
  await pageApi(page, "/api/auth/logout", "POST", {});
  ok((await claim(CL2, PH2, "Committee-333444")).status === 201, "member 2 claims the loaded profile");
  await pageApi(page, "/api/auth/logout", "POST", {});
  await page.reload({ waitUntil: "networkidle" });
  await page.click('.tab-btn[data-view="register"]');

  section("Sign-up form");
  const label = await page.locator('label[data-i18n="fieldSecretCode"]').textContent();
  ok(/Secret code/.test(label) && !/optional/i.test(label), "the box is called Secret code and is not optional", label);
  ok(await page.locator('label[data-i18n="fieldSecretCode"]').evaluate((e) => e.classList.contains("required-label")), "marked as required");
  ok(/recover your password/.test(await page.locator('[data-i18n="secretCodeHint"]').textContent()), "hint says it is used to recover the password");
  const NEW = "SUC" + stamp;
  const fillSignup = async (code) => {
    await page.fill("#su-membership", NEW);
    await page.click("#su-type-main");
    await page.fill("#su-name", "Brand New Member");
    await page.fill("#su-password", "abc12345");
    await page.fill("#su-phone", "01033" + tail);
    await page.fill("#su-claimcode", code);
    await page.fill("#su-birthdate", "1992-02-02");
    await page.check("#su-agree-terms");
  };
  await fillSignup("");
  await page.click("#su-submit");
  await page.waitForFunction(() => document.getElementById("su-msg").classList.contains("err"));
  ok(/at least 6/.test(await page.locator("#su-msg").textContent()), "empty code: asked for at least 6 characters", await page.locator("#su-msg").textContent());
  await page.fill("#su-claimcode", "abc12345");
  await page.click("#su-submit");
  await page.waitForFunction(() => /different from your password/.test(document.getElementById("su-msg").textContent));
  ok(true, "same as the password: refused");
  await page.screenshot({ path: SHOTS + "/sc_signup.png", clip: await page.locator("#su-form-fields").boundingBox() }).catch(() => {});
  await page.fill("#su-claimcode", "Brave-Lion-42");
  await page.click("#su-submit");
  await page.waitForSelector("#reg-events-section:not(.hidden)", { timeout: 10000 });
  ok(await page.locator("#secret-code-modal").evaluate((e) => e.classList.contains("hidden")), "a new member who typed a code is NOT asked again");
  ok((await pageApi(page, "/api/auth/me", "GET")).json.member.hasRecoveryPin === true, "and the account has the code");
  await pageApi(page, "/api/auth/logout", "POST", {});

  section("A member without a code must set one at login");
  await page.reload({ waitUntil: "networkidle" });
  await page.click('.tab-btn[data-view="register"]');
  await page.fill("#li-membership", CL1);
  await page.fill("#li-password", "abc12345");
  await page.press("#li-password", "Enter");
  await page.waitForSelector("#secret-code-modal:not(.hidden)", { timeout: 8000 });
  ok(/Set your secret code/.test(await page.locator("#secret-code-modal h2").textContent()), "the 'Set your secret code' screen appears right after login");
  ok((await page.locator("#secret-code-modal .modal-close, #secret-code-modal [data-close]").count()) === 0, "it has no close button");
  await page.screenshot({ path: SHOTS + "/sc_gate.png" });
  await page.keyboard.press("Escape");
  await page.mouse.click(5, 5);
  ok(await page.locator("#secret-code-modal").isVisible(), "Escape or clicking outside does not dismiss it");
  await page.click("#sc-gate-submit");
  await page.waitForFunction(() => document.getElementById("sc-gate-msg").classList.contains("show"));
  ok(/required fields/i.test(await page.locator("#sc-gate-msg").textContent()), "empty form is refused");
  await page.fill("#sc-gate-password", "abc12345");
  await page.fill("#sc-gate-pin", "short");
  await page.fill("#sc-gate-pin2", "short");
  await page.click("#sc-gate-submit");
  ok(/at least 6/.test(await page.locator("#sc-gate-msg").textContent()), "too short is refused");
  await page.fill("#sc-gate-pin", "Mine-Alone-55");
  await page.fill("#sc-gate-pin2", "Mine-Alone-56");
  await page.click("#sc-gate-submit");
  ok(/do not match/.test(await page.locator("#sc-gate-msg").textContent()), "two different entries are refused");
  await page.fill("#sc-gate-pin2", "Mine-Alone-55");
  await page.fill("#sc-gate-password", "wrong-password");
  await page.click("#sc-gate-submit");
  await page.waitForFunction(() => /incorrect/i.test(document.getElementById("sc-gate-msg").textContent));
  ok(await page.locator("#secret-code-modal").isVisible(), "a wrong password keeps the screen open");
  await page.fill("#sc-gate-password", "abc12345");
  await page.click("#sc-gate-submit");
  await page.waitForFunction(() => document.getElementById("secret-code-modal").classList.contains("hidden"), null, { timeout: 8000 });
  ok(true, "saving closes the screen");
  ok((await pageApi(page, "/api/auth/me", "GET")).json.member.hasRecoveryPin === true, "the member now has a secret code");
  await pageApi(page, "/api/auth/logout", "POST", {});
  await page.reload({ waitUntil: "networkidle" });
  await page.click('.tab-btn[data-view="register"]');
  await page.fill("#li-membership", CL1);
  await page.fill("#li-password", "abc12345");
  await page.press("#li-password", "Enter");
  await page.waitForSelector("#reg-events-section:not(.hidden)", { timeout: 8000 });
  ok(await page.locator("#secret-code-modal").evaluate((e) => e.classList.contains("hidden")), "next login: no screen any more");

  section("Profile: change it, no Remove button");
  await page.click('.tab-btn[data-view="mypoints"]');
  await page.waitForSelector("#mp-pin-save");
  ok((await page.locator("#mp-pin-clear").count()) === 0, "there is no 'Remove' button");
  ok(/A secret code is set/.test(await page.locator("#mp-recovery-pin-status").textContent()), "status says a code is set", await page.locator("#mp-recovery-pin-status").textContent());
  await page.fill("#mp-pin-password", "abc12345");
  await page.fill("#mp-pin-new", "Changed-Code-77");
  await page.click("#mp-pin-save");
  await page.waitForFunction(() => /Secret code saved/.test(document.getElementById("mp-pin-msg").textContent));
  ok(true, "changing it works");
  await pageApi(page, "/api/auth/logout", "POST", {});

  section("Forgot password with the secret code");
  await page.reload({ waitUntil: "networkidle" });
  await page.click('.tab-btn[data-view="register"]');
  await page.click("#li-forgot-link");
  await page.click("#fp-use-pin");
  const pinPane = await page.locator("#fp-pin-pane").textContent();
  ok(/secret code/i.test(pinPane), "the recovery screen asks for the secret code", pinPane.slice(0, 200));

  section("Face ID without a password box");
  const PHCTX = await browser.newContext({ viewport: { width: 1000, height: 1000 } });
  const p2 = await PHCTX.newPage();
  p2.on("pageerror", (e) => errors.push(String(e)));
  await p2.goto(BASE + "/", { waitUntil: "networkidle" });
  const cdp = await PHCTX.newCDPSession(p2);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  await p2.click('.tab-btn[data-view="register"]');
  await p2.fill("#li-membership", CL2);
  await p2.fill("#li-password", "abc12345");
  await p2.press("#li-password", "Enter");
  await p2.waitForSelector("#secret-code-modal:not(.hidden)", { timeout: 8000 });
  // register a passkey from the profile is blocked by the gate, so do it through the API with the page's own session
  const reg = await p2.evaluate(async () => {
    const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1];
    const post = (u, b) => fetch(u, { method: "POST", credentials: "include", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: JSON.stringify(b) }).then((r) => r.json());
    const o = await post("/api/me/passkeys/options", {});
    const toBuf = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)).buffer;
    const b64u = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const pk = o.publicKey;
    const cred = await navigator.credentials.create({ publicKey: { rp: pk.rp, user: { id: toBuf(pk.user.id), name: pk.user.name, displayName: pk.user.displayName }, challenge: toBuf(pk.challenge), pubKeyCredParams: pk.pubKeyCredParams, authenticatorSelection: pk.authenticatorSelection, attestation: pk.attestation, timeout: pk.timeout } });
    return post("/api/me/passkeys", { challengeId: o.challengeId, name: "Test", credential: { id: cred.id, type: cred.type, response: { clientDataJSON: b64u(cred.response.clientDataJSON), attestationObject: b64u(cred.response.attestationObject), transports: [] } } });
  });
  ok(reg.passkeys && reg.passkeys.length === 1, "Face ID turned on for member 2", reg);
  await pageApi(p2, "/api/auth/logout", "POST", {});
  await p2.reload({ waitUntil: "networkidle" });
  await p2.click('.tab-btn[data-view="register"]');
  await p2.click("#li-passkey");
  await p2.waitForSelector("#secret-code-modal:not(.hidden)", { timeout: 10000 });
  ok(await p2.locator("#sc-gate-pw-wrap").evaluate((e) => e.classList.contains("hidden")), "after Face ID the screen does not ask for the password");
  await p2.fill("#sc-gate-pin", "Face-Id-Code-9");
  await p2.fill("#sc-gate-pin2", "Face-Id-Code-9");
  await p2.click("#sc-gate-submit");
  await p2.waitForFunction(() => document.getElementById("secret-code-modal").classList.contains("hidden"), null, { timeout: 8000 });
  ok(true, "and saving works");

  section("Arabic");
  const p3 = await (await browser.newContext()).newPage();
  await p3.goto(BASE + "/", { waitUntil: "networkidle" });
  await p3.click("#lang-ar");
  await p3.click('.tab-btn[data-view="register"]');
  ok(/الرمز السري/.test(await p3.locator('label[data-i18n="fieldSecretCode"]').textContent()), "sign-up box in Arabic");
  await p3.screenshot({ path: SHOTS + "/sc_signup_ar.png" });

  ok(errors.length === 0, "no browser errors", errors.slice(0, 4));
  await browser.close();
  console.log(`\nPASSED ${pass}  FAILED ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
