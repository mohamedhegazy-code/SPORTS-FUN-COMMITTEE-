"use strict";
// "Forgot password" by mobile number + duplicate sign-up block, server side.
// Usage (fresh server, empty data dir): BASE_URL=http://localhost:3951 node loadtest/forgot_e2e.js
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
  const suBody = (club, name, phone, type, extra) => Object.assign({ membershipNumber: club, name, password: "abc12345", phone, agreeTerms: true, recoveryPin: "Secret#1x", memberType: type, birthDate: "1985-03-10" }, type === "follower" ? { relationshipToMain: "Spouse" } : {}, extra || {});
  const signup = async (club, name, phone, type, extra) => api("/api/auth/signup", { method: "POST", jar: await prime({}), body: suBody(club, name, phone, type, extra) });
  const allIds = async () => (await api("/api/admin/members", { jar: admin })).json.map((m) => m.membershipNumber);
  const PH = "01011" + String(Date.now()).slice(-6); // shared family number
  const PH2 = "01022" + String(Date.now()).slice(-6);

  section("Household set-up: main + follower on one number");
  const H1 = "FGA" + stamp;
  let r = await signup(H1, "Ahmed Hassan Ali", PH, "main");
  ok(r.status === 201 && !r.json.assignedLoginId, "main signs up", r.json);
  r = await signup(H1, "Sara Mostafa Ahmed", PH, "follower");
  ok(r.status === 201 && r.json.assignedLoginId === H1 + "-2", "follower on the same number gets H-2", r.json);
  r = await signup(H1, "Omar Ahmed Hassan", PH2, "follower");
  ok(r.status === 201 && r.json.assignedLoginId === H1 + "-3", "second follower on a different number gets H-3", r.json);
  const idsBefore = (await allIds()).filter((x) => x.startsWith(H1));
  ok(idsBefore.length === 3, "three accounts in the household", idsBefore);

  section("Find by mobile number and membership type");
  const anon = await prime({});
  const find = (phone, memberType) => api("/api/auth/forgot-find", { method: "POST", jar: anon, body: memberType ? { phone, memberType } : { phone } });
  r = await find("123", "main");
  ok(r.status === 400, "too-short number refused", r.json);
  r = await find(PH);
  ok(r.status === 400 && /main member or a sub member/.test(r.json.error), "membership type is required", r.json);
  r = await find(PH, "other");
  ok(r.status === 400, "unknown membership type refused", r.json);
  r = await find(PH, "main");
  ok(r.status === 200 && r.json.accounts.length === 1 && r.json.accounts[0].loginId === H1 && r.json.accounts[0].memberType === "main", "main member found on the shared number", r.json);
  ok(r.json.accounts[0].name === "Ahmed H*** A***", "name is masked", r.json.accounts[0].name);
  r = await find(PH, "follower");
  ok(r.status === 200 && r.json.accounts.length === 1 && r.json.accounts[0].loginId === H1 + "-2" && r.json.accounts[0].memberType === "follower", "sub member found on the same number", r.json);
  ok(r.json.accounts[0].name === "Sara M*** A***" && r.json.accounts[0].relationshipToMain === "Spouse", "sub member's masked name and relationship", r.json.accounts[0]);
  ok(!JSON.stringify(r.json).match(/passwordHash|phone|birth/i), "nothing sensitive in the answer", Object.keys(r.json.accounts[0]));
  for (const variant of ["+20" + PH.slice(1), "0020" + PH.slice(1), PH.slice(0, 4) + " " + PH.slice(4, 7) + "-" + PH.slice(7), " " + PH + " "]) {
    r = await find(variant, "main");
    ok(r.status === 200 && r.json.accounts.length === 1 && r.json.accounts[0].loginId === H1, "format variant finds the main member: " + variant, r.json);
  }
  r = await find(PH2, "follower");
  ok(r.status === 200 && r.json.accounts.length === 1 && r.json.accounts[0].loginId === H1 + "-3", "sub member alone on another number", r.json);
  r = await find(PH2, "main");
  ok(r.status === 200 && r.json.accounts.length === 0 && r.json.wrongType === true && r.json.notActivated === false, "wrong type on a number -> empty, flagged as wrong type", r.json);
  r = await find("01099999999", "main");
  ok(r.status === 200 && r.json.accounts.length === 0 && r.json.notActivated === false && r.json.wrongType === false, "unknown number -> empty, neither flag", r.json);

  section("Profile on file but never activated");
  const PH3 = "01033" + String(Date.now()).slice(-6);
  const IMP = "FGI" + stamp;
  ok((await api("/api/admin/members", { method: "POST", jar: admin, body: { membershipNumber: IMP, name: "Imported Person", phone: PH3 } })).status === 201, "admin pre-loads a profile");
  r = await find(PH3, "main");
  ok(r.status === 200 && r.json.accounts.length === 0 && r.json.notActivated === true, "not-activated profile is reported as such", r.json);

  section("Archived members are not offered");
  const H2 = "FGB" + stamp, PH4 = "01044" + String(Date.now()).slice(-6);
  ok((await signup(H2, "Hidden Member", PH4, "main")).status === 201, "signup for archive test");
  ok((await api("/api/admin/members/bulk", { method: "POST", jar: admin, body: { action: "archive", membershipNumbers: [H2] } })).status === 200, "archive");
  r = await find(PH4, "main");
  ok(r.status === 200 && r.json.accounts.length === 0, "archived account not listed", r.json);

  section("Asking the committee");
  const ask = (phone, membershipNumber, memberType) => api("/api/auth/forgot-request", { method: "POST", jar: anon, body: { phone, membershipNumber, memberType } });
  r = await ask(PH2, H1, "main");
  ok(r.status === 404, "account does not match that number -> refused", r.json);
  r = await ask(PH, H1 + "-2", "main");
  ok(r.status === 404, "right number and account but wrong membership type -> refused", r.json);
  r = await ask(PH, H1 + "-2");
  ok(r.status === 404, "membership type missing -> refused", r.json);
  r = await ask(PH, H1 + "-2", "follower");
  ok(r.status === 200 && r.json.ok && r.json.already === false && r.json.loginId === H1 + "-2", "follower's request filed", r.json);
  r = await ask(PH, H1 + "-2", "follower");
  ok(r.status === 200 && r.json.already === true, "second click does not create a duplicate request", r.json);
  r = await find(PH, "follower");
  ok(r.json.accounts[0].requested === true, "the list marks that the account already asked", r.json.accounts);
  r = await find(PH, "main");
  ok(r.json.accounts[0].requested === false, "the main member has not asked", r.json.accounts);
  r = await ask(PH, H1, "main");
  ok(r.status === 200 && r.json.already === false, "main's own request filed too", r.json);

  section("Committee queue");
  r = await api("/api/admin/reset-requests", { jar: anon });
  ok(r.status === 401 || r.status === 403, "visitor cannot read the queue", r.status);
  const memberJar = await prime({});
  ok((await api("/api/auth/login", { method: "POST", jar: memberJar, body: { membershipNumber: H1 + "-3", password: "abc12345" } })).status === 200, "a member signs in");
  r = await api("/api/admin/reset-requests", { jar: memberJar });
  ok(r.status === 401 || r.status === 403, "member cannot read the queue", r.status);
  r = await api("/api/admin/reset-requests", { jar: admin });
  ok(r.status === 200 && r.json.open.length === 2, "admin sees two open requests", r.json);
  const sara = r.json.open.find((q) => q.membershipNumber === H1 + "-2");
  ok(sara && sara.name === "Sara Mostafa Ahmed" && sara.memberType === "follower" && sara.relationshipToMain === "Spouse" && sara.phone === PH, "request shows full name, type, relationship and phone to the committee", sara);

  section("Sending a new password closes the request");
  r = await api("/api/admin/members/" + encodeURIComponent(H1 + "-2") + "/send-credentials", { method: "POST", jar: admin, body: { replaceExisting: true } });
  ok(r.status === 200 && r.json.tempPassword && r.json.phone === PH, "temporary password issued", Object.keys(r.json || {}));
  const temp = r.json.tempPassword;
  r = await api("/api/admin/reset-requests", { jar: admin });
  ok(r.json.open.length === 1 && r.json.open[0].membershipNumber === H1, "that request left the open list", r.json.open);
  const done = r.json.recent.find((q) => q.membershipNumber === H1 + "-2");
  ok(done && done.status === "done" && done.resolution === "credentials_issued" && done.resolvedBy === ADMIN_USER, "recorded as done by the admin", done);
  let jar = await prime({});
  r = await api("/api/auth/login", { method: "POST", jar, body: { membershipNumber: H1 + "-2", password: "abc12345" } });
  ok(r.status === 401, "old password no longer works", r.status);
  r = await api("/api/auth/login", { method: "POST", jar, body: { membershipNumber: H1 + "-2", password: temp } });
  ok(r.status === 200 && r.json.member.mustChangePassword === true, "temporary password works and forces a change", r.json.member && r.json.member.mustChangePassword);
  r = await find(PH, "follower");
  ok(r.json.accounts[0].requested === false, "after sending, the account can ask again later", r.json.accounts);

  section("Old reset route also closes a request");
  r = await api("/api/staff/members/" + encodeURIComponent(H1) + "/reset-password", { method: "POST", jar: admin, body: { newPassword: "Reset-Pass-1" } });
  ok(r.status === 200, "admin sets a password the old way", r.json);
  r = await api("/api/admin/reset-requests", { jar: admin });
  ok(r.json.open.length === 0 && r.json.recent.find((q) => q.membershipNumber === H1 && q.resolution === "password_reset"), "request closed by the old route", r.json);

  section("Dismiss");
  ok((await ask(PH2, H1 + "-3", "follower")).json.already === false, "new request");
  r = await api("/api/admin/reset-requests", { jar: admin });
  const q = r.json.open[0];
  r = await api("/api/admin/reset-requests/" + q.id + "/dismiss", { method: "POST", jar: memberJar, body: {} });
  ok(r.status === 401 || r.status === 403, "member cannot dismiss", r.status);
  r = await api("/api/admin/reset-requests/" + q.id + "/dismiss", { method: "POST", jar: admin, body: {} });
  ok(r.status === 200, "admin dismisses", r.json);
  r = await api("/api/admin/reset-requests/" + q.id + "/dismiss", { method: "POST", jar: admin, body: {} });
  ok(r.status === 409, "dismissing twice refused", r.json);
  r = await api("/api/admin/reset-requests/999999/dismiss", { method: "POST", jar: admin, body: {} });
  ok(r.status === 404, "unknown request id", r.json);
  r = await api("/api/admin/reset-requests", { jar: admin });
  ok(r.json.open.length === 0 && r.json.recent.some((x) => x.id === q.id && x.status === "dismissed"), "dismissed one moves to recent", r.json);

  section("Activity log");
  r = await api("/api/admin/activity-log?limit=200", { jar: admin });
  const acts = JSON.stringify(r.json || {});
  ok(/member\.password_reset_requested/.test(acts) && /member\.password_request_dismissed/.test(acts), "requests and dismissals are in the activity log");

  section("Duplicate sign-up is blocked");
  const D = "FGD" + stamp;
  ok((await signup(D, "Khaled Ibrahim Soliman", "01055" + String(Date.now()).slice(-6), "main")).status === 201, "first account on a new card");
  const first0Phone = () => "01077" + String(Date.now()).slice(-6);
  const countD = async () => (await allIds()).filter((x) => x === D || x.startsWith(D + "-")).length;
  ok((await countD()) === 1, "one account");
  r = await signup(D, "Khaled Ibrahim Soliman", "01066" + String(Date.now()).slice(-6), "main");
  ok(r.status === 409 && r.json.code === "already_registered" && r.json.accounts[0].loginId === D, "same name again -> already registered, points at the existing login", r.json);
  ok(r.json.accounts[0].name === "Khaled I*** S***", "hint is masked", r.json.accounts[0]);
  r = await signup(D, "soliman  KHALED ibrahim", "01077" + String(Date.now()).slice(-6), "follower");
  ok(r.status === 409 && r.json.code === "already_registered", "different case / word order / type still the same person", r.json);
  ok((await countD()) === 1, "still one account - nothing was created");
  r = await signup(D, "Khaled Ibrahim Soliman", first0Phone(), "main", { confirmDifferentPerson: true });
  ok(r.status === 409 && r.json.code === "already_registered", "the 'different person' confirmation cannot be used to get round a same-name duplicate", r.json);
  const dPhone = "01055" + String(Date.now()).slice(-6);
  r = await signup(D, "Someone Else Entirely", dPhone, "main");
  ok(r.status === 201, "a different person on a different number is not blocked (the duplicates report will flag odd cases)", r.json);
  const first = (await api("/api/admin/members", { jar: admin })).json.find((m) => m.membershipNumber === D);
  r = await signup(D, "Another Person Here", first.phone, "main");
  ok(r.status === 409 && r.json.code === "possible_duplicate" && r.json.accounts[0].loginId === D, "a second MAIN on the same card and number asks for confirmation first", r.json);
  r = await signup(D, "Another Person Here", first.phone, "main", { confirmDifferentPerson: true });
  ok(r.status === 201 && r.json.assignedLoginId, "...and goes through once they confirm they are a different person", r.json);
  r = await signup(D, "Another Person Here", first.phone, "main", { confirmDifferentPerson: true });
  ok(r.status === 409 && r.json.code === "already_registered", "confirming never overrides the same-name block", r.json);
  r = await signup(D, "Spouse Of Khaled", first.phone, "follower");
  ok(r.status === 201 && r.json.assignedLoginId, "a follower may share the main's number", r.json);
  r = await signup(D, "Child Of Khaled", first.phone, "follower");
  ok(r.status === 201 && r.json.assignedLoginId, "a second follower on the same number is fine", r.json);
  r = await signup(D, "child  of khaled", first.phone, "follower");
  ok(r.status === 409, "but the same follower again is blocked", r.json);
  // Arabic spelling variants
  const A = "FGR" + stamp;
  ok((await signup(A, "أحمد إبراهيم", "01088" + String(Date.now()).slice(-6), "main")).status === 201, "arabic name registers");
  r = await signup(A, "احمد ابراهيم", "01099" + String(Date.now()).slice(-6), "main");
  ok(r.status === 409 && r.json.code === "already_registered", "alef variants count as the same name", r.json);
  // other card, same name + phone: allowed (the duplicates report will flag it later)
  r = await signup("FGX" + stamp, "Khaled Ibrahim Soliman", first.phone, "main");
  ok(r.status === 201, "a different card number is not blocked", r.json);
  // claiming a pre-loaded profile is unaffected
  const C = "FGC" + stamp, PHC = "01012" + String(Date.now()).slice(-6);
  ok((await api("/api/admin/members", { method: "POST", jar: admin, body: { membershipNumber: C, name: "Claim Me Please", phone: PHC } })).status === 201, "admin pre-loads a profile");
  r = await signup(C, "Claim Me Please", PHC, "main");
  ok(r.status === 201 && !r.json.assignedLoginId, "claiming it works as before", r.json);
  r = await signup(C, "Claim Me Please", PHC, "main");
  ok(r.status === 409, "and a second try after claiming is blocked", r.json);

  section("Limits (run last)");
  const lim = await prime({});
  let last;
  for (let i = 0; i < 7; i++) last = await api("/api/auth/forgot-request", { method: "POST", jar: lim, body: { phone: PH2, membershipNumber: H1 + "-3", memberType: "follower" } });
  ok(last.status === 429, "too many requests from one device are stopped", last.status);
  let locked = false;
  for (let i = 0; i < 30 && !locked; i++) locked = (await api("/api/auth/forgot-find", { method: "POST", jar: lim, body: { phone: "0108" + String(1000000 + i), memberType: "main" } })).status === 429;
  ok(locked, "guessing numbers one by one runs into the sign-in lockout");

  ok(serverErrors.length === 0, "no server errors", serverErrors);
  console.log(`\nPASSED ${pass}  FAILED ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
