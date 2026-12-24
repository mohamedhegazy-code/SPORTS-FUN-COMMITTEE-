"use strict";
// Passkey (Face ID / fingerprint) sign-in, server side, with a software authenticator.
// Usage (fresh server, empty data dir): BASE_URL=http://localhost:3951 node loadtest/passkey_e2e.js
const crypto = require("crypto");
const { SoftAuth, b64u } = require("./passkey_softauth");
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
  const admin = await prime({});
  ok((await api("/api/auth/staff-login", { method: "POST", jar: admin, body: { username: ADMIN_USER, password: ADMIN_PASS } })).status === 200, "admin login");
  const mk = async (label, i) => {
    const jar = await prime({});
    const mem = `PK${label}${stamp}`;
    const r = await api("/api/auth/signup", { method: "POST", jar, body: { membershipNumber: mem, name: `Passkey Person ${label}`, password: "abc12345", phone: `0105${String(i).padStart(3, "0")}${String(Date.now()).slice(-4)}`, agreeTerms: true, recoveryPin: "Secret#1x", memberType: "main", birthDate: "1990-06-15" } });
    ok(r.status === 201, "signup " + label, r.json);
    return { jar, mem };
  };
  const A = await mk("A", 1), B = await mk("B", 2);
  // helpers that follow the real browser dance
  const regOptions = (m) => api("/api/me/passkeys/options", { method: "POST", jar: m.jar, body: {} });
  const registerWith = async (m, auth, over = {}) => {
    const o = await regOptions(m);
    if (o.status !== 200) return { opt: o };
    const cred = auth.register(Object.assign({ challenge: o.json.publicKey.challenge, origin: ORIGIN, rpId: RP }, over.reg || {}));
    const r = await api("/api/me/passkeys", { method: "POST", jar: m.jar, body: { challengeId: over.challengeId || o.json.challengeId, credential: cred, name: over.name } });
    return { opt: o, r };
  };
  const loginOptions = async (jar) => api("/api/auth/passkey-options", { method: "POST", jar: jar || (await prime({})), body: {} });
  const loginWith = async (auth, over = {}) => {
    const jar = await prime({});
    const o = await loginOptions(jar);
    const cred = auth.assert(Object.assign({ challenge: o.json.publicKey.challenge, origin: ORIGIN, rpId: RP }, over.assert || {}));
    const r = await api("/api/auth/passkey-login", { method: "POST", jar, body: { challengeId: over.challengeId || o.json.challengeId, credential: over.credential || cred } });
    return { jar, opt: o, r, cred };
  };

  section("Turning it on");
  let r = await api("/api/me/passkeys/options", { method: "POST", jar: await prime({}), body: {} });
  ok(r.status === 401, "a visitor cannot start", r.status);
  const o = await regOptions(A);
  ok(o.status === 200 && o.json.challengeId && o.json.publicKey.challenge, "options for a signed-in member", o.json);
  const pk = o.json.publicKey;
  ok(pk.rp.id === RP && pk.rp.name === "MyAhlawy", "relying party is this site", pk.rp);
  ok(pk.user.id && pk.user.id !== A.mem && pk.user.name === A.mem && pk.user.displayName === "Passkey Person A", "user handle is random, not the membership number", pk.user);
  ok(pk.authenticatorSelection.userVerification === "required" && pk.authenticatorSelection.residentKey === "required", "Face ID / fingerprint check and a discoverable key are required");
  ok(pk.attestation === "none" && pk.pubKeyCredParams.some((p) => p.alg === -7) && pk.pubKeyCredParams.some((p) => p.alg === -257), "no attestation; ES256 and RS256 offered");
  ok(pk.excludeCredentials.length === 0, "nothing to exclude yet");
  const o2 = await regOptions(A);
  ok(o2.json.publicKey.user.id === pk.user.id && o2.json.publicKey.challenge !== pk.challenge, "same user handle each time, fresh challenge each time");
  const phoneA = new SoftAuth({ alg: -7 });
  let x = await registerWith(A, phoneA, { name: "My iPhone" });
  ok(x.r.status === 201 && x.r.json.ok && x.r.json.passkeys.length === 1 && x.r.json.passkeys[0].name === "My iPhone", "registered", x.r.json);
  ok(!JSON.stringify(x.r.json).match(/publicKey|jwk|signCount/i), "the answer does not carry key material", Object.keys(x.r.json.passkeys[0]));
  r = await api("/api/me/passkeys", { jar: A.jar });
  ok(r.status === 200 && r.json.passkeys.length === 1 && r.json.passkeys[0].id === b64u(phoneA.credId) && r.json.passkeys[0].lastUsedAt === null, "listed, never used yet", r.json);
  r = await api("/api/me/passkeys", { jar: await prime({}) });
  ok(r.status === 401, "a visitor cannot list");
  const o3 = await regOptions(A);
  ok(o3.json.publicKey.excludeCredentials.length === 1 && o3.json.publicKey.excludeCredentials[0].id === b64u(phoneA.credId), "the same phone is excluded next time");

  section("Registration is checked");
  const fresh = () => new SoftAuth({ alg: -7 });
  x = await registerWith(A, fresh(), { reg: { origin: "https://evil.example" } });
  ok(x.r.status === 400 && x.r.json.code === "passkey_origin", "wrong website refused", x.r.json);
  x = await registerWith(A, fresh(), { reg: { rpId: "evil.example" } });
  ok(x.r.status === 400 && x.r.json.code === "passkey_origin", "made for another site refused", x.r.json);
  x = await registerWith(A, fresh(), { reg: { uv: false } });
  ok(x.r.status === 400 && x.r.json.code === "passkey_uv", "no Face ID / fingerprint check refused", x.r.json);
  x = await registerWith(A, fresh(), { reg: { challenge: b64u(crypto.randomBytes(32)) } });
  ok(x.r.status === 400 && x.r.json.code === "passkey_challenge", "wrong challenge refused", x.r.json);
  x = await registerWith(A, fresh(), { challengeId: "does-not-exist" });
  ok(x.r.status === 400, "unknown challenge id refused", x.r.json);
  // one use only
  const oo = await regOptions(A);
  const goodCred = fresh().register({ challenge: oo.json.publicKey.challenge, origin: ORIGIN, rpId: RP });
  ok((await api("/api/me/passkeys", { method: "POST", jar: A.jar, body: { challengeId: oo.json.challengeId, credential: goodCred } })).status === 201, "a good one goes through");
  r = await api("/api/me/passkeys", { method: "POST", jar: A.jar, body: { challengeId: oo.json.challengeId, credential: goodCred } });
  ok(r.status === 400, "the same challenge cannot be used twice", r.json);
  // another member's challenge
  const ob = await regOptions(B);
  const credForB = fresh().register({ challenge: ob.json.publicKey.challenge, origin: ORIGIN, rpId: RP });
  r = await api("/api/me/passkeys", { method: "POST", jar: A.jar, body: { challengeId: ob.json.challengeId, credential: credForB } });
  ok(r.status === 400, "a challenge issued to someone else cannot be used", r.json);
  // a login challenge cannot register
  const lo = await loginOptions();
  r = await api("/api/me/passkeys", { method: "POST", jar: A.jar, body: { challengeId: lo.json.challengeId, credential: fresh().register({ challenge: lo.json.publicKey.challenge, origin: ORIGIN, rpId: RP }) } });
  ok(r.status === 400, "a sign-in challenge cannot be used to register", r.json);
  // the same credential id twice
  x = await registerWith(B, phoneA);
  ok(x.r.status === 409 && x.r.json.code === "passkey_exists", "the same passkey cannot be added to another member", x.r.json);
  r = await api("/api/me/passkeys", { method: "POST", jar: A.jar, body: { challengeId: (await regOptions(A)).json.challengeId, credential: { id: "x", response: {} } } });
  ok(r.status === 400, "an incomplete answer is refused", r.json);

  section("Signing in");
  const before = await api("/api/me/passkeys", { jar: A.jar });
  let L = await loginWith(phoneA);
  ok(L.opt.status === 200 && L.opt.json.publicKey.rpId === RP && L.opt.json.publicKey.userVerification === "required" && !L.opt.json.publicKey.allowCredentials, "options name no account", L.opt.json);
  ok(L.r.status === 200 && L.r.json.member.membershipNumber === A.mem && L.r.json.member.hasPasskey === true, "signed in as the right member", L.r.json);
  ok(!JSON.stringify(L.r.json).match(/passkeys|passkeyUserId|publicKeyJwk|passwordHash/), "the member record does not carry keys", Object.keys(L.r.json.member));
  r = await api("/api/me/passkeys", { jar: L.jar });
  ok(r.status === 200 && r.json.passkeys.find((k) => k.id === b64u(phoneA.credId)).lastUsedAt, "the new session works and the passkey shows when it was last used", r.json);
  L = await loginWith(phoneA);
  ok(L.r.status === 200, "second sign-in (counter goes up)", L.r.json);
  const replay = await api("/api/auth/passkey-login", { method: "POST", jar: await prime({}), body: { challengeId: L.opt.json.challengeId, credential: L.cred } });
  ok(replay.status === 401, "replaying a recorded sign-in fails", replay.json);
  let bad = await loginWith(phoneA, { challengeId: "nope" });
  ok(bad.r.status === 401 && bad.r.json.code === "passkey_failed", "unknown challenge refused", bad.r.json);
  bad = await loginWith(phoneA, { assert: { signWith: new SoftAuth({ alg: -7 }).kp } });
  ok(bad.r.status === 401 && bad.r.json.code === "passkey_signature", "signed with a different key refused", bad.r.json);
  bad = await loginWith(phoneA, { assert: { origin: "https://evil.example" } });
  ok(bad.r.status === 401 && bad.r.json.code === "passkey_origin", "wrong website refused", bad.r.json);
  bad = await loginWith(phoneA, { assert: { uv: false } });
  ok(bad.r.status === 401 && bad.r.json.code === "passkey_uv", "not unlocked with Face ID / fingerprint refused", bad.r.json);
  bad = await loginWith(phoneA, { assert: { count: 1 } });
  ok(bad.r.status === 401 && bad.r.json.code === "passkey_clone", "a counter that did not go up is treated as a copy", bad.r.json);
  const stranger = new SoftAuth({ alg: -7 });
  bad = await loginWith(stranger);
  ok(bad.r.status === 401 && bad.r.json.code === "passkey_unknown", "a passkey nobody registered refused", bad.r.json);
  const sess = await api("/api/me/passkeys", { jar: bad.jar });
  ok(sess.status === 401, "a refused attempt leaves no session");
  const right = Buffer.from(o.json.publicKey.user.id, "base64url");
  L = await loginWith(phoneA, { assert: { userHandle: crypto.randomBytes(32) } });
  ok(L.r.status === 401, "a device that names a different account is refused", L.r.json);
  L = await loginWith(phoneA, { assert: { userHandle: right } });
  ok(L.r.status === 200, "a matching user handle is fine", L.r.json);
  r = await api("/api/auth/login", { method: "POST", jar: await prime({}), body: { membershipNumber: A.mem, password: "abc12345" } });
  ok(r.status === 200, "the password still works beside it");

  section("Other kinds of passkey");
  const phoneB = new SoftAuth({ alg: -257, counter: false });
  x = await registerWith(B, phoneB, { name: "Windows laptop" });
  ok(x.r.status === 201, "RS256 (Windows Hello) registers", x.r.json);
  L = await loginWith(phoneB);
  ok(L.r.status === 200 && L.r.json.member.membershipNumber === B.mem, "RS256 signs in", L.r.json);
  L = await loginWith(phoneB);
  ok(L.r.status === 200, "a synced passkey that always reports 0 signs in again and again", L.r.json);
  const key3 = new SoftAuth({ alg: -8 });
  x = await registerWith(B, key3, { name: "Security key" });
  ok(x.r.status === 201 && x.r.json.passkeys.length === 2, "EdDSA key registers as a second passkey", x.r.json);
  L = await loginWith(key3);
  ok(L.r.status === 200, "EdDSA signs in", L.r.json);
  x = await registerWith(B, new SoftAuth({ alg: -35 }), { reg: { algOverride: -35 } });
  ok(x.r.status === 400 && x.r.json.code === "passkey_alg", "an unsupported algorithm is refused", x.r.json);
  r = await api("/api/me/passkeys", { jar: B.jar });
  ok(r.json.passkeys.map((k) => k.name).sort().join() === "Security key,Windows laptop", "names kept", r.json);
  x = await registerWith(B, fresh(), { name: "x".repeat(100) });
  ok(x.r.status === 201 && x.r.json.passkeys.find((k) => k.name.length === 40), "long names are cut to 40 characters");

  section("Removing");
  const idA = b64u(phoneA.credId);
  r = await api("/api/me/passkeys/" + encodeURIComponent(idA), { method: "DELETE", jar: B.jar });
  ok(r.status === 404, "another member cannot remove it", r.json);
  r = await api("/api/me/passkeys/" + encodeURIComponent(idA), { method: "DELETE", jar: await prime({}) });
  ok(r.status === 401, "a visitor cannot remove it");
  r = await api("/api/me/passkeys/" + encodeURIComponent(idA), { method: "DELETE", jar: A.jar });
  ok(r.status === 200 && !r.json.passkeys.some((k) => k.id === idA), "the owner removes it", r.json);
  L = await loginWith(phoneA);
  ok(L.r.status === 401 && L.r.json.code === "passkey_unknown", "a removed passkey no longer signs in", L.r.json);
  r = await api("/api/me/passkeys/" + encodeURIComponent(idA), { method: "DELETE", jar: A.jar });
  ok(r.status === 404, "removing twice is a 404");

  section("Limit of ten");
  const C = await mk("C", 3);
  for (let i = 0; i < 10; i++) ok((await registerWith(C, new SoftAuth({ alg: -7 }))).r.status === 201, "passkey " + (i + 1));
  r = await regOptions(C);
  ok(r.status === 409, "the eleventh is stopped at the options step", r.json);

  section("Account states");
  const D = await mk("D", 4);
  const phoneD = new SoftAuth({ alg: -7 });
  ok((await registerWith(D, phoneD)).r.status === 201, "D registers");
  r = await api("/api/admin/members/bulk", { method: "POST", jar: admin, body: { action: "archive", membershipNumbers: [D.mem] } });
  ok(r.status === 200, "admin archives D");
  L = await loginWith(phoneD);
  ok(L.r.status === 403, "an archived member cannot sign in with a passkey", L.r.json);
  r = await api("/api/admin/members/bulk", { method: "POST", jar: admin, body: { action: "restore", membershipNumbers: [D.mem] } });
  ok(r.status === 200, "admin restores D");
  L = await loginWith(phoneD);
  ok(L.r.status === 200, "and D signs in again", L.r.json);
  r = await api("/api/admin/members/" + encodeURIComponent(D.mem) + "/send-credentials", { method: "POST", jar: admin, body: { replaceExisting: true } });
  ok(r.status === 200, "committee issues a temporary password");
  L = await loginWith(phoneD);
  ok(L.r.status === 200 && L.r.json.member.mustChangePassword === true, "passkey sign-in still shows the 'choose a new password' flag", L.r.json.member && L.r.json.member.mustChangePassword);

  section("Activity log");
  r = await api("/api/admin/activity-log?limit=300", { jar: admin });
  const acts = JSON.stringify(r.json || {});
  ok(/member\.passkey_added/.test(acts) && /member\.passkey_removed/.test(acts) && /passkey/.test(acts), "adding, removing and signing in are logged");

  section("Limits (run last)");
  const lim = await prime({});
  let locked = false;
  for (let i = 0; i < 30 && !locked; i++) {
    const op = await api("/api/auth/passkey-options", { method: "POST", jar: lim, body: {} });
    if (op.status === 429) { locked = true; break; }
    const cr = new SoftAuth({ alg: -7 }).assert({ challenge: op.json.publicKey.challenge, origin: ORIGIN, rpId: RP });
    locked = (await api("/api/auth/passkey-login", { method: "POST", jar: lim, body: { challengeId: op.json.challengeId, credential: cr } })).status === 429;
  }
  ok(locked, "guessing with passkeys runs into the same sign-in lockout as wrong passwords");

  ok(serverErrors.length === 0, "no server errors", serverErrors);
  console.log(`\nPASSED ${pass}  FAILED ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
