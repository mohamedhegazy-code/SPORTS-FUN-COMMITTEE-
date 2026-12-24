"use strict";
// Login with the mobile number OR the membership number, server side.
// Usage (fresh server, empty data dir): BASE_URL=http://localhost:3951 node loadtest/login_phone_e2e.js
const BASE = process.env.BASE_URL || "http://localhost:3951";
const ADMIN_USER = process.env.ADMIN_USER || "e2eadmin";
const ADMIN_PASS = process.env.ADMIN_PASS || "E2ETest!2026xyz";
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) pass++; else { fail++; console.log("FAIL:", l, x === undefined ? "" : JSON.stringify(x).slice(0, 500)); } };
const section = (s) => console.log("\n=== " + s + " ===");
const serverErrors = [];
function applySetCookies(jar, res) {
  const sc = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const raw of sc) { const [pair] = raw.split(";"); const i = pair.indexOf("="); if (i > 0) jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim(); }
}
async function api(path, { method = "GET", body, jar = {}, ip } = {}) {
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
  const signup = async (club, name, phone, type, password) => api("/api/auth/signup", { method: "POST", jar: await prime({}), body: Object.assign({ membershipNumber: club, name, password: password || "abc12345", phone, agreeTerms: true, recoveryPin: "Secret#1x", memberType: type, birthDate: "1985-03-10" }, type === "follower" ? { relationshipToMain: "Spouse" } : {}) });
  const login = async (user, password, loginId) => { const jar = await prime({}); const r = await api("/api/auth/login", { method: "POST", jar, body: loginId ? { membershipNumber: user, password, loginId } : { membershipNumber: user, password } }); r.jar = jar; return r; };
  const me = async (jar) => api("/api/me/passkeys", { jar });

  const PH_A = "01033" + tail;      // one account only
  const PH_FAM = "01044" + tail;    // main + 2 followers
  const H1 = "LPA" + stamp, H2 = "LPB" + stamp;
  ok((await signup(H1, "Single Phone Member", PH_A, "main")).status === 201, "single-account member signs up");
  ok((await signup(H2, "Family Main Person", PH_FAM, "main", "mainpass1")).status === 201, "family main signs up");
  let r = await signup(H2, "Family Wife Person", PH_FAM, "follower", "wifepass1");
  ok(r.status === 201 && r.json.assignedLoginId === H2 + "-2", "follower 1", r.json);
  r = await signup(H2, "Family Kid Person", PH_FAM, "follower", "wifepass1");
  ok(r.status === 201 && r.json.assignedLoginId === H2 + "-3", "follower 2 (same password as follower 1)", r.json);

  section("Membership number still works exactly as before");
  r = await login(H1, "abc12345");
  ok(r.status === 200 && r.json.member && r.json.member.membershipNumber === H1, "login by membership number", r.json);
  ok((await me(r.jar)).status === 200, "session is real");
  r = await login(H1, "wrong-password");
  ok(r.status === 401 && /Incorrect/.test(r.json.error), "wrong password refused", r.json);
  r = await login(H2 + "-2", "wifepass1");
  ok(r.status === 200 && r.json.member.membershipNumber === H2 + "-2", "follower can use own login id", r.json);

  section("Mobile number, one account");
  for (const form of [PH_A, "+2" + PH_A, "002" + PH_A, PH_A.slice(0, 4) + " " + PH_A.slice(4)]) {
    r = await login(form, "abc12345");
    ok(r.status === 200 && r.json.member && r.json.member.membershipNumber === H1, "mobile in format '" + form + "' logs in", r.json);
  }
  r = await login(PH_A, "nope");
  ok(r.status === 401 && r.json.error === "Incorrect mobile number, membership number or password", "wrong password by mobile refused with the generic message", r.json);
  r = await login("01099" + tail, "abc12345");
  ok(r.status === 401 && r.json.error === "Incorrect mobile number, membership number or password", "unknown mobile gives the SAME message", r.json);
  ok(!r.json.choose, "no account list for an unknown number");

  section("Mobile number shared by a household");
  r = await login(PH_FAM, "mainpass1");
  ok(r.status === 200 && r.json.member && r.json.member.membershipNumber === H2, "only the main's password fits -> logs in as main directly", r.json);
  r = await login(PH_FAM, "wifepass1");
  ok(r.status === 200 && !r.json.member && Array.isArray(r.json.choose) && r.json.choose.length === 2, "two accounts fit this password -> a pick-list, no session yet", r.json);
  ok((await me(r.jar)).status === 401, "no session was created at the pick-list step");
  const pick = r.json.choose || [];
  ok(pick.every((a) => a.name && /\*\*\*/.test(a.name) && a.loginId && !a.passwordHash), "list shows masked names and login ids only", pick);
  ok(JSON.stringify(pick).indexOf("Wife Person") < 0 && JSON.stringify(pick).indexOf("Kid Person") < 0, "surnames are masked", pick);
  r = await login(PH_FAM, "wifepass1", H2 + "-3");
  ok(r.status === 200 && r.json.member && r.json.member.membershipNumber === H2 + "-3", "second step with the chosen login id logs that person in", r.json);
  ok((await me(r.jar)).status === 200, "session works after choosing");
  r = await login(PH_FAM, "wifepass1", H2);
  ok(r.status === 401, "choosing an account whose password does not fit is refused", r.json);
  r = await login(PH_FAM, "mainpass1", H2 + "-2");
  ok(r.status === 200 && r.json.member.membershipNumber === H2, "a chosen id that is not among the matches is ignored when only one matches", r.json);
  r = await login(PH_FAM, "wrongwrong");
  ok(r.status === 401 && !r.json.choose, "wrong password never shows the list", r.json);
  r = await login(H2, "wifepass1", H2 + "-2");
  ok(r.status === 401, "loginId has no power on a direct membership-number login with a wrong password", r.json);

  section("Archived accounts, activity log, side effects");
  const logs = await api("/api/admin/activity?limit=200", { jar: admin });
  const txt = JSON.stringify(logs.json || {});
  ok(logs.status !== 200 || /mobile number/.test(txt), "activity log notes logins made with a mobile number", logs.status);
  r = await login("+2" + PH_A, "abc12345");
  ok(r.status === 200 && r.json.member.mustChangePassword !== true, "plain login flags are unchanged", r.json.member && r.json.member.mustChangePassword);

  section("Lockout still applies to the mobile route");
  let last;
  for (let i = 0; i < 16; i++) last = await login("01077" + String(1000000 + i).slice(-6), "guess" + i);
  ok(last.status === 429, "repeated wrong guesses by mobile hit the per-device lockout", last.status);

  ok(serverErrors.length === 0, "no 5xx", serverErrors.slice(0, 5));
  console.log(`\nPASSED ${pass}  FAILED ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
