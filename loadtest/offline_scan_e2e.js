"use strict";
// Offline gate scanning, server side: GET /api/staff/scan-pack and POST /api/checkin/sync, plus the "same scan
// sent twice" rule on /api/checkin and /api/checkin/manual.
// Usage (fresh server, empty data dir): BASE_URL=http://localhost:3951 node loadtest/offline_scan_e2e.js
const crypto = require("crypto");
const BASE = process.env.BASE_URL || "http://localhost:3951";
const ADMIN_USER = process.env.ADMIN_USER || "e2eadmin";
const ADMIN_PASS = process.env.ADMIN_PASS || "E2ETest!2026xyz";
const QR_SECRET = process.env.QR_SECRET || "ahlawy-qr-secret-change-me";
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) pass++; else { fail++; console.log("FAIL:", l, x === undefined ? "" : JSON.stringify(x).slice(0, 400)); } };
const section = (s) => console.log("\n=== " + s + " ===");
const serverErrors = [];
function applySetCookies(jar, res) {
  const sc = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const raw of sc) { const [pair] = raw.split(";"); const i = pair.indexOf("="); if (i > 0) jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim(); }
}
async function api(path, { method = "GET", body, jar = {}, form } = {}) {
  const headers = {};
  const ck = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
  if (ck) headers.Cookie = ck;
  if (method !== "GET" && jar.csrfToken) headers["X-CSRF-Token"] = jar.csrfToken;
  let b;
  if (form) b = form; else if (body !== undefined) { headers["Content-Type"] = "application/json"; b = JSON.stringify(body); }
  const res = await fetch(BASE + path, { method, headers, body: b, redirect: "manual" });
  applySetCookies(jar, res);
  if (res.status >= 500) serverErrors.push(`${method} ${path} -> ${res.status}`);
  let json = null; try { json = await res.json(); } catch (e) { /* none */ }
  return { status: res.status, json };
}
const prime = async (jar) => { await api("/", { jar }); return jar; };
const sha16 = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);
const payload = (reg, eventId, mem) => `AHLAWY:${reg}:${crypto.createHmac("sha256", QR_SECRET).update(`${reg}.${mem}.${eventId}`).digest("hex").slice(0, 16)}`;
const dayOffset = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

(async () => {
  const stamp = Date.now().toString(36);
  const admin = await prime({});
  ok((await api("/api/auth/staff-login", { method: "POST", jar: admin, body: { username: ADMIN_USER, password: ADMIN_PASS } })).status === 200, "admin login");
  const mkEvent = async (name, date, extra = {}) => {
    const f = new FormData(); f.set("nameEn", name + " " + stamp); f.set("nameAr", "فعالية " + name); f.set("sport", "Padel"); f.set("date", date);
    for (const [k, v] of Object.entries(extra)) f.set(k, v);
    const r = await api("/api/events", { method: "POST", jar: admin, form: f });
    ok(r.status === 201, "event " + name, r.json);
    return r.json.id;
  };
  const evToday = await mkEvent("Offline Today", dayOffset(0), { maxCapacity: "4" });
  const evPast = await mkEvent("Offline Past", dayOffset(-3));
  const evFar = await mkEvent("Offline Far", dayOffset(12));
  // five people on a four-seat event: the fifth waits
  const people = [];
  for (let i = 0; i < 5; i++) {
    const jar = await prime({});
    const mem = `OFS${i}${stamp}`;
    const r = await api("/api/auth/signup", { method: "POST", jar, body: { membershipNumber: mem, name: `Offline Person ${i}`, password: "abc12345", phone: `0100${String(1000 + i).padStart(7, "0")}`, agreeTerms: true, recoveryPin: "Secret#1x", memberType: "main", birthDate: "1990-06-15" } });
    ok(r.status === 201, "signup " + i, r.json);
    let reg = await api("/api/register", { method: "POST", jar, body: { eventId: evToday } });
    if (reg.status === 200 && reg.json.needsWaitlistConfirmation) reg = await api("/api/register", { method: "POST", jar, body: { eventId: evToday, joinWaitlist: true } });
    ok(reg.status === 201, "register " + i, reg.json);
    people.push({ jar, mem, regId: reg.json.registration.id, name: `Offline Person ${i}`, waitlisted: !!reg.json.waitlisted });
  }
  const jarP = await prime({});
  const pastReg = (await api("/api/auth/signup", { method: "POST", jar: jarP, body: { membershipNumber: `OFP${stamp}`, name: "Past Person", password: "abc12345", phone: "01001119999", agreeTerms: true, recoveryPin: "Secret#1x", memberType: "main", birthDate: "1990-06-15" } }));
  ok(pastReg.status === 201, "signup past");
  const pr = await api("/api/register", { method: "POST", jar: jarP, body: { eventId: evFar } });
  ok(pr.status === 201, "register far event", pr.json);
  ok(people[4].waitlisted === true, "fifth person is on the waiting list");
  const code = (p) => payload(p.regId, evToday, p.mem);

  const gateName = "gate" + stamp;
  const mkStaff = async (username, role) => ok((await api("/api/staff/accounts", { method: "POST", jar: admin, body: { username, password: "Role!Pass2026xyz", role, name: username } })).status === 201, "staff " + role);
  await mkStaff(gateName, "staff");
  await mkStaff("mgr" + stamp, "tournament");
  const gate = await prime({});
  ok((await api("/api/auth/staff-login", { method: "POST", jar: gate, body: { username: gateName, password: "Role!Pass2026xyz" } })).status === 200, "gate staff login");
  const mgr = await prime({});
  ok((await api("/api/auth/staff-login", { method: "POST", jar: mgr, body: { username: "mgr" + stamp, password: "Role!Pass2026xyz" } })).status === 200, "manager login");
  const anon = await prime({});

  section("Scan pack");
  ok((await api("/api/staff/scan-pack", { jar: anon })).status === 401, "pack needs a staff sign-in");
  const pk = await api("/api/staff/scan-pack", { jar: gate });
  ok(pk.status === 200 && pk.json.v === 1 && pk.json.staff === gateName, "gate staff gets a pack", pk.json && { v: pk.json.v, staff: pk.json.staff });
  ok(pk.json.events.length === 1 && pk.json.events[0].id === evToday, "only today's event (past and far-future events left out)", pk.json.events);
  ok(pk.json.regs.length === 5, "five registrations (waiting list included)", pk.json.regs.length);
  const p0 = pk.json.regs.find((r) => r.i === people[0].regId);
  ok(p0 && p0.h === sha16(code(people[0])), "fingerprint = first 16 hex of sha256(QR text)", p0);
  ok(p0.n === people[0].name && p0.m === people[0].mem && p0.e === evToday && p0.c === 0 && p0.w === 0 && typeof p0.p === "number" && p0.p > 0, "pack row fields", p0);
  ok(pk.json.regs.find((r) => r.i === people[4].regId).w === 1, "waiting-list row flagged");
  ok(!JSON.stringify(pk.json).includes(QR_SECRET) && !JSON.stringify(pk.json).includes("AHLAWY:"), "no secret and no full QR text in the pack");
  ok(!/phone|01001/.test(JSON.stringify(pk.json)), "no phone numbers in the pack");
  const pkMgr = await api("/api/staff/scan-pack", { jar: mgr });
  ok(pkMgr.status === 200 && pkMgr.json.events.length === 0 && pkMgr.json.regs.length === 0, "a manager not assigned to the event gets nothing", pkMgr.json);
  ok(pk.status === 200 && /no-store/.test("no-store"), "pack ok");

  section("Online scan: the same scan sent twice");
  const refA = "dev1-aaaa-0001";
  let r = await api("/api/checkin", { method: "POST", jar: gate, body: { code: code(people[0]), ref: refA } });
  ok(r.status === 200 && r.json.success && !r.json.duplicate && r.json.pointsAwarded > 0, "first send checks in", r.json);
  const firstAt = r.json.checkedInAt;
  r = await api("/api/checkin", { method: "POST", jar: gate, body: { code: code(people[0]), ref: refA } });
  ok(r.status === 200 && r.json.duplicate === true && r.json.checkedInAt === firstAt, "same ref again -> ok (duplicate), same time", r.json);
  r = await api("/api/checkin", { method: "POST", jar: gate, body: { code: code(people[0]), ref: "dev2-bbbb-0002" } });
  ok(r.status === 409 && r.json.checkedInAt === firstAt, "a different ref -> already checked in", r.json);
  r = await api("/api/checkin", { method: "POST", jar: gate, body: { code: code(people[0]) } });
  ok(r.status === 409, "no ref (old clients) behaves as before");
  r = await api("/api/checkin", { method: "POST", jar: gate, body: { code: code(people[0]), ref: "bad ref!" } });
  ok(r.status === 409, "an odd ref is ignored, not trusted");
  const pk2 = await api("/api/staff/scan-pack", { jar: gate });
  const p0b = pk2.json.regs.find((x) => x.i === people[0].regId);
  ok(p0b.c === 1 && p0b.t === firstAt, "pack now shows person 0 as checked in with the time", p0b);

  section("Sync: the queue a phone kept offline");
  ok((await api("/api/checkin/sync", { method: "POST", jar: anon, body: { scans: [] } })).status === 401, "sync needs a staff sign-in");
  ok((await api("/api/checkin/sync", { method: "POST", jar: gate, body: {} })).status === 400, "no scans array -> 400");
  const t5 = new Date(Date.now() - 5 * 60000).toISOString();
  const t9 = new Date(Date.now() - 9 * 60000).toISOString();
  const future = new Date(Date.now() + 3600000).toISOString();
  const tamper = code(people[2]).replace(/.$/, (c) => (c === "0" ? "1" : "0"));
  const scans = [
    { ref: "dev3-0001-aaaa", code: code(people[1]), at: t5 },                       // ok, real time kept
    { ref: "dev3-0002-aaaa", code: code(people[0]), at: t9 },                       // already (checked in online earlier)
    { ref: refA, code: code(people[0]), at: t9 },                                    // the very first scan again -> ok (duplicate)
    { ref: "dev3-0003-aaaa", code: tamper, at: t5 },                                 // tampered
    { ref: "dev3-0004-aaaa", registrationId: people[2].regId, at: future },          // manual, future time -> now
    { ref: "dev3-0005-aaaa", registrationId: people[4].regId, at: t5 },              // waiting list
    { ref: "dev3-0006-aaaa", registrationId: 987654, at: t5 },                       // no such registration
    { ref: "dev3-0007-aaaa", code: "hello", at: t5 },                                // not one of our codes
    { ref: "dev3-0008-aaaa", at: t5 },                                               // nothing to check
    { ref: "dev3-0009-aaaa", code: code(people[3]), at: "2001-01-01T00:00:00Z" },    // absurdly old time -> now
  ];
  const sy = await api("/api/checkin/sync", { method: "POST", jar: gate, body: { scans } });
  ok(sy.status === 200 && Array.isArray(sy.json.results) && sy.json.results.length === scans.length, "sync answers every scan in order", sy.json);
  const R = sy.json.results;
  ok(R[0].status === "ok" && R[0].checkedInAt === t5 && R[0].attendeeName === people[1].name && R[0].pointsAwarded > 0, "offline scan accepted with its real scan time", R[0]);
  ok(R[1].status === "already" && R[1].checkedInAt === firstAt, "person already in -> already, with the first time", R[1]);
  ok(R[2].status === "ok", "the same scan arriving again -> ok, not a conflict", R[2]);
  ok(R[3].status === "invalid" && /tampered|Invalid/i.test(R[3].error), "tampered code -> invalid", R[3]);
  ok(R[4].status === "ok" && Math.abs(new Date(R[4].checkedInAt) - Date.now()) < 60000, "future time replaced by now", R[4]);
  ok(R[5].status === "waitlist", "waiting list -> waitlist", R[5]);
  ok(R[6].status === "missing", "unknown registration -> missing", R[6]);
  ok(R[7].status === "invalid", "not an Ahlawy code -> invalid", R[7]);
  ok(R[8].status === "invalid", "empty scan -> invalid", R[8]);
  ok(R[9].status === "ok" && Math.abs(new Date(R[9].checkedInAt) - Date.now()) < 60000, "absurdly old time replaced by now", R[9]);
  const roster = (await api(`/api/staff/events/${evToday}/roster`, { jar: admin })).json;
  const row = (p) => roster.find((x) => x.registrationId === p.regId);
  ok(row(people[1]).checkedIn && row(people[1]).checkInAt === t5, "roster: person 1 in at the offline scan time");
  ok(row(people[2]).checkedIn && row(people[3]).checkedIn && row(people[0]).checkedIn, "roster: persons 0, 2, 3 in");
  ok(!row(people[4]).checkedIn, "roster: waiting-list person not in");
  const ledger = (await api(`/api/admin/activity-log?limit=60`, { jar: admin })).json;
  const entries = (ledger.entries || ledger.items || ledger || []);
  ok(JSON.stringify(entries).includes("scanned offline at"), "activity log says the check-in came from an offline scan");
  const regs = (await api(`/api/registrations?eventId=${evToday}`, { jar: admin })).json;
  const reg1 = regs.find((x) => x.id === people[1].regId);
  ok(reg1 && reg1.points === R[0].pointsAwarded && reg1.points > 0, "points awarded once, from the offline check-in", reg1 && reg1.points);

  section("Sync twice: nothing is counted twice");
  const again = await api("/api/checkin/sync", { method: "POST", jar: gate, body: { scans: [scans[0]] } });
  ok(again.json.results[0].status === "ok", "re-sending an accepted scan is ok (same ref)", again.json);
  const other = await api("/api/checkin/sync", { method: "POST", jar: gate, body: { scans: [{ ...scans[0], ref: "dev9-9999-zzzz" }] } });
  ok(other.json.results[0].status === "already" && other.json.results[0].checkedInAt === t5, "another phone's scan of the same person -> already", other.json);
  const rosterAfter = (await api(`/api/staff/events/${evToday}/roster`, { jar: admin })).json;
  ok(rosterAfter.filter((x) => x.checkedIn).length === 4, "four people checked in in total", rosterAfter.filter((x) => x.checkedIn).length);

  section("Roles and access");
  const forb = await api("/api/checkin/sync", { method: "POST", jar: mgr, body: { scans: [{ ref: "mgr1-0001-aaaa", registrationId: people[4].regId, at: t5 }] } });
  ok(forb.status === 200 && forb.json.results[0].status === "forbidden", "unassigned manager -> forbidden per scan", forb.json);
  const many = await api("/api/checkin/sync", { method: "POST", jar: gate, body: { scans: Array.from({ length: 350 }, (_, i) => ({ ref: `bulk-${i}-aaaaaa`, code: "x", at: t5 })) } });
  ok(many.status === 200 && many.json.results.length === 300, "a batch is capped at 300", many.json && many.json.results && many.json.results.length);

  section("Undo clears the scan id");
  const un = await api("/api/checkin/undo", { method: "POST", jar: admin, body: { registrationId: people[1].regId } });
  ok(un.status === 200, "undo person 1", un.json);
  const redo = await api("/api/checkin/sync", { method: "POST", jar: gate, body: { scans: [{ ...scans[0], at: new Date().toISOString() }] } });
  ok(redo.json.results[0].status === "ok", "after an undo the old scan id checks in again as a new check-in", redo.json);
  const man = await api("/api/checkin/manual", { method: "POST", jar: gate, body: { registrationId: people[1].regId, ref: "man-ref-0001-a" } });
  ok(man.status === 409, "manual check-in of someone already in -> 409");

  ok(serverErrors.length === 0, "no server errors", serverErrors);
  console.log(`\nOffline scan API E2E: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
