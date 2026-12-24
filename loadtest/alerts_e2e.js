"use strict";
// "Alert from members": committee email / SMS alerts, grouping, switches, log. Server side.
// Needs a server started with ALERT_MAIL_DRIVER=test ALERT_SMS_DRIVER=test ALERT_GROUP_MS=8000 (rs.sh / run_all.sh do).
// Usage: BASE_URL=http://localhost:3951 node loadtest/alerts_e2e.js
const BASE = process.env.BASE_URL || "http://localhost:3951";
const ADMIN_USER = process.env.ADMIN_USER || "e2eadmin";
const ADMIN_PASS = process.env.ADMIN_PASS || "E2ETest!2026xyz";
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) pass++; else { fail++; console.log("FAIL:", l, x === undefined ? "" : JSON.stringify(x).slice(0, 500)); } };
const section = (s) => console.log("\n=== " + s + " ===");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
  const A = await prime({});
  ok((await api("/api/auth/staff-login", { method: "POST", jar: A, body: { username: ADMIN_USER, password: ADMIN_PASS } })).status === 200, "admin A login");
  const outbox = async () => (await api("/api/admin/alerts/test-outbox", { jar: A })).json.outbox;
  const alerts = async (jar) => (await api("/api/admin/alerts", { jar: jar || A })).json;
  const newMember = async (i) => {
    const club = `ALM${stamp}${i}`, phone = `0108${i}${tail}`.slice(0, 11);
    const su = await api("/api/auth/signup", { method: "POST", jar: await prime({}), body: { membershipNumber: club, name: `Alert Member Number${i}`, password: "abc12345", phone, agreeTerms: true, recoveryPin: "Secret#1x", memberType: "main", birthDate: "1990-01-01" } });
    return { club, phone, status: su.status };
  };
  const askReset = async (m) => api("/api/auth/forgot-request", { method: "POST", jar: await prime({}), body: { phone: m.phone, membershipNumber: m.club, memberType: "main" } });

  section("Access and defaults");
  ok((await api("/api/admin/alerts", { jar: await prime({}) })).status === 401, "anonymous visitors cannot read alerts");
  let s = await alerts();
  ok(s.channels.email.configured && s.channels.email.enabled && s.channels.sms.configured, "both channels ready (test drivers)", s.channels);
  ok(s.mine.alertEmail === "" && !s.mine.alertEmailOn && !s.mine.alertSmsOn && s.open === 0, "nothing set yet", s);
  ok(s.canConfigure === true && s.groupMinutes > 0, "full admin can configure; window reported", s.groupMinutes);

  section("My settings: validation and saving");
  const put = (jar, body) => api("/api/admin/alerts/me", { method: "PUT", jar, body });
  ok((await put(A, { alertEmail: "not-an-email" })).status === 400, "bad email refused");
  ok((await put(A, { alertPhone: "12" })).status === 400, "bad mobile refused");
  ok((await put(A, { alertEmailOn: true })).status === 400, "email alerts need an address");
  ok((await put(A, { alertSmsOn: true })).status === 400, "SMS alerts need a number");
  let r = await put(A, { alertEmail: " committee.a@example.com ", alertPhone: "+20 10 1234 5678", alertEmailOn: true, alertSmsOn: true });
  ok(r.status === 200 && r.json.mine.alertEmail === "committee.a@example.com" && r.json.mine.alertPhone === "+201012345678", "saved and tidied", r.json);

  section("A second committee member");
  const sc = await api("/api/staff/accounts", { method: "POST", jar: A, body: { username: "alertb" + tail, password: "Str0ng!Pass" + tail, name: "Committee B", role: "admin" } });
  ok(sc.status === 201, "second admin created", sc.json);
  const B = await prime({});
  const lb = await api("/api/auth/staff-login", { method: "POST", jar: B, body: { username: "alertb" + tail, password: "Str0ng!Pass" + tail } });
  ok(lb.status === 200, "B signs in", lb.json);
  ok((await alerts(B)).mine.alertEmail === "", "B starts with nothing (settings are per person)");
  r = await put(B, { alertEmail: "committee.b@example.com", alertEmailOn: true });
  ok(r.status === 200, "B opts in to email only", r.json);

  section("First request: immediate alert, no personal details");
  const m1 = await newMember(1);
  ok(m1.status === 201, "member 1 signs up");
  // sign everyone up first, so the timing below is not at the mercy of slow password hashing on a busy machine
  const m2 = await newMember(2), m3 = await newMember(3), m4 = await newMember(4), m5 = await newMember(5);
  const W = Math.round((await alerts()).groupMinutes * 60000);
  ok(W >= 4000, "the grouping window is long enough for this test", W);
  const before = (await outbox()).length;
  const t1 = Date.now();
  r = await askReset(m1);
  ok(r.status === 200 && r.json.already === false, "member 1 asks the committee for a new password", r.json);
  await sleep(1200);
  let ob = (await outbox()).slice(before);
  const mailA = ob.find((x) => x.channel === "email" && x.to === "committee.a@example.com");
  const mailB = ob.find((x) => x.channel === "email" && x.to === "committee.b@example.com");
  const smsA = ob.find((x) => x.channel === "sms" && x.to === "+201012345678");
  ok(mailA && mailB && smsA && ob.length === 3, "A gets email + SMS, B gets email only, nobody else", ob.map((x) => x.channel + ":" + x.to));
  ok(mailA && /1 new password request/.test(mailA.subject), "subject names the count", mailA && mailA.subject);
  const everything = JSON.stringify(ob);
  ok(!/Alert Member|abc12345/i.test(everything) && !everything.includes(m1.phone) && !everything.includes(m1.club), "no name, number, login id or password in any message");
  ok(smsA && smsA.text.length < 160, "SMS fits in one message", smsA && smsA.text.length);
  ok(mailA && /Alert from members/.test(mailA.text) && /[\u0600-\u06FF]/.test(mailA.text), "email says where to look, in English and Arabic");
  s = await alerts();
  ok(s.open === 1 && s.waiting === 0, "one open request, none waiting to be announced", { open: s.open, waiting: s.waiting });
  ok(s.log.length === 3 && s.log.every((x) => x.status === "sent") && s.log.every((x) => !x.to.includes("committee.a@")), "log has 3 sent entries with masked addresses", s.log);
  const dupAsk = await askReset(m1);
  ok(dupAsk.json.already === true, "same member asking again is not a new request");
  await sleep(500);
  ok((await outbox()).length === before + 3, "and sends nothing more");

  section("Grouping: requests inside the window become one message");
  const mark = (await outbox()).length;
  await askReset(m2); await askReset(m3); await askReset(m4);
  await sleep(800);
  ok((await outbox()).length === mark, "nothing sent yet - they are waiting for the window", (await outbox()).length - mark);
  s = await alerts();
  ok(s.waiting === 3 && s.open === 4, "three requests waiting, four open", { waiting: s.waiting, open: s.open });
  ok(Date.now() - t1 < W - 1500, "(the three requests arrived well inside the window)", Date.now() - t1);
  await sleep(Math.max(0, t1 + W + 2200 - Date.now()));
  ob = (await outbox()).slice(mark);
  ok(ob.length === 3, "after the window exactly one message per recipient/channel", ob.map((x) => x.channel + ":" + x.to));
  ok(ob.every((x) => /3 new password requests/.test(x.subject || x.text)), "and it says 3", ob.map((x) => x.subject || x.text));
  ok((await alerts()).waiting === 0, "nothing waiting afterwards");

  section("Channel switch and opting out");
  r = await api("/api/admin/alerts/settings", { method: "PUT", jar: A, body: { smsEnabled: false } });
  ok(r.status === 200 && r.json.smsEnabled === false, "administrator pauses SMS");
  r = await put(B, { alertEmail: "committee.b@example.com", alertEmailOn: false });
  ok(r.status === 200, "B switches their email alerts off");
  await sleep(W + 400); // let the window pass so the next request is sent at once
  const mark2 = (await outbox()).length;
  await askReset(m5);
  await sleep(1200);
  ob = (await outbox()).slice(mark2);
  ok(ob.length === 1 && ob[0].channel === "email" && ob[0].to === "committee.a@example.com", "only A's email goes out (SMS paused, B opted out)", ob.map((x) => x.channel + ":" + x.to));

  section("Test button and the log");
  const mark3 = (await outbox()).length;
  r = await api("/api/admin/alerts/test", { method: "POST", jar: B, body: {} });
  ok(r.status === 200 && r.json.results.email && r.json.results.email.ok === true, "test email goes to B's own address even with alerts off", r.json);
  ob = (await outbox()).slice(mark3);
  ok(ob.length === 1 && ob[0].to === "committee.b@example.com" && /test/i.test(ob[0].subject), "exactly one test email, to B", ob);
  const nob = await prime({});
  await api("/api/auth/staff-login", { method: "POST", jar: nob, body: { username: ADMIN_USER, password: ADMIN_PASS } });
  r = await put(nob, { alertEmail: "", alertPhone: "", alertEmailOn: false, alertSmsOn: false });
  r = await api("/api/admin/alerts/test", { method: "POST", jar: nob, body: {} });
  ok(r.status === 400, "test with nothing saved is refused with a clear message", r.json);
  s = await alerts();
  ok(s.log.some((x) => x.kind === "test" && x.status === "sent"), "test shows in the log");
  ok(s.log.length >= 5 && s.log[0].id > s.log[s.log.length - 1].id, "log lists newest first");

  section("Requests stay on the page whatever happens to messages");
  const reqs = await api("/api/admin/reset-requests", { jar: A });
  ok(reqs.status === 200 && reqs.json.open.length === 5, "all 5 requests are listed for the committee", reqs.json.open.length);
  ok((await api("/api/admin/reset-requests/" + reqs.json.open[0].id + "/dismiss", { method: "POST", jar: A, body: {} })).status === 200, "dismissing works as before");
  ok((await alerts()).open === 4, "open count follows");

  ok(serverErrors.length === 0, "no 5xx", serverErrors.slice(0, 5));
  console.log(`\nPASSED ${pass}  FAILED ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
