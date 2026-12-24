"use strict";
// Mandatory secret code (recovery PIN): required at sign-up, set at first login for members who have none.
// Usage (fresh server): BASE_URL=http://localhost:3951 node loadtest/secret_code_e2e.js
const { SoftAuth } = require("./passkey_softauth");
const BASE = process.env.BASE_URL || "http://localhost:3951";
const ADMIN_USER = process.env.ADMIN_USER || "e2eadmin";
const ADMIN_PASS = process.env.ADMIN_PASS || "E2ETest!2026xyz";
const URLB = new URL(BASE);
const RP = URLB.hostname.replace(/^www\./, ""), ORIGIN = URLB.origin;
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) pass++; else { fail++; console.log("FAIL:", l, x === undefined ? "" : JSON.stringify(x).slice(0, 500)); } };
const section = (s) => console.log("\n=== " + s + " ===");
const serverErrors = [];
function applySetCookies(jar, res) {
  const sc = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const raw of sc) { const [pair] = raw.split(";"); const i = pair.indexOf("="); if (i > 0) jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim(); }
}
async function api(path, { method = "GET", body, jar = {} } = {}) {
  const headers = {};
  const ck = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
  if (ck) headers.Cookie = ck;
  if (method !== "GET" && jar.csrfToken) headers["X-CSRF-Token"] = jar.csrfToken;
  let b;
  if (body !== undefined) { headers["Content-Type"] = "application/json"; b = JSON.stringify(body); }
  const res = await fetch(BASE + path, { method, headers, body: b, redirect: "manual" });
  applySetCookies(jar, res);
  if (res.status >= 500) serverErrors.push(`${method} ${path} -> ${res.status}`);
  let json = null; try { json = await res.json(); } catch (e) { /* none */ }
  return { status: res.status, json };
}
const prime = async (jar) => { await api("/", { jar }); return jar; };

(async () => {
  const stamp = Date.now().toString(36).toUpperCase();
  const tail = String(Date.now()).slice(-6);
  const admin = await prime({});
  ok((await api("/api/auth/staff-login", { method: "POST", jar: admin, body: { username: ADMIN_USER, password: ADMIN_PASS } })).status === 200, "admin login");
  const base = (club, extra) => Object.assign({ membershipNumber: club, name: "Secret Code Member", password: "abc12345", phone: "0107" + tail + "1", agreeTerms: true, memberType: "main", birthDate: "1990-05-05" }, extra || {});
  const signup = async (body) => { const jar = await prime({}); const r = await api("/api/auth/signup", { method: "POST", jar, body }); r.jar = jar; return r; };

  section("Sign-up refuses without a secret code");
  let r = await signup(base("SCA" + stamp));
  ok(r.status === 400 && r.json.code === "secret_code_required", "no secret code -> refused with a clear reason", r.json);
  ok(/recover your password/i.test(r.json.error), "message says what it is for", r.json.error);
  r = await signup(base("SCA" + stamp, { recoveryPin: "12345" }));
  ok(r.status === 400 && r.json.code === "secret_code_required", "5 characters is too short", r.json);
  r = await signup(base("SCA" + stamp, { recoveryPin: "      " }));
  ok(r.status === 400, "blank spaces do not count", r.json);
  r = await signup(base("SCA" + stamp, { recoveryPin: "abc12345" }));
  ok(r.status === 400 && r.json.code === "secret_code_same_as_password", "same as the password is refused", r.json);
  ok(!(await api("/api/admin/members", { jar: admin })).json.some((m) => m.membershipNumber === "SCA" + stamp), "no account was created by the refused attempts");

  section("Sign-up with a secret code");
  r = await signup(base("SCA" + stamp, { recoveryPin: "  Blue-Falcon-7  " }));
  ok(r.status === 201 && r.json.member.hasRecoveryPin === true, "account created and already has a secret code", r.json);
  ok(!JSON.stringify(r.json).includes("Blue-Falcon"), "the code is never sent back");
  const me = await api("/api/auth/me", { jar: r.jar });
  ok(me.json.member.hasRecoveryPin === true, "session reports the code is set");
  r = await api("/api/auth/forgot-password", { method: "POST", jar: await prime({}), body: { membershipNumber: "SCA" + stamp, pin: "wrong-code", newPassword: "newpass123" } });
  ok(r.status === 401 || r.status === 400, "a wrong code does not reset the password", r.status);
  r = await api("/api/auth/forgot-password", { method: "POST", jar: await prime({}), body: { membershipNumber: "SCA" + stamp, pin: "Blue-Falcon-7", newPassword: "newpass123" } });
  ok(r.status === 200, "the code (spaces trimmed) resets the password", r.json);
  r = await api("/api/auth/login", { method: "POST", jar: await prime({}), body: { membershipNumber: "SCA" + stamp, password: "newpass123" } });
  ok(r.status === 200, "and the new password works");

  section("It can be changed but not removed");
  const L = await prime({});
  await api("/api/auth/login", { method: "POST", jar: L, body: { membershipNumber: "SCA" + stamp, password: "newpass123" } });
  r = await api("/api/me/recovery-pin", { method: "POST", jar: L, body: { password: "newpass123", pin: "" } });
  ok(r.status === 400 && /cannot be removed|but not remove/i.test(r.json.error), "removing it is refused", r.json);
  r = await api("/api/me/recovery-pin", { method: "POST", jar: L, body: { password: "newpass123", pin: "123" } });
  ok(r.status === 400, "too-short change refused");
  r = await api("/api/me/recovery-pin", { method: "POST", jar: L, body: { password: "newpass123", pin: "Green-Owl-9" } });
  ok(r.status === 200 && r.json.hasRecoveryPin, "changing it works", r.json);
  r = await api("/api/me/secret-code", { method: "POST", jar: L, body: { password: "newpass123", pin: "Another-One-1" } });
  ok(r.status === 409, "the first-time endpoint refuses members who already have a code", r.json);

  section("A member with no secret code (committee-loaded profile claimed with the committee's code)");
  const CL = "SCB" + stamp, PH = "0108" + tail + "2";
  r = await api("/api/admin/members", { method: "POST", jar: admin, body: { membershipNumber: CL, name: "Loaded By Committee", phone: PH, ageGroup: "18to45", claimCode: "Committee-482913" } });
  ok(r.status === 201 || r.status === 200, "committee loads the profile with a claim code", r.json);
  r = await signup(base(CL, { name: "Loaded By Committee", phone: PH, recoveryPin: "Wrong-Code-111", claimCode: "Wrong-Code-111" }));
  ok(r.status === 403, "a wrong committee code is refused", r.json);
  r = await signup(base(CL, { name: "Loaded By Committee", phone: PH, recoveryPin: "Committee-482913", claimCode: "Committee-482913" }));
  ok(r.status === 201, "the right committee code claims the profile", r.json);
  ok(r.json.member.hasRecoveryPin === false, "that member has NO personal secret code yet (the committee knows the code they typed)", r.json.member.hasRecoveryPin);
  const C = r.jar;
  r = await api("/api/auth/forgot-password", { method: "POST", jar: await prime({}), body: { membershipNumber: CL, pin: "Committee-482913", newPassword: "hacked-by-code1" } });
  ok(r.status === 400 || r.status === 401, "the committee's code cannot be used to reset that password", r.status);
  r = await api("/api/me/secret-code", { method: "POST", jar: await prime({}), body: { password: "abc12345", pin: "Mine-Alone-55" } });
  ok(r.status === 401, "anonymous visitors cannot set one");
  r = await api("/api/me/secret-code", { method: "POST", jar: C, body: { password: "not-my-password", pin: "Mine-Alone-55" } });
  ok(r.status === 401, "wrong current password refused", r.json);
  r = await api("/api/me/secret-code", { method: "POST", jar: C, body: { password: "abc12345", pin: "short" } });
  ok(r.status === 400, "too short refused");
  r = await api("/api/me/secret-code", { method: "POST", jar: C, body: { password: "abc12345", pin: "abc12345" } });
  ok(r.status === 400, "same as password refused");
  r = await api("/api/me/secret-code", { method: "POST", jar: C, body: { password: "abc12345", pin: "Mine-Alone-55" } });
  ok(r.status === 200 && r.json.member.hasRecoveryPin === true, "setting it with the password works", r.json);
  r = await api("/api/me/secret-code", { method: "POST", jar: C, body: { password: "abc12345", pin: "Mine-Alone-66" } });
  ok(r.status === 409, "cannot be set a second time this way");
  r = await api("/api/auth/forgot-password", { method: "POST", jar: await prime({}), body: { membershipNumber: CL, pin: "Mine-Alone-55", newPassword: "reset-by-me-1" } });
  ok(r.status === 200, "the member's own code now recovers the account", r.json);
  const lg = await api("/api/admin/activity?limit=100", { jar: admin });
  ok(lg.status !== 200 || /secret_code_set/.test(JSON.stringify(lg.json)), "setting it is in the activity log", lg.status);

  section("A member who signs in with Face ID and has no code");
  const PK = "SCC" + stamp, PH3 = "0109" + tail + "3";
  await api("/api/admin/members", { method: "POST", jar: admin, body: { membershipNumber: PK, name: "Passkey No Code", phone: PH3, ageGroup: "18to45", claimCode: "Committee-777111" } });
  const P = await signup(base(PK, { name: "Passkey No Code", phone: PH3, recoveryPin: "Committee-777111", claimCode: "Committee-777111" }));
  ok(P.status === 201 && P.json.member.hasRecoveryPin === false, "claimed member without a code");
  const auth = new SoftAuth();
  const ro = await api("/api/me/passkeys/options", { method: "POST", jar: P.jar, body: {} });
  const cred = auth.register({ challenge: ro.json.publicKey.challenge, origin: ORIGIN, rpId: RP });
  ok((await api("/api/me/passkeys", { method: "POST", jar: P.jar, body: { challengeId: ro.json.challengeId, credential: cred, name: "Test phone" } })).status === 201, "turns on Face ID");
  const pj = await prime({});
  const lo = await api("/api/auth/passkey-options", { method: "POST", jar: pj, body: {} });
  const as = auth.assert({ challenge: lo.json.publicKey.challenge, origin: ORIGIN, rpId: RP });
  const pl = await api("/api/auth/passkey-login", { method: "POST", jar: pj, body: { challengeId: lo.json.challengeId, credential: as } });
  ok(pl.status === 200 && pl.json.member.signedInWithPasskey === true && pl.json.member.hasRecoveryPin === false, "signs in with Face ID, flagged so the screen skips the password box", pl.json.member);
  ok((await api("/api/auth/me", { jar: pj })).json.member.signedInWithPasskey === true, "the flag survives a page reload");
  r = await api("/api/me/secret-code", { method: "POST", jar: pj, body: { pin: "Face-Id-Code-1" } });
  ok(r.status === 200 && r.json.member.hasRecoveryPin, "after Face ID the code can be set without the password", r.json);
  // but a normal (password) session cannot skip the password
  const P2 = await signup(base("SCD" + stamp, { name: "Plain Session", phone: "0101" + tail + "4" }));
  await api("/api/admin/members", { method: "POST", jar: admin, body: { membershipNumber: "SCE" + stamp, name: "Another Loaded", phone: "0102" + tail + "5", ageGroup: "18to45", claimCode: "Committee-909090" } });
  const P3 = await signup(base("SCE" + stamp, { name: "Another Loaded", phone: "0102" + tail + "5", recoveryPin: "Committee-909090", claimCode: "Committee-909090" }));
  r = await api("/api/me/secret-code", { method: "POST", jar: P3.jar, body: { pin: "Skip-The-Password-1" } });
  ok(r.status === 401, "a password session must still give the password", r.json);

  ok(serverErrors.length === 0, "no 5xx", serverErrors.slice(0, 5));
  console.log(`\nPASSED ${pass}  FAILED ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
