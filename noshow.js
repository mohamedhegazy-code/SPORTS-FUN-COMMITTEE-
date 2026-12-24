"use strict";
// Attendance / no-show rules.
//
// Everything is derived from the registrations, check-ins and the committee's waiver log every time it is
// asked for - nothing about a member's strikes, blocks or penalty is stored on the member. That keeps it
// impossible for the numbers to drift from the real records, and means "waive" / "restore" only have to
// append one line to an audit log.
//
// The rules (see the committee policy document):
//   * A no-show = registered (not on the waiting list), not checked in, event over, not waived by an admin.
//   * 1st no-show: warning + points penalty.  2nd: blocked from the next block2 events.  3rd+: next block3 events.
//   * "Next events" are counted in events (limited-seat events only, if onlyLimited), not in days.
//   * Strikes reset after resetAttended attended events in a row, or resetMonths months with no miss.
//   * Penalty comes off the balance at once; with no points it stays pending (capped) and comes off the first
//     points earned. The balance never goes below zero because of a penalty.
//   * Only events dated on/after startDate count, so nobody is punished retroactively.

const DEFAULTS = {
  enabled: false,
  startDate: "",
  onlyLimited: true,
  deduct1: 50,
  deductNext: 100,
  pendingCap: 100,
  block2: 1,
  block3: 2,
  resetAttended: 3,
  resetMonths: 6,
  version: 1,
};
const MIN_REASON = 20;
const CONFIRM_FROM_DAYS = 3;

function settingsOf(db) {
  const s = (db.settings && db.settings.noShow) || {};
  return Object.assign({}, DEFAULTS, s);
}
function isOn(S) {
  return !!(S.enabled && S.startDate);
}
// Do the rules apply to this event at all?
function appliesTo(S, ev) {
  return isOn(S) && !!ev && !!ev.date && String(ev.date) >= S.startDate;
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;
function cleanSettings(body, old) {
  const b = body || {};
  const num = (v, min, max, label) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${label} must be a whole number from ${min} to ${max}`);
    return n;
  };
  const out = {
    enabled: b.enabled === true,
    startDate: String(b.startDate || "").trim(),
    onlyLimited: b.onlyLimited !== false,
    deduct1: num(b.deduct1, 0, 1000, "First no-show deduction"),
    deductNext: num(b.deductNext, 0, 1000, "Later no-show deduction"),
    pendingCap: num(b.pendingCap, 0, 1000, "Pending deduction cap"),
    block2: num(b.block2, 0, 12, "Events blocked after the 2nd no-show"),
    block3: num(b.block3, 0, 12, "Events blocked after the 3rd no-show"),
    resetAttended: num(b.resetAttended, 1, 50, "Events in a row to clear the record"),
    resetMonths: num(b.resetMonths, 1, 60, "Months to clear the record"),
  };
  if (out.startDate && !ISO.test(out.startDate)) throw new Error("Start date must look like 2026-01-31");
  if (out.enabled && !out.startDate) throw new Error("Choose a start date before switching the rules on");
  const changed = ["enabled", "startDate", "onlyLimited", "deduct1", "deductNext", "pendingCap", "block2", "block3", "resetAttended", "resetMonths"].some((k) => out[k] !== (old || DEFAULTS)[k]);
  out.version = ((old && old.version) || 1) + (changed ? 1 : 0);
  return out;
}
function publicSettings(db) {
  const S = settingsOf(db);
  return {
    enabled: isOn(S), startDate: S.startDate, version: S.version, onlyLimited: S.onlyLimited,
    deduct1: S.deduct1, deductNext: S.deductNext, pendingCap: S.pendingCap, block2: S.block2, block3: S.block3,
    resetAttended: S.resetAttended, resetMonths: S.resetMonths, confirmFromDays: CONFIRM_FROM_DAYS,
  };
}

function monthsBetween(a, b) {
  const [y1, m1, d1] = a.split("-").map(Number), [y2, m2, d2] = b.split("-").map(Number);
  return (y2 - y1) * 12 + (m2 - m1) - (d2 < d1 ? 1 : 0);
}
function daysBetween(a, b) {
  return Math.round((new Date(b + "T00:00:00Z") - new Date(a + "T00:00:00Z")) / 86400000);
}

// ---- waiver log ------------------------------------------------------------------
// db.noShowLog is append-only: { id, at, action: "waive"|"restore"|"settings", regId, membershipNumber,
// eventId, reason, by, byName }. The latest waive/restore line per registration decides its state.
function waiverState(db) {
  const m = new Map();
  for (const l of db.noShowLog || []) if ((l.action === "waive" || l.action === "restore") && l.regId != null) m.set(l.regId, l);
  return m;
}

// ---- per-member history (memoised per request: db is re-read for every request) ----
const MEMO = new WeakMap();
function invalidate(db) { MEMO.delete(db); }

function countableEvents(db, deps, S) {
  return db.events
    .filter((e) => e.date && !deps.eventHasChildren(db, e.id) && (!S.onlyLimited || Number(e.maxCapacity) > 0))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.id - b.id);
}

function historyOf(db, mn, deps) {
  let memo = MEMO.get(db);
  if (!memo) { memo = { byMember: new Map(), events: null, waivers: null }; MEMO.set(db, memo); }
  if (memo.byMember.has(mn)) return memo.byMember.get(mn);
  const S = settingsOf(db);
  const today = deps.todayStr();
  const out = { strikes: 0, misses: [], blockedEventIds: new Set(), penalties: [] };
  memo.byMember.set(mn, out);
  if (!isOn(S)) return out;
  if (!memo.waivers) memo.waivers = waiverState(db);
  if (!memo.events) memo.events = countableEvents(db, deps, S);
  const evById = new Map(db.events.map((e) => [e.id, e]));

  const rows = [];
  for (const r of db.registrations) {
    if (r.membershipNumber !== mn || r.waitlisted) continue;
    const ev = evById.get(r.eventId);
    if (!ev || !appliesTo(S, ev) || deps.eventEndDate(ev) >= today) continue;
    rows.push({ r, ev, end: deps.eventEndDate(ev) });
  }
  rows.sort((a, b) => String(a.ev.date).localeCompare(String(b.ev.date)) || a.r.id - b.r.id);

  let strikes = 0, consec = 0, lastMiss = null;
  for (const x of rows) {
    if (x.r.checkedIn) {
      consec++;
      if (consec >= S.resetAttended) strikes = 0;
      continue;
    }
    const w = memo.waivers.get(x.r.id);
    const waived = !!(w && w.action === "waive");
    const miss = { regId: x.r.id, eventId: x.ev.id, date: x.ev.date, end: x.end, attendee: x.r.dependentName || null, waived, waiver: w || null, strikeNo: 0, deduct: 0, blockN: 0, counted: false };
    if (!waived) {
      if (lastMiss && monthsBetween(lastMiss, x.ev.date) >= S.resetMonths) strikes = 0;
      strikes++;
      consec = 0;
      lastMiss = x.ev.date;
      miss.counted = true;
      miss.strikeNo = strikes;
      miss.deduct = strikes === 1 ? S.deduct1 : S.deductNext;
      miss.blockN = strikes >= 3 ? S.block3 : strikes === 2 ? S.block2 : 0;
      if (miss.deduct > 0) out.penalties.push({ date: x.end, amount: miss.deduct, regId: x.r.id });
      if (miss.blockN > 0) {
        const nxt = memo.events.filter((e) => String(e.date) > x.end).slice(0, miss.blockN);
        miss.blockedEventIds = nxt.map((e) => e.id);
        nxt.forEach((e) => out.blockedEventIds.add(e.id));
      }
    }
    out.misses.push(miss);
  }
  out.strikes = lastMiss && monthsBetween(lastMiss, today) >= S.resetMonths ? 0 : strikes;
  return out;
}

// ---- penalty on the points balance ---------------------------------------------------
// Walks the pool's points in date order. A penalty takes what is there; the rest waits (capped) and is taken
// from the next points earned.
function penaltyFor(db, poolNumbers, deps) {
  const S = settingsOf(db);
  if (!isOn(S)) return { taken: 0, pending: 0 };
  const pen = [];
  for (const mn of poolNumbers) for (const p of historyOf(db, mn, deps).penalties) pen.push(p);
  if (!pen.length) return { taken: 0, pending: 0 };
  const pool = new Set(poolNumbers);
  const evById = new Map(db.events.map((e) => [e.id, e]));
  const items = [];
  for (const r of db.registrations) {
    if (!pool.has(r.membershipNumber)) continue;
    const pts = deps.registrationPoints(db, r);
    const ev = evById.get(r.eventId);
    if (pts && ev) items.push({ d: String(ev.date || ""), t: 0, v: pts });
  }
  for (const a of db.pointAdjustments || []) if (pool.has(a.membershipNumber)) items.push({ d: String(a.createdAt || "").slice(0, 10), t: 0, v: a.delta });
  for (const rd of db.redemptions || []) {
    if (!pool.has(rd.membershipNumber) || !(rd.status === "Approved" || rd.status === "Fulfilled") || !deps.redemptionCounts(db, rd)) continue;
    const tier = deps.ladderTier(db, rd.tier);
    if (tier) items.push({ d: String(rd.requestedAt || "").slice(0, 10), t: 1, v: tier.pointsRequired });
  }
  for (const p of pen) items.push({ d: p.date, t: 2, v: p.amount });
  items.sort((a, b) => a.d.localeCompare(b.d) || a.t - b.t);
  let running = 0, debt = 0, taken = 0;
  for (const it of items) {
    if (it.t === 0) {
      if (it.v > 0) { const a = Math.min(debt, it.v); debt -= a; taken += a; running += it.v - a; } else running += it.v;
    } else if (it.t === 1) {
      running -= it.v;
    } else {
      const tk = Math.min(Math.max(running, 0), it.v);
      running -= tk; taken += tk;
      debt = Math.min(S.pendingCap, debt + it.v - tk);
    }
  }
  return { taken, pending: debt };
}

// ---- what a member sees ------------------------------------------------------------------
function blockFor(db, mn, event, deps) {
  const S = settingsOf(db);
  if (!appliesTo(S, event)) return null;
  if (S.onlyLimited && !(Number(event.maxCapacity) > 0)) return null;
  const h = historyOf(db, mn, deps);
  if (!h.blockedEventIds.has(event.id)) return null;
  const miss = h.misses.find((m) => m.counted && (m.blockedEventIds || []).includes(event.id));
  const events = countableEvents(db, deps, S);
  const blockedIds = new Set(miss ? miss.blockedEventIds : []);
  const after = events.filter((e) => String(e.date) > (miss ? miss.end : "") && !blockedIds.has(e.id))[0] || null;
  return { strikeNo: miss ? miss.strikeNo : 0, missedEventId: miss ? miss.eventId : null, until: after ? { id: after.id, nameEn: after.nameEn, nameAr: after.nameAr, date: after.date } : null };
}

function attendanceFor(db, member, deps) {
  const S = settingsOf(db);
  const pub = publicSettings(db);
  const today = deps.todayStr();
  const mn = member.membershipNumber;
  const h = historyOf(db, mn, deps);
  const evById = new Map(db.events.map((e) => [e.id, e]));
  const nm = (id) => { const e = evById.get(id); return e ? { id: e.id, nameEn: e.nameEn || "", nameAr: e.nameAr || "", date: e.date || "" } : null; };
  const blocked = [...h.blockedEventIds].map((id) => evById.get(id)).filter((e) => e && deps.eventEndDate(e) >= today).sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const acceptedVersion = member.noShowRulesAcceptedVersion || 0;
  const confirm = [];
  if (isOn(S)) {
    for (const r of db.registrations) {
      if (r.membershipNumber !== mn || r.waitlisted || r.checkedIn) continue;
      const ev = evById.get(r.eventId);
      if (!ev || !ev.date || !appliesTo(S, ev)) continue;
      const left = daysBetween(today, ev.date);
      if (left < 0 || left > CONFIRM_FROM_DAYS) continue;
      confirm.push({ regId: r.id, event: nm(ev.id), attendee: r.dependentName || null, confirmed: r.attendanceConfirm === "yes", canCancel: today < ev.date, daysLeft: left });
    }
    confirm.sort((a, b) => a.event.date.localeCompare(b.event.date));
  }
  const pool = deps.poolNumbers(db, mn);
  const pen = penaltyFor(db, pool, deps);
  const status = !isOn(S) ? "off" : blocked.length ? "blocked" : h.strikes > 0 ? "warning" : "ok";
  return {
    rules: pub,
    accepted: acceptedVersion >= S.version,
    status,
    strikes: h.strikes,
    blockedEvents: blocked.map((e) => nm(e.id)),
    pendingPenalty: pen.pending,
    takenPenalty: pen.taken,
    misses: h.misses.slice().reverse().slice(0, 12).map((m) => ({ regId: m.regId, event: nm(m.eventId), attendee: m.attendee, waived: m.waived, strikeNo: m.strikeNo, deduct: m.deduct, blockN: m.blockN })),
    toConfirm: confirm,
  };
}

// ---- admin overview ----------------------------------------------------------------------------
function adminOverview(db, deps) {
  const S = settingsOf(db);
  const evById = new Map(db.events.map((e) => [e.id, e]));
  const rows = [];
  const blockedMembers = [];
  const today = deps.todayStr();
  for (const mn of Object.keys(db.members)) {
    const m = db.members[mn];
    const h = historyOf(db, mn, deps);
    for (const x of h.misses) {
      const ev = evById.get(x.eventId);
      rows.push({
        regId: x.regId, membershipNumber: mn, name: m.name, nickname: m.nickname || "", attendee: x.attendee,
        event: ev ? { id: ev.id, nameEn: ev.nameEn || "", nameAr: ev.nameAr || "", date: ev.date || "" } : null,
        state: x.waived ? "waived" : "counted", strikeNo: x.strikeNo, deduct: x.deduct, blockN: x.blockN,
        waiver: x.waiver ? { reason: x.waiver.reason, byName: x.waiver.byName, at: x.waiver.at } : null,
      });
    }
    const up = [...h.blockedEventIds].map((id) => evById.get(id)).filter((e) => e && deps.eventEndDate(e) >= today);
    if (up.length) blockedMembers.push({ membershipNumber: mn, name: m.name, strikes: h.strikes, events: up.map((e) => ({ id: e.id, nameEn: e.nameEn || "", date: e.date || "" })) });
  }
  rows.sort((a, b) => String((b.event || {}).date || "").localeCompare(String((a.event || {}).date || "")) || b.regId - a.regId);
  return { settings: Object.assign({}, S, { minReason: MIN_REASON }), misses: rows.slice(0, 500), blockedMembers, log: (db.noShowLog || []).slice(-200).reverse() };
}

module.exports = { DEFAULTS, MIN_REASON, CONFIRM_FROM_DAYS, settingsOf, isOn, appliesTo, cleanSettings, publicSettings, historyOf, invalidate, penaltyFor, blockFor, attendanceFor, adminOverview, waiverState, countableEvents, daysBetween, monthsBetween };
