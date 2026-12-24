"use strict";
// Attendance / no-show rules, server side: settings, acceptance, cancel cut-off, strikes, blocks, penalty,
// waive / restore with a written reason, audit log, member confirmation.
// Usage (fresh server, empty data dir): BASE_URL=http://localhost:3951 node loadtest/noshow_e2e.js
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
const dayOffset = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const LONG = "Medical emergency - the member's father was taken to hospital; the committee phoned and saw the report.";

(async () => {
  const stamp = Date.now().toString(36);
  const admin = await prime({});
  ok((await api("/api/auth/staff-login", { method: "POST", jar: admin, body: { username: ADMIN_USER, password: ADMIN_PASS } })).status === 200, "admin login");
  const mkEvent = async (name, date, cap) => {
    const f = new FormData(); f.set("nameEn", name + " " + stamp); f.set("nameAr", "فعالية " + name); f.set("sport", "Padel"); f.set("date", date);
    if (cap) f.set("maxCapacity", String(cap));
    const r = await api("/api/events", { method: "POST", jar: admin, form: f });
    ok(r.status === 201, "event " + name, r.json);
    return r.json.id;
  };
  const moveEvent = async (id, name, date, cap) => {
    const f = new FormData(); f.set("nameEn", name + " " + stamp); f.set("nameAr", "فعالية " + name); f.set("sport", "Padel"); f.set("date", date);
    if (cap) f.set("maxCapacity", String(cap));
    ok((await api("/api/events/" + id, { method: "PUT", jar: admin, form: f })).status === 200, "move " + name + " to " + date);
  };
  const signup = async (i, label) => {
    const jar = await prime({});
    const mem = `NSH${label}${stamp}`;
    const r = await api("/api/auth/signup", { method: "POST", jar, body: { membershipNumber: mem, name: `NoShow ${label}`, password: "abc12345", phone: `0102${String(3000 + i).padStart(7, "0")}`, agreeTerms: true, recoveryPin: "Secret#1x", memberType: "main", birthDate: "1990-06-15" } });
    ok(r.status === 201, "signup " + label, r.json);
    return { jar, mem, label };
  };
  const A = await signup(1, "A"), B = await signup(2, "B");
  const reg = async (p, ev) => api("/api/register", { method: "POST", jar: p.jar, body: { eventId: ev } });
  const checkIn = async (id) => ok((await api("/api/checkin/manual", { method: "POST", jar: admin, body: { registrationId: id } })).status === 200, "check in " + id);

  section("Rules off: nothing changes");
  const evOff = await mkEvent("Rules Off Day", dayOffset(0));
  let r = await reg(A, evOff);
  ok(r.status === 201, "register with rules off", r.json);
  r = await api("/api/me/registrations/" + r.json.registration.id, { method: "DELETE", jar: A.jar });
  ok(r.status === 200, "cancel on the event day still allowed while the rules are off", r.json);
  r = await api("/api/me/attendance", { jar: A.jar });
  ok(r.status === 200 && r.json.status === "off" && r.json.rules.enabled === false, "attendance status off", r.json);

  section("Settings");
  const good = { enabled: true, startDate: dayOffset(-40), onlyLimited: true, deduct1: 50, deductNext: 100, pendingCap: 100, block2: 1, block3: 2, resetAttended: 3, resetMonths: 6 };
  r = await api("/api/admin/no-show-settings", { method: "PUT", jar: admin, body: Object.assign({}, good, { startDate: "" }) });
  ok(r.status === 400 && /start date/i.test(r.json.error), "cannot switch on without a start date", r.json);
  r = await api("/api/admin/no-show-settings", { method: "PUT", jar: admin, body: Object.assign({}, good, { deduct1: -1 }) });
  ok(r.status === 400, "negative deduction refused", r.json);
  r = await api("/api/admin/no-show-settings", { method: "PUT", jar: A.jar, body: good });
  ok(r.status === 401 || r.status === 403, "a member cannot change the settings", r.status);
  r = await api("/api/admin/no-show-settings", { method: "PUT", jar: admin, body: good });
  ok(r.status === 200 && r.json.settings.enabled && r.json.settings.version === 2, "settings saved, version 2", r.json.settings);
  r = await api("/api/settings", { jar: await prime({}) });
  ok(r.json.noShow && r.json.noShow.enabled === true && r.json.noShow.version === 2 && r.json.noShow.deduct1 === 50, "public settings carry the rules", r.json.noShow);

  section("Everyone has to accept the rules");
  r = await reg(A, evOff);
  ok(r.status === 403 && r.json.code === "rules_not_accepted", "registering before accepting is refused", r.json);
  r = await api("/api/me/attendance", { jar: A.jar });
  ok(r.json.accepted === false, "attendance says not accepted yet");
  for (const p of [A, B]) { const a = await api("/api/me/accept-attendance-rules", { method: "POST", jar: p.jar }); ok(a.status === 200 && a.json.member.noShowRulesAcceptedVersion === 2, "accepted version 2 - " + p.label, a.json); }
  r = await api("/api/me/attendance", { jar: A.jar });
  ok(r.json.accepted === true && r.json.status === "ok", "accepted and in good standing", r.json);

  section("Cancel cut-off");
  const evTomorrow = await mkEvent("Cancel Tomorrow", dayOffset(1));
  const evToday = await mkEvent("Cancel Today", dayOffset(0));
  let tm = await reg(A, evTomorrow); ok(tm.status === 201, "register tomorrow's event");
  let td = await reg(A, evToday); ok(td.status === 201, "register today's event");
  r = await api("/api/me/registrations/" + td.json.registration.id, { method: "DELETE", jar: A.jar });
  ok(r.status === 403 && r.json.code === "cancel_locked", "cancel on the event day is locked", r.json);
  r = await api("/api/me/registrations/" + tm.json.registration.id, { method: "DELETE", jar: A.jar });
  ok(r.status === 200, "cancel the day before is allowed", r.json);
  tm = await reg(A, evTomorrow);
  r = await api("/api/me/attendance", { jar: A.jar });
  const tc = Object.fromEntries(r.json.toConfirm.map((x) => [x.event.id, x]));
  ok(tc[evToday] && tc[evToday].canCancel === false && tc[evTomorrow] && tc[evTomorrow].canCancel === true && !tc[evTomorrow].confirmed, "confirm list: today locked, tomorrow cancellable", r.json.toConfirm);
  r = await api(`/api/me/registrations/${tm.json.registration.id}/confirm-attendance`, { method: "POST", jar: A.jar, body: { status: "yes" } });
  ok(r.status === 200 && r.json.attendanceConfirm === "yes", "member confirms attendance", r.json);
  r = await api("/api/me/attendance", { jar: A.jar });
  ok(r.json.toConfirm.find((x) => x.event.id === evTomorrow).confirmed === true, "confirmation shows");
  r = await api(`/api/me/registrations/${tm.json.registration.id}/confirm-attendance`, { method: "POST", jar: B.jar, body: { status: "yes" } });
  ok(r.status === 404, "cannot confirm someone else's registration");
  r = await api(`/api/me/registrations/${tm.json.registration.id}/confirm-attendance`, { method: "POST", jar: A.jar, body: { status: "none" } });
  ok(r.json.attendanceConfirm === null, "confirmation can be cleared");
  await api("/api/me/registrations/" + tm.json.registration.id, { method: "DELETE", jar: A.jar });
  await api("/api/admin/registrations/" + td.json.registration.id + "/cancel", { method: "POST", jar: admin, body: { reason: "test cleanup" } });

  section("Missing events - strikes, blocks, penalty");
  const E = {};
  E.e0 = await mkEvent("Pad E0", dayOffset(0), 50); E.e1 = await mkEvent("Pad E1", dayOffset(0), 50); E.e2 = await mkEvent("Pad E2", dayOffset(0), 50); E.e3 = await mkEvent("Pad E3", dayOffset(0), 50);
  const F1 = await mkEvent("Pad F1", dayOffset(3), 50), F2 = await mkEvent("Pad F2", dayOffset(10), 50), F3 = await mkEvent("Pad F3", dayOffset(20), 50), U1 = await mkEvent("Open U1", dayOffset(5));
  const ra = {};
  for (const k of ["e0", "e1", "e2", "e3"]) { const x = await reg(A, E[k]); ok(x.status === 201, "A registers " + k, x.json); ra[k] = x.json.registration.id; }
  const rb1 = await reg(B, E.e1); ok(rb1.status === 201, "B registers e1");
  await checkIn(ra.e0);
  await moveEvent(E.e0, "Pad E0", dayOffset(-20), 50); await moveEvent(E.e1, "Pad E1", dayOffset(-15), 50);
  await moveEvent(E.e2, "Pad E2", dayOffset(-10), 50); await moveEvent(E.e3, "Pad E3", dayOffset(-5), 50);
  r = await api("/api/me/attendance", { jar: A.jar });
  const att = r.json;
  ok(att.status === "blocked" && att.strikes === 3, "A: blocked, 3 strikes", [att.status, att.strikes]);
  ok(att.blockedEvents.map((e) => e.id).sort().join() === [F1, F2].sort().join(), "A is blocked from F1 and F2", att.blockedEvents);
  ok(att.pendingPenalty === 100 && att.takenPenalty === 100, "penalty: 100 taken, 100 pending", [att.takenPenalty, att.pendingPenalty]);
  ok(att.misses.length === 3 && att.misses[0].strikeNo === 3 && att.misses[2].strikeNo === 1 && att.misses[2].deduct === 50, "miss list newest first with the ladder", att.misses);
  r = await api("/api/me/balance", { jar: A.jar });
  ok(r.json.balance === 0 && r.json.totalEarned === 100 && r.json.penalty.taken === 100 && r.json.penalty.pending === 100, "balance 0: earned 100, penalty 100, pending 100", r.json);
  r = await reg(A, F1);
  ok(r.status === 403 && r.json.code === "no_show_blocked" && r.json.until && r.json.until.id === F3, "F1 refused, message points to F3", r.json);
  r = await reg(A, F2); ok(r.status === 403 && r.json.code === "no_show_blocked", "F2 refused");
  r = await reg(A, F3); ok(r.status === 201, "F3 is open to A", r.json);
  r = await reg(A, U1); ok(r.status === 201, "an event with no seat limit is never blocked", r.json);
  r = await api("/api/me/journey", { jar: A.jar });
  ok(r.json.attendance && r.json.attendance.status === "blocked", "My Journey carries the attendance record");
  r = await api(`/api/me/registrations/${ra.e1}`, { method: "DELETE", jar: A.jar });
  ok(r.status === 403 && r.json.code === "cancel_locked", "cancelling a finished event is locked (it would erase a no-show)", r.json);
  r = await api("/api/me/attendance", { jar: B.jar });
  ok(r.json.status === "warning" && r.json.strikes === 1 && r.json.pendingPenalty === 50 && r.json.takenPenalty === 0, "B: warning, 50 pending (no points to take yet)", r.json);
  r = await api("/api/me/balance", { jar: B.jar });
  ok(r.json.balance === 0, "B balance stays at 0 (never negative)", r.json);
  r = await reg(B, F1); ok(r.status === 201, "B (one strike only) can still register");
  const evB2 = await mkEvent("B Earns", dayOffset(0));
  const b2 = await reg(B, evB2); await checkIn(b2.json.registration.id);
  r = await api("/api/me/balance", { jar: B.jar });
  ok(r.json.balance === 50 && r.json.penalty.pending === 0 && r.json.penalty.taken === 50, "B's first 100 points pay the pending 50: balance 50", r.json);

  section("Waive and restore (admin, written reason)");
  r = await api("/api/admin/no-shows", { jar: admin });
  const row = r.json.misses.find((x) => x.regId === ra.e3);
  ok(r.status === 200 && row && row.state === "counted" && row.strikeNo === 3 && row.blockN === 2, "admin list shows A's 3rd miss", row);
  ok(r.json.blockedMembers.some((m) => m.membershipNumber === A.mem), "A listed as blocked");
  r = await api(`/api/admin/no-shows/${ra.e3}/waive`, { method: "POST", jar: admin, body: { reason: "sick" } });
  ok(r.status === 400 && r.json.code === "reason_too_short", "a short reason is refused", r.json);
  r = await api(`/api/admin/no-shows/${ra.e3}/waive`, { method: "POST", jar: A.jar, body: { reason: LONG } });
  ok(r.status === 401 || r.status === 403, "a member cannot waive", r.status);
  r = await api(`/api/admin/no-shows/${ra.e3}/waive`, { method: "POST", jar: admin, body: { reason: LONG } });
  ok(r.status === 200, "waive with a detailed reason", r.json);
  r = await api(`/api/admin/no-shows/${ra.e3}/waive`, { method: "POST", jar: admin, body: { reason: LONG } });
  ok(r.status === 409, "waiving twice is refused");
  r = await api("/api/me/attendance", { jar: A.jar });
  ok(r.json.strikes === 2 && r.json.status === "warning" && r.json.blockedEvents.length === 0, "after the waiver A has 2 strikes and nothing upcoming is blocked", [r.json.strikes, r.json.status]);
  ok(r.json.blockedEvents.every((e) => e.id !== F1 && e.id !== F2), "F1 and F2 are free again", r.json.blockedEvents);
  ok(r.json.misses.find((m) => m.regId === ra.e3).waived === true, "member sees the miss as waived");
  r = await api("/api/me/balance", { jar: A.jar });
  ok(r.json.penalty.taken === 100 && r.json.penalty.pending === 50, "penalty now 50 + 100: taken 100, pending 50", r.json.penalty);
  r = await reg(A, F1); ok(r.status === 201, "A can register F1 after the waiver", r.json);
  r = await api("/api/admin/no-shows", { jar: admin });
  const w = r.json.misses.find((x) => x.regId === ra.e3);
  ok(w.state === "waived" && w.waiver.reason === LONG && w.waiver.byName, "list shows the waiver with reason and who", w.waiver);
  r = await api(`/api/admin/no-shows/${ra.e3}/restore`, { method: "POST", jar: admin, body: { reason: "The hospital report was for another day - restoring the penalty." } });
  ok(r.status === 200, "restore", r.json);
  r = await api("/api/me/attendance", { jar: A.jar });
  ok(r.json.strikes === 3 && r.json.pendingPenalty === 100 && r.json.blockedEvents.some((e) => e.id === F2), "restored: 3 strikes, pending 100, F2 blocked again", [r.json.strikes, r.json.pendingPenalty]);
  r = await api("/api/admin/no-shows/member/" + A.mem + "/waive", { method: "POST", jar: admin, body: { reason: "short" } });
  ok(r.status === 400, "waive-all also needs the long reason");
  r = await api("/api/admin/no-shows/member/" + A.mem + "/waive", { method: "POST", jar: admin, body: { reason: "Whole season waived: the committee agreed after the scanner failures were confirmed." } });
  ok(r.status === 200 && r.json.changed === 3, "waive all of A's penalties", r.json);
  r = await api("/api/me/attendance", { jar: A.jar });
  ok(r.json.status === "ok" && r.json.strikes === 0 && r.json.pendingPenalty === 0, "A is clean", r.json);
  r = await api("/api/me/balance", { jar: A.jar });
  ok(r.json.balance === 100 && r.json.penalty.taken === 0, "points are back: balance 100", r.json);
  r = await api("/api/admin/no-shows/member/" + A.mem + "/restore", { method: "POST", jar: admin, body: { reason: "Waiver withdrawn - the scanner story did not hold up when we checked the gate logs." } });
  ok(r.status === 200 && r.json.changed === 3, "restore all", r.json);
  r = await api("/api/admin/no-shows", { jar: admin });
  const log = r.json.log;
  ok(log.filter((l) => l.action === "waive").length >= 4 && log.filter((l) => l.action === "restore").length >= 4, "every action is in the log", log.length);
  ok(log.every((l) => l.at && l.byName && (l.action === "settings" || (l.reason && l.reason.length >= 20))), "each line has who, when and a detailed reason");
  r = await api("/api/admin/no-shows/log", { method: "DELETE", jar: admin });
  ok(r.status === 404, "the log cannot be deleted through the API");

  section("Changing the rules asks everyone to accept again");
  r = await api("/api/admin/no-show-settings", { method: "PUT", jar: admin, body: Object.assign({}, good, { deduct1: 60 }) });
  ok(r.status === 200 && r.json.settings.version === 3, "version 3 after a change", r.json.settings.version);
  r = await api("/api/me/attendance", { jar: B.jar });
  ok(r.json.accepted === false && r.json.rules.deduct1 === 60, "B has to accept again", r.json.accepted);
  r = await reg(B, F2); ok(r.status === 403 && r.json.code === "rules_not_accepted", "register refused until accepted again");
  await api("/api/me/accept-attendance-rules", { method: "POST", jar: B.jar });
  r = await reg(B, F2); ok(r.status === 201, "register works after accepting version 3");
  r = await api("/api/admin/no-show-settings", { method: "PUT", jar: admin, body: Object.assign({}, good, { deduct1: 60 }) });
  ok(r.json.settings.version === 3, "saving the same numbers keeps the version");

  ok(serverErrors.length === 0, "no server errors", serverErrors);
  require("fs").writeFileSync("/tmp/noshow_seed.json", JSON.stringify({ stamp, A: A.mem, B: B.mem, F1, F2, F3, E3: E.e3 }));
  console.log(`\nnoshow_e2e: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
