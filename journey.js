"use strict";
// Member "My Journey" dashboard + public "Champions" page (Phase A).
//
// Pure functions over the db object - no express, no I/O - so they can be
// unit-tested directly. server.js passes in the few helpers it owns
// (registrationPoints, tournamentEntrants ...) through `deps`.
//
//   journeyFor(db, member, deps)  -> everything the private dashboard shows
//   championsFor(db, deps)        -> top 3 per sport + latest tournament podiums
//
// Nothing here is stored: levels, streaks and badges are recomputed from the
// registrations / check-ins / tournament results every time, so they can never
// drift from the real records (and an undone check-in simply takes them away).

const PLAYED = new Set(["1-0", "0-1", "1/2-1/2"]);

// Sport levels, from the points a member earned in that sport.
const LEVELS = [
  { id: "rookie", min: 0 },
  { id: "bronze", min: 300 },
  { id: "silver", min: 800 },
  { id: "gold", min: 2000 },
  { id: "platinum", min: 5000 },
];

function levelFor(points) {
  let idx = 0;
  for (let i = 0; i < LEVELS.length; i++) if (points >= LEVELS[i].min) idx = i;
  const cur = LEVELS[idx];
  const next = LEVELS[idx + 1] || null;
  const pct = next ? Math.min(100, Math.round(((points - cur.min) / (next.min - cur.min)) * 100)) : 100;
  return { id: cur.id, index: idx, min: cur.min, next: next ? next.id : null, nextAt: next ? next.min : null, toNext: next ? next.min - points : 0, pct };
}

function sportKey(ev) {
  return String((ev && ev.sport) || "").trim().toLowerCase();
}
function sportLabel(ev) {
  return String((ev && ev.sport) || "").trim();
}

function isOwnReg(r) {
  return !r.dependentId && !r.dependentName;
}

// ---- tournament record -------------------------------------------------------
// Wins / losses / draws for one tournament, for the entrant(s) that contain
// this member's registration(s). Works for every format the app has
// (knockout, groups, Swiss, league) because they all keep their matches in
// t.knockout.rounds, t.groups[].matches or t.swiss.rounds[].pairings.
function matchRecord(t, mine) {
  const rec = { played: 0, won: 0, lost: 0, drawn: 0 };
  if (!mine.size) return rec;
  const add = (a, b, outcome) => {
    // outcome: "a" | "b" | "draw"
    const iA = mine.has(a), iB = mine.has(b);
    if (iA === iB) return;
    rec.played++;
    if (outcome === "draw") rec.drawn++;
    else if ((outcome === "a" && iA) || (outcome === "b" && iB)) rec.won++;
    else rec.lost++;
  };
  if (t.groups) {
    for (const g of t.groups) {
      for (const m of g.matches || []) {
        if (!m.a || !m.b || !m.result) continue;
        add(m.a, m.b, m.result.winnerId === m.a ? "a" : m.result.winnerId === m.b ? "b" : "draw");
      }
    }
  }
  if (t.knockout) {
    for (const round of t.knockout.rounds || []) {
      for (const m of round) {
        if (m.bye || !m.a || !m.b || !m.winnerId) continue;
        add(m.a, m.b, m.winnerId === m.a ? "a" : "b");
      }
    }
  }
  if (t.swiss) {
    for (const r of t.swiss.rounds || []) {
      for (const p of r.pairings || []) {
        if (p.b == null || !PLAYED.has(p.result)) continue;
        add(p.a, p.b, p.result === "1-0" ? "a" : p.result === "0-1" ? "b" : "draw");
      }
    }
  }
  return rec;
}

// ---- per-sport points table (used for rank + Champions) ---------------------
function pointsBySport(db, deps) {
  // sportKey -> Map(membershipNumber -> { points, attended })
  const out = new Map();
  const evById = new Map(db.events.map((e) => [e.id, e]));
  for (const r of db.registrations) {
    if (r.waitlisted || !isOwnReg(r) || !r.checkedIn) continue;
    const ev = evById.get(r.eventId);
    if (!ev) continue;
    const m = db.members[r.membershipNumber];
    if (!m || m.archivedAt) continue;
    const k = sportKey(ev);
    if (!out.has(k)) out.set(k, new Map());
    const row = out.get(k).get(r.membershipNumber) || { points: 0, attended: 0 };
    row.points += deps.registrationPoints(db, r);
    row.attended += 1;
    out.get(k).set(r.membershipNumber, row);
  }
  return out;
}
function rankedList(map, db, hiddenOk) {
  return [...map.entries()]
    .filter(([mn, v]) => v.points > 0 && (hiddenOk || !(db.members[mn] || {}).hideFromChampions))
    .map(([mn, v]) => ({ mn, ...v }))
    .sort((a, b) => b.points - a.points || b.attended - a.attended || String(a.mn).localeCompare(String(b.mn)));
}

// ---- badges ------------------------------------------------------------------
const BADGES = [
  { id: "firstStep", group: "attend", target: 1, metric: "attended" },
  { id: "regular", group: "attend", target: 5, metric: "attended" },
  { id: "dedicated", group: "attend", target: 10, metric: "attended" },
  { id: "legend", group: "attend", target: 25, metric: "attended" },
  { id: "streak3", group: "streak", target: 3, metric: "bestStreak" },
  { id: "streak5", group: "streak", target: 5, metric: "bestStreak" },
  { id: "streak10", group: "streak", target: 10, metric: "bestStreak" },
  { id: "perfect", group: "streak", target: 5, metric: "perfectRun" },
  { id: "earlyBird", group: "habit", target: 3, metric: "earlyAttended" },
  { id: "allRounder", group: "habit", target: 3, metric: "sportsPlayed" },
  { id: "firstWin", group: "compete", target: 1, metric: "wins" },
  { id: "winner10", group: "compete", target: 10, metric: "wins" },
  { id: "podium", group: "compete", target: 1, metric: "podiums" },
  { id: "champion", group: "compete", target: 1, metric: "titles" },
  { id: "champion3", group: "compete", target: 3, metric: "titles" },
  { id: "goldLevel", group: "level", target: 1, metric: "goldSports" },
  { id: "topThree", group: "level", target: 1, metric: "topThreeSports" },
];

function evaluateBadges(ctx) {
  return BADGES.map((b) => {
    const cur = Math.min(ctx[b.metric] || 0, b.target);
    return { id: b.id, group: b.group, current: cur, target: b.target, earned: cur >= b.target };
  });
}

// ---- the dashboard ------------------------------------------------------------
function journeyFor(db, member, deps) {
  const today = deps.todayStr();
  const mn = member.membershipNumber;
  const evById = new Map(db.events.map((e) => [e.id, e]));
  const myRegs = db.registrations.filter((r) => r.membershipNumber === mn && isOwnReg(r));

  const rows = [];
  for (const r of myRegs) {
    const ev = evById.get(r.eventId);
    if (!ev) continue;
    const over = !!ev.date && deps.eventEndDate(ev) < today;
    let status;
    if (r.waitlisted) status = "waitlist";
    else if (r.checkedIn) status = "attended";
    else if (over) status = "missed";
    else status = "upcoming";
    rows.push({
      reg: r, ev, status,
      eventId: ev.id, nameEn: ev.nameEn || "", nameAr: ev.nameAr || "", date: ev.date || "", sport: sportLabel(ev),
      points: r.checkedIn ? deps.registrationPoints(db, r) : 0,
      position: r.position || null,
      early: !!r.earlyRegistration,
    });
  }
  rows.sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.eventId - b.eventId);

  // attendance + streaks (only events that are already over count)
  const decided = rows.filter((x) => x.status === "attended" || x.status === "missed");
  let cur = 0, best = 0, run = 0, perfectRun = 0;
  for (const x of decided) {
    if (x.status === "attended") { run++; if (run > best) best = run; } else run = 0;
  }
  cur = run;
  const attended = decided.filter((x) => x.status === "attended").length;
  const missed = decided.length - attended;
  perfectRun = missed === 0 ? attended : 0;
  const rate = decided.length ? Math.round((attended / decided.length) * 100) : null;

  // per sport
  const table = pointsBySport(db, deps);
  const sportMap = new Map();
  for (const x of rows) {
    if (x.status === "waitlist" || x.status === "upcoming") continue;
    const k = sportKey(x.ev);
    const s = sportMap.get(k) || { key: k, label: x.sport, attended: 0, missed: 0, points: 0 };
    if (x.status === "attended") { s.attended++; s.points += x.points; } else s.missed++;
    sportMap.set(k, s);
  }
  const sports = [...sportMap.values()].map((s) => {
    const ranked = rankedList(table.get(s.key) || new Map(), db, true);
    const pos = ranked.findIndex((r) => r.mn === mn);
    return Object.assign(s, {
      level: levelFor(s.points),
      rank: pos >= 0 ? pos + 1 : null,
      of: ranked.length,
    });
  }).sort((a, b) => b.points - a.points || b.attended - a.attended);

  // tournaments
  const myRegIds = new Set(myRegs.filter((r) => !r.waitlisted).map((r) => r.id));
  const tournaments = [];
  for (const t of db.tournaments || []) {
    const ev = evById.get(t.eventId);
    if (!ev || !deps.tournamentIsGenerated(t)) continue;
    const ents = deps.tournamentEntrants(db, t, true);
    const mine = new Set(ents.filter((e) => e.registrationIds.some((id) => myRegIds.has(id))).map((e) => e.id));
    if (!mine.size) continue;
    const rec = matchRecord(t, mine);
    let finish = null;
    for (const s of t.standings || []) if (mine.has(s.entrantId) && (finish == null || s.rank < finish)) finish = s.rank;
    tournaments.push({
      eventId: ev.id, nameEn: ev.nameEn || "", nameAr: ev.nameAr || "", date: ev.date || "", sport: sportLabel(ev),
      played: rec.played, won: rec.won, lost: rec.lost, drawn: rec.drawn,
      finish, done: t.status === "completed",
    });
  }
  tournaments.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const record = tournaments.reduce((acc, x) => {
    acc.tournaments++;
    acc.matches += x.played; acc.wins += x.won; acc.losses += x.lost; acc.draws += x.drawn;
    if (x.done && x.finish === 1) acc.titles++;
    if (x.done && x.finish && x.finish <= 3) acc.podiums++;
    return acc;
  }, { tournaments: 0, matches: 0, wins: 0, losses: 0, draws: 0, titles: 0, podiums: 0 });
  record.winRate = record.matches ? Math.round((record.wins / record.matches) * 100) : null;

  // badges
  const ctx = {
    attended, bestStreak: best, perfectRun,
    earlyAttended: rows.filter((x) => x.status === "attended" && x.early).length,
    sportsPlayed: sports.filter((s) => s.attended > 0).length,
    wins: record.wins, podiums: record.podiums, titles: record.titles,
    goldSports: sports.filter((s) => s.level.index >= 3).length,
    topThreeSports: sports.filter((s) => s.rank && s.rank <= 3).length,
  };
  const badges = evaluateBadges(ctx);
  const nextUp = badges.filter((b) => !b.earned).sort((a, b) => b.current / b.target - a.current / a.target)[0] || null;

  const totalPoints = rows.reduce((s, x) => s + x.points, 0);
  return {
    member: { name: member.name, nickname: member.nickname || "", uid: member.uid || null, hideFromChampions: !!member.hideFromChampions },
    totals: {
      registered: rows.filter((x) => x.status !== "waitlist").length,
      attended, missed,
      upcoming: rows.filter((x) => x.status === "upcoming").length,
      rate, points: totalPoints,
    },
    streak: { current: cur, best },
    sports,
    record,
    tournaments: tournaments.slice(0, 30),
    badges,
    nextUp: nextUp ? nextUp.id : null,
    timeline: rows.slice().reverse().slice(0, 60).map((x) => ({
      eventId: x.eventId, nameEn: x.nameEn, nameAr: x.nameAr, date: x.date, sport: x.sport,
      status: x.status, points: x.points, position: x.position,
    })),
    levels: LEVELS.map((l) => ({ id: l.id, min: l.min })),
  };
}

// ---- Champions page ----------------------------------------------------------
function championsFor(db, deps) {
  const table = pointsBySport(db, deps);
  const evById = new Map(db.events.map((e) => [e.id, e]));
  const labels = new Map(); // sportKey -> display label
  for (const e of db.events) {
    const k = sportKey(e);
    if (!labels.has(k) && sportLabel(e)) labels.set(k, sportLabel(e));
  }

  // tournament podiums
  const podiums = new Map(); // sportKey -> [..]
  for (const t of db.tournaments || []) {
    if (t.status !== "completed" || !Array.isArray(t.standings) || !t.standings.length) continue;
    const ev = evById.get(t.eventId);
    if (!ev) continue;
    const ents = deps.tournamentEntrants(db, t, true);
    const byId = new Map(ents.map((e) => [e.id, e]));
    const labelOf = (id) => {
      const e = byId.get(id);
      if (!e) return null;
      // a member who switched the Champions page off is shown as a private player
      const hidden = e.registrationIds.some((rid) => {
        const reg = db.registrations.find((r) => r.id === rid);
        return reg && !reg.dependentName && (db.members[reg.membershipNumber] || {}).hideFromChampions;
      });
      return hidden ? "" : e.label;
    };
    const place = (rank) => t.standings.filter((s) => s.rank === rank).map((s) => labelOf(s.entrantId)).filter((x) => x !== null);
    const first = place(1), second = place(2), third = place(3);
    if (!first.length) continue;
    const k = sportKey(ev);
    if (!podiums.has(k)) podiums.set(k, []);
    podiums.get(k).push({
      eventId: ev.id, nameEn: ev.nameEn || "", nameAr: ev.nameAr || "", date: ev.date || "",
      first, second, third, team: t.mode === "team",
    });
  }

  const keys = new Set([...table.keys(), ...podiums.keys()]);
  const sports = [];
  for (const k of keys) {
    const top = rankedList(table.get(k) || new Map(), db, false).slice(0, 3).map((r, i) => ({
      rank: i + 1,
      name: deps.publicDisplayName(db, r.mn),
      points: r.points,
      attended: r.attended,
      level: levelFor(r.points).id,
    }));
    const pods = (podiums.get(k) || []).sort((a, b) => String(b.date).localeCompare(String(a.date)) || b.eventId - a.eventId).slice(0, 6);
    if (!top.length && !pods.length) continue;
    sports.push({ key: k, label: labels.get(k) || "", top, podiums: pods });
  }
  sports.sort((a, b) => (b.top[0] ? b.top[0].points : 0) - (a.top[0] ? a.top[0].points : 0));
  return { sports, levels: LEVELS.map((l) => ({ id: l.id, min: l.min })), generatedAt: new Date().toISOString() };
}

module.exports = { journeyFor, championsFor, levelFor, matchRecord, LEVELS, BADGES };
