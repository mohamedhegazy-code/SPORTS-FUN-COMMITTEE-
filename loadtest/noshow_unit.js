"use strict";
// No-show engine, pure logic (noshow.js) on a hand-made db: ladder, resets, waivers, event-counted blocks,
// penalty with a pending part. No server needed: node loadtest/noshow_unit.js
const NS = require("../noshow");
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) pass++; else { fail++; console.log("FAIL:", l, x === undefined ? "" : JSON.stringify(x).slice(0, 400)); } };
const TODAY = "2026-12-24";
const deps = {
  todayStr: () => TODAY,
  eventEndDate: (e) => e.endDate || e.date,
  eventHasChildren: () => false,
  registrationPoints: (db, r) => (r.checkedIn ? 100 + (r.bonus || 0) : 0),
  redemptionCounts: () => true,
  ladderTier: () => null,
  poolNumbers: (db, mn) => [mn],
};
let evId = 0, regId = 0;
function mk(settings) {
  return { settings: { noShow: Object.assign({ enabled: true, startDate: "2026-01-01", version: 1 }, settings || {}) }, events: [], registrations: [], members: { A: { name: "A" }, B: { name: "B" } }, noShowLog: [], pointAdjustments: [], redemptions: [] };
}
const ev = (db, date, cap = 50) => { const e = { id: ++evId, date, nameEn: "E" + evId, maxCapacity: cap }; db.events.push(e); return e; };
const reg = (db, mn, e, attended) => { const r = { id: ++regId, membershipNumber: mn, eventId: e.id, checkedIn: !!attended, waitlisted: false }; db.registrations.push(r); return r; };
const hist = (db, mn) => { NS.invalidate(db); return NS.historyOf(db, mn, deps); };

// ---- ladder + penalties ----
{
  const db = mk();
  const e0 = ev(db, "2026-08-01"), e1 = ev(db, "2026-09-01"), e2 = ev(db, "2026-10-01"), e3 = ev(db, "2026-11-01"), f1 = ev(db, "2026-12-30"), f2 = ev(db, "2027-01-30"), f3 = ev(db, "2027-02-28"), open = ev(db, "2027-01-05", null);
  reg(db, "A", e0, true); reg(db, "A", e1, false); reg(db, "A", e2, false); reg(db, "A", e3, false);
  const h = hist(db, "A");
  ok(h.misses.map((m) => m.strikeNo).join() === "1,2,3", "strikes 1,2,3", h.misses);
  ok(h.misses.map((m) => m.deduct).join() === "50,100,100", "deductions 50,100,100");
  ok(h.misses.map((m) => m.blockN).join() === "0,1,2", "blocks 0,1,2 events");
  ok(h.strikes === 3, "three strikes now");
  // 2nd miss (Oct) blocks the next countable event = Nov (already past); 3rd miss (Nov) blocks f1 + f2
  ok(h.blockedEventIds.has(e3.id) && h.blockedEventIds.has(f1.id) && h.blockedEventIds.has(f2.id) && !h.blockedEventIds.has(f3.id), "blocked: Nov, f1, f2 - not f3", [...h.blockedEventIds]);
  ok(!h.blockedEventIds.has(open.id), "an event with no seat limit is never blocked");
  ok(NS.blockFor(db, "A", f1, deps) && NS.blockFor(db, "A", f1, deps).until.id === f3.id, "blocked message names the first free event", NS.blockFor(db, "A", f1, deps));
  ok(NS.blockFor(db, "A", f3, deps) === null && NS.blockFor(db, "A", open, deps) === null, "f3 and the open event are free");
  ok(NS.blockFor(db, "B", f1, deps) === null, "another member is not blocked");
  const pen = NS.penaltyFor(db, ["A"], deps);
  // earn 100 (Aug), -50 (Sep) -> 50 left, -100 (Oct) takes 50, pending 50, -100 (Nov) pending capped at 100
  ok(pen.taken === 100 && pen.pending === 100, "penalty taken 100, pending 100 (capped)", pen);
  // earning later pays the pending part first
  const e4 = ev(db, "2026-12-01"); reg(db, "A", e4, true);
  const pen2 = NS.penaltyFor(db, ["A"], deps);
  ok(pen2.taken === 200 && pen2.pending === 0, "the next 100 points go to the pending penalty", pen2);
}
// ---- 'onlyLimited' off: open events count too ----
{
  const db = mk({ onlyLimited: false });
  const e1 = ev(db, "2026-04-01"), e2 = ev(db, "2026-05-01"), open = ev(db, "2026-12-30", null);
  reg(db, "A", e1, false); reg(db, "A", e2, false);
  ok(hist(db, "A").blockedEventIds.has(open.id), "with onlyLimited off an open event can be blocked");
}
// ---- waiver: neutral, strikes recalculated, points back, restore puts it back ----
{
  const db = mk();
  const a = ev(db, "2026-09-01"), b = ev(db, "2026-10-01"), c = ev(db, "2026-11-01"), f1 = ev(db, "2026-12-30");
  reg(db, "A", ev(db, "2026-08-01"), true); const r1 = reg(db, "A", a, false), r2 = reg(db, "A", b, false), r3 = reg(db, "A", c, false);
  ok(hist(db, "A").strikes === 3 && hist(db, "A").blockedEventIds.has(f1.id), "starts at 3 strikes, f1 blocked");
  db.noShowLog.push({ id: 1, action: "waive", regId: r3.id, reason: "x".repeat(25) });
  let h = hist(db, "A");
  ok(h.strikes === 2 && !h.blockedEventIds.has(f1.id), "waiving the 3rd miss lifts the block on f1", [h.strikes]);
  ok(h.misses.find((m) => m.regId === r3.id).waived === true && h.misses.find((m) => m.regId === r3.id).strikeNo === 0, "waived miss does not count");
  ok(NS.penaltyFor(db, ["A"], deps).taken === 100 && NS.penaltyFor(db, ["A"], deps).pending === 50, "penalty back to 50 + 100", NS.penaltyFor(db, ["A"], deps));
  db.noShowLog.push({ id: 2, action: "waive", regId: r1.id, reason: "y".repeat(25) });
  h = hist(db, "A");
  ok(h.strikes === 1 && h.misses.filter((m) => m.counted).length === 1, "waive the first miss too: one strike left, the 2nd is now the 1st");
  db.noShowLog.push({ id: 3, action: "restore", regId: r1.id, reason: "z".repeat(25) });
  db.noShowLog.push({ id: 4, action: "restore", regId: r3.id, reason: "z".repeat(25) });
  h = hist(db, "A");
  ok(h.strikes === 3 && h.blockedEventIds.has(f1.id), "restore puts everything back");
}
// ---- resets ----
{
  const db = mk();
  reg(db, "A", ev(db, "2026-02-01"), false); // strike 1
  reg(db, "A", ev(db, "2026-03-01"), true); reg(db, "A", ev(db, "2026-03-08"), true); reg(db, "A", ev(db, "2026-03-15"), true); // 3 in a row -> clear
  reg(db, "A", ev(db, "2026-04-01"), false); // strike 1 again, not 2
  const h = hist(db, "A");
  ok(h.misses.map((m) => m.strikeNo).join() === "1,1", "3 attended in a row clears the count", h.misses.map((m) => m.strikeNo));
}
{
  const db = mk();
  reg(db, "A", ev(db, "2026-01-10"), false); // strike 1
  reg(db, "A", ev(db, "2026-07-20"), false); // 6+ months later -> strike 1 again
  ok(hist(db, "A").misses.map((m) => m.strikeNo).join() === "1,1", "6 months without a miss clears the count");
  const db2 = mk();
  reg(db2, "A", ev(db2, "2026-01-10"), false);
  ok(hist(db2, "A").strikes === 0, "a single miss over 6 months ago no longer counts as a strike today (2026-01-10 -> 2026-12-24)");
  const db3 = mk();
  reg(db3, "A", ev(db3, "2026-11-10"), false);
  ok(hist(db3, "A").strikes === 1, "a recent miss counts");
}
// ---- rules only count events from the start date, finished events, and not waiting-list rows ----
{
  const db = mk({ startDate: "2026-06-01" });
  reg(db, "A", ev(db, "2026-05-01"), false);
  const w = reg(db, "A", ev(db, "2026-07-01"), false); w.waitlisted = true;
  reg(db, "A", ev(db, "2027-02-01"), false); // not over yet
  ok(hist(db, "A").misses.length === 0, "before the start date / waiting list / future events are not no-shows");
  const off = mk({ enabled: false }); reg(off, "A", ev(off, "2026-05-01"), false);
  ok(hist(off, "A").misses.length === 0 && NS.penaltyFor(off, ["A"], deps).taken === 0, "rules off: nothing counts");
}
// ---- settings validation ----
{
  let err = null;
  try { NS.cleanSettings({ enabled: true, startDate: "", deduct1: 50, deductNext: 100, pendingCap: 100, block2: 1, block3: 2, resetAttended: 3, resetMonths: 6 }, null); } catch (e) { err = e.message; }
  ok(/start date/i.test(err || ""), "cannot switch on without a start date", err);
  err = null;
  try { NS.cleanSettings({ enabled: false, deduct1: -5, deductNext: 100, pendingCap: 100, block2: 1, block3: 2, resetAttended: 3, resetMonths: 6 }, null); } catch (e) { err = e.message; }
  ok(/deduction/i.test(err || ""), "negative deduction refused", err);
  const a = NS.cleanSettings({ enabled: true, startDate: "2026-01-01", deduct1: 50, deductNext: 100, pendingCap: 100, block2: 1, block3: 2, resetAttended: 3, resetMonths: 6 }, null);
  const b = NS.cleanSettings(Object.assign({}, a), a);
  const c = NS.cleanSettings(Object.assign({}, a, { deduct1: 60 }), a);
  ok(b.version === a.version && c.version === a.version + 1, "version goes up only when something changes", [a.version, b.version, c.version]);
}
console.log(`\nnoshow_unit: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
