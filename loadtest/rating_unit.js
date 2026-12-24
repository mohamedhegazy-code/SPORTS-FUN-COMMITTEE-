"use strict";
// Unit tests for rating.js (Elo + rating-based seeding). No server needed: node loadtest/rating_unit.js
const R = require("../rating");
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) pass++; else { fail++; console.log("FAIL:", l, x === undefined ? "" : JSON.stringify(x).slice(0, 300)); } };
const near = (a, b, e = 0.01) => Math.abs(a - b) <= e;

// ---- a tiny fake db ----------------------------------------------------------------------------
let rid = 0;
function mk() {
  const db = { events: [], registrations: [], tournaments: [], members: {} };
  let eid = 0;
  db.addEvent = (date, sport = "Padel") => { const e = { id: ++eid, date, sport }; db.events.push(e); return e; };
  db.reg = (ev, mn, dep) => { const r = { id: ++rid, eventId: ev.id, membershipNumber: mn, dependentId: dep == null ? null : dep, waitlisted: false }; db.registrations.push(r); return r; };
  return db;
}
const deps = {
  tournamentIsGenerated: (t) => !!(t.groups || t.knockout || t.swiss),
  tournamentEntrants: (db, t) => t.mode === "team"
    ? t.teams.map((x) => ({ id: x.id, registrationIds: x.memberIds }))
    : db.registrations.filter((r) => r.eventId === t.eventId && !r.waitlisted).map((r) => ({ id: "reg" + r.id, registrationIds: [r.id] })),
};
const pk = (mn) => `${mn}|`;
// ratings are memoised per db object (one per request in production); these tests mutate the same object
const calc = (db) => { R.invalidate(db); return R.computeRatings(db, deps); };
const rating = (db, sport, mn) => { const p = R.lookup(calc(db), sport, pk(mn)); return p ? p.rating : null; };

// knockout of two: a beats b
function duel(db, ev, mnA, mnB, aWins = true, extra = {}) {
  const ra = db.registrations.find((r) => r.eventId === ev.id && r.membershipNumber === mnA) || db.reg(ev, mnA);
  const rb = db.registrations.find((r) => r.eventId === ev.id && r.membershipNumber === mnB) || db.reg(ev, mnB);
  db.tournaments.push({ eventId: ev.id, mode: "individual", format: "knockout", knockout: { rounds: [[{ a: "reg" + ra.id, b: "reg" + rb.id, winnerId: aWins ? "reg" + ra.id : "reg" + rb.id }]] }, ...extra });
}

// ---- 1. the formula ----------------------------------------------------------------------------
ok(R.expected(1000, 1000) === 0.5, "equal ratings -> 50%");
ok(near(R.expected(1400, 1000), 0.9091, 0.0005), "400 points ahead -> 90.9%", R.expected(1400, 1000));
ok(near(R.expected(1000, 1400), 0.0909, 0.0005), "400 points behind -> 9.1%");
for (const d of [0, 37, 120, 400, 800]) ok(near(R.expected(1000 + d, 1000) + R.expected(1000, 1000 + d), 1, 1e-12), `win chances add to 100% (gap ${d})`);
ok(R.kFor(0) === 40 && R.kFor(9) === 40 && R.kFor(10) === 28 && R.kFor(29) === 28 && R.kFor(30) === 20 && R.kFor(500) === 20, "K schedule 40 / 28 / 20");

// ---- 2. one match, then a rematch ---------------------------------------------------------------
{
  const db = mk();
  duel(db, db.addEvent("2026-01-01"), "A", "B", true);
  ok(rating(db, "padel", "A") === 1020 && rating(db, "padel", "B") === 980, "1000 v 1000: winner +20, loser -20");
  duel(db, db.addEvent("2026-02-01"), "B", "A", true); // B beats A in a later tournament
  const eB = R.expected(980, 1020);
  ok(near(rating(db, "padel", "B"), 980 + 40 * (1 - eB)) && near(rating(db, "padel", "A"), 1020 + 40 * (0 - (1 - eB))), "rematch uses the ratings from before it (hand-calculated)", [rating(db, "padel", "A"), rating(db, "padel", "B")]);
  ok(near(rating(db, "padel", "A") + rating(db, "padel", "B"), 2000), "points are only moved between players (sum stays 2000)");
  const p = R.lookup(calc(db), "padel", pk("A"));
  ok(p.games === 2 && p.wins === 1 && p.losses === 1 && p.history.length === 2 && p.peak === 1020, "games / record / peak / history", p);
}
// the earlier of two tournaments counts first, whatever order they were created in
{
  const db = mk();
  const late = db.addEvent("2026-03-01"), early = db.addEvent("2026-01-01");
  duel(db, late, "B", "A", true);
  duel(db, early, "A", "B", true);
  const db2 = mk();
  duel(db2, db2.addEvent("2026-01-01"), "A", "B", true);
  duel(db2, db2.addEvent("2026-03-01"), "B", "A", true);
  ok(near(rating(db, "padel", "A"), rating(db2, "padel", "A")) && near(rating(db, "padel", "B"), rating(db2, "padel", "B")), "tournaments are processed by event date, not by creation order");
}
// draws, forfeits, byes
{
  const db = mk();
  const ev = db.addEvent("2026-01-01");
  const a = db.reg(ev, "A"), b = db.reg(ev, "B"), c = db.reg(ev, "C");
  db.tournaments.push({ eventId: ev.id, mode: "individual", format: "swiss", swiss: { rounds: [
    { number: 1, pairings: [{ a: "reg" + a.id, b: "reg" + b.id, result: "1/2-1/2" }, { a: "reg" + c.id, b: null, result: "bye" }] },
    { number: 2, pairings: [{ a: "reg" + a.id, b: "reg" + c.id, result: "1-0f" }] },
  ] } });
  ok(rating(db, "padel", "A") === 1000 && rating(db, "padel", "B") === 1000, "a draw between equals changes nothing");
  const pa = R.lookup(calc(db), "padel", pk("A"));
  ok(pa.games === 1 && pa.draws === 1, "forfeits and byes are not games", pa);
  ok(rating(db, "padel", "C") === null, "a player with only a bye / forfeit has no rating");
}

// ---- 3. a tournament is ONE rating period (order of entering results is irrelevant) ---------------
{
  const mkGroup = (reverse) => {
    const db = mk();
    const ev = db.addEvent("2026-01-01");
    const regs = ["A", "B", "C", "D"].map((m) => db.reg(ev, m));
    const id = (i) => "reg" + regs[i].id;
    let matches = [];
    for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) matches.push({ a: id(i), b: id(j), result: { winnerId: id(i) } }); // lower letter always wins
    if (reverse) matches = matches.reverse();
    db.tournaments.push({ eventId: ev.id, mode: "individual", format: "groups", groups: [{ entrantIds: [0, 1, 2, 3].map(id), matches }] });
    return db;
  };
  const x = mkGroup(false), y = mkGroup(true);
  const same = ["A", "B", "C", "D"].every((m) => near(rating(x, "padel", m), rating(y, "padel", m), 1e-9));
  ok(same, "reversing the order of the matches gives identical ratings");
  const r = ["A", "B", "C", "D"].map((m) => rating(x, "padel", m));
  ok(r[0] > r[1] && r[1] > r[2] && r[2] > r[3], "round-robin: more wins -> higher rating", r);
  ok(near(r.reduce((s, v) => s + v, 0), 4000), "ratings of a round-robin sum to the starting total", r);
  ok(near(r[0], 1060) && near(r[1], 1020) && near(r[2], 980) && near(r[3], 940), "hand-calculated: +60 / +20 / -20 / -60", r);
}

// ---- 4. teams ----------------------------------------------------------------------------------
{
  const db = mk();
  // strengthen A and B first (they beat C and D in an earlier tournament)
  const e0 = db.addEvent("2026-01-01");
  duel(db, e0, "A", "C", true); duel(db, e0, "B", "D", true);
  // (duel pushes two tournaments for the same event: fine for a fake db - they merge into one sport table)
  const ev = db.addEvent("2026-02-01");
  const rs = ["A", "B", "C", "D"].map((m) => db.reg(ev, m));
  db.tournaments.push({ eventId: ev.id, mode: "team", format: "knockout",
    teams: [{ id: "t1", memberIds: [rs[0].id, rs[1].id] }, { id: "t2", memberIds: [rs[2].id, rs[3].id] }],
    knockout: { rounds: [[{ a: "t2", b: "t1", winnerId: "t2" }]] } });
  const before = { A: 1020, B: 1020, C: 980, D: 980 };
  const e = R.expected(980, 1020); // weaker team t2 beats stronger team t1: upset
  ok(near(rating(db, "padel", "C"), 980 + 40 * (1 - e)) && near(rating(db, "padel", "D"), 980 + 40 * (1 - e)), "both players of the winning team get the team's gain");
  ok(near(rating(db, "padel", "A"), 1020 - 40 * (1 - e)) && near(rating(db, "padel", "A"), rating(db, "padel", "B")), "both players of the losing team get the same loss");
  void before;
}

// ---- 5. sports are separate; dependents are separate people ------------------------------------------
{
  const db = mk();
  duel(db, db.addEvent("2026-01-01", "Padel"), "A", "B", true);
  ok(rating(db, "tennis", "A") === null, "no rating in a sport never played");
  const ev = db.addEvent("2026-01-02", "Padel ");
  const p = db.reg(ev, "A"), kid = db.reg(ev, "A", 7);
  db.tournaments.push({ eventId: ev.id, mode: "individual", format: "knockout", knockout: { rounds: [[{ a: "reg" + p.id, b: "reg" + kid.id, winnerId: "reg" + kid.id }]] } });
  const t = calc(db);
  ok(R.lookup(t, "padel", "A|7").rating > 1000 && R.lookup(t, "padel", "A|7").games === 1, "a dependent has their own rating (and 'Padel ' = 'padel')");
  ok(R.lookup(t, "padel", "A|").games === 2, "the parent's own rating is separate");
}

// ---- 6. seeding ----------------------------------------------------------------------------------
{
  const db = mk();
  const ev = db.addEvent("2026-01-01");
  // build a field with known strengths via a round robin among 6 (lower number always wins)
  const names = ["P1", "P2", "P3", "P4", "P5", "P6"];
  const regs = names.map((m) => db.reg(ev, m));
  const id = (i) => "reg" + regs[i].id;
  const matches = [];
  for (let i = 0; i < 6; i++) for (let j = i + 1; j < 6; j++) matches.push({ a: id(i), b: id(j), result: { winnerId: id(i) } });
  db.tournaments.push({ eventId: ev.id, mode: "individual", format: "groups", groups: [{ entrantIds: names.map((_, i) => id(i)), matches }] });
  // next tournament: the same six plus four newcomers
  const ev2 = db.addEvent("2026-02-01");
  const regs2 = [...names, "N1", "N2", "N3", "N4"].map((m) => db.reg(ev2, m));
  const t2 = { eventId: ev2.id, mode: "individual", format: "knockout" };
  const ents = deps.tournamentEntrants(db, t2);
  const table = calc(db);
  const a = R.seedByRating(db, t2, ev2, ents, table);
  const nameOf = (eid) => regs2.find((r) => "reg" + r.id === eid).membershipNumber;
  ok(a.order.slice(0, 3).map(nameOf).join() === "P1,P2,P3", "top three are P1, P2, P3");
  ok(a.order.every((e, i) => i === 0 || a.info.get(a.order[i - 1]).rating >= a.info.get(e).rating), "seed order is non-increasing in rating", a.order.map((e) => a.info.get(e).rating));
  ok(a.order.filter((e) => a.info.get(e).unrated).length === 4 && a.order.filter((e) => a.info.get(e).unrated).every((e) => a.info.get(e).rating === 1000), "the four newcomers are flagged unrated and sit at 1000");
  ok(a.order.indexOf(a.order.find((e) => nameOf(e) === "P6")) > a.order.indexOf(a.order.find((e) => a.info.get(e).unrated)), "a rated player who lost most games (P6, 900) ranks below an unrated newcomer (1000)");
  ok(a.info.get(a.order[0]).provisional === true && a.info.get(a.order[0]).games === 5, "5 games = still provisional");
  const b = R.seedByRating(db, t2, ev2, ents, table);
  ok(a.order.join() === b.order.join(), "same input -> same order (ties are broken by a fixed hash)");
  const ents20 = Array.from({ length: 20 }, (_, i) => ({ id: "x" + i, registrationIds: [] }));
  const tied = R.seedByRating(db, { eventId: 99 }, ev2, ents20, table).order;
  ok(tied.join() !== ents20.map((e) => e.id).join() && new Set(tied).size === 20, "all-equal ratings are NOT left in registration order");
}
ok(JSON.stringify([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => R.snakeIndex(i, 4))) === "[0,1,2,3,3,2,1,0,0,1]", "snake draw order 1..G, G..1, 1..G");
ok(JSON.stringify(R.bracketSlots(8)) === "[1,8,4,5,2,7,3,6]", "bracket slots for 8");
{
  // 16 players rated 2000..1250 into 4 groups: the snake deal is far more even than a plain deal
  const order = Array.from({ length: 16 }, (_, i) => "p" + i);
  const info = new Map(order.map((id, i) => [id, { rating: 2000 - i * 50, provisional: false, unrated: false }]));
  const pv = R.seedingPreview({ format: "groups", numGroups: 4, snakeDraw: true }, order, info, (x) => x);
  ok(pv.type === "groups" && pv.method === "snake" && pv.groups.length === 4 && pv.groups.every((g) => g.members.length === 4), "preview: 4 groups of 4");
  ok(pv.spread < pv.plainSpread && pv.spread === pv.snakeSpread, "snake spread < plain spread", { s: pv.spread, p: pv.plainSpread });
  ok(pv.spread === 0, "for evenly spaced ratings the snake draw gives groups with identical averages", pv.groups.map((g) => g.avg));
  const pp = R.seedingPreview({ format: "groups", numGroups: 4, snakeDraw: false }, order, info, (x) => x);
  ok(pp.method === "plain" && pp.spread === pp.plainSpread && pp.spread > 100, "without snake the preview shows the plain deal", pp.spread);
  const ko = R.seedingPreview({ format: "knockout" }, order.slice(0, 6), info, (x) => x);
  ok(ko.size === 8 && ko.pairs.length === 4, "bracket of 6 -> size 8, 4 first-round slots");
  ok(ko.pairs[0].bye && ko.pairs[0].a.seed === 1 && ko.pairs[0].b === null, "seed 1 gets a bye");
  const real = ko.pairs.find((p) => !p.bye);
  ok(real.chanceA === Math.round(R.expected(real.a.rating, real.b.rating) * 100) && real.chanceA > 50, "win chance for the stronger seed", real);
  ok(R.seedingPreview({ format: "swiss" }, order, info, (x) => x).type === "swiss", "swiss has no preview");
}

// ---- 7. member view -----------------------------------------------------------------------------
{
  const db = mk();
  for (let i = 0; i < 6; i++) duel(db, db.addEvent(`2026-0${i + 1}-01`), "ME", "O" + i, true);
  for (let i = 0; i < 3; i++) duel(db, db.addEvent(`2026-0${i + 7}-01`), "X", "Y" + i, true);
  const mine = (R.invalidate(db), R.ratingsForMember)(db, { membershipNumber: "ME" }, deps);
  ok(mine.length === 1 && mine[0].sport === "Padel" && mine[0].games === 6 && mine[0].rank === 1 && mine[0].of >= 1, "member view: sport, games, rank 1", mine);
  ok(mine[0].history.length === 6 && mine[0].history[5].rating === mine[0].rating, "history ends at the current rating");
  const few = (R.invalidate(db), R.ratingsForMember)(db, { membershipNumber: "X" }, deps);
  ok(few[0].games === 3 && few[0].rank === null && few[0].provisional === true, "under 5 games: no rank yet, provisional", few[0]);
  ok((R.invalidate(db), R.ratingsForMember)(db, { membershipNumber: "nobody" }, deps).length === 0, "no games -> empty");
}

// ---- 8. speed: 1000 players, 5 tournaments of 1000 (about 5000 matches) -----------------------------
{
  const db = mk();
  const N = 1000;
  for (let k = 0; k < 5; k++) {
    const ev = db.addEvent(`2026-0${k + 1}-01`);
    const regs = Array.from({ length: N }, (_, i) => db.reg(ev, "M" + i));
    const matches = [];
    for (let i = 0; i < N; i += 2) matches.push({ a: "reg" + regs[i].id, b: "reg" + regs[i + 1].id, result: { winnerId: "reg" + regs[i + (k + i) % 2].id } });
    for (let i = 0; i < N; i += 4) matches.push({ a: "reg" + regs[i].id, b: "reg" + regs[i + 2].id, result: { winnerId: "reg" + regs[i].id } });
    db.tournaments.push({ eventId: ev.id, mode: "individual", format: "groups", groups: [{ entrantIds: [], matches }] });
  }
  const ev = db.addEvent("2026-07-01");
  for (let i = 0; i < N; i++) db.reg(ev, "M" + i);
  const t = { eventId: ev.id, mode: "individual", format: "groups", numGroups: 250, snakeDraw: true };
  const t0 = Date.now();
  const table = calc(db);
  const ents = deps.tournamentEntrants(db, t);
  const regs = R.regMap(db);
  const seeded = R.seedByRating(db, t, ev, ents, table);
  const info = new Map(ents.map((e) => [e.id, R.entrantStrength(regs, ev, e, table)]));
  const pv = R.seedingPreview(t, seeded.order, info, (x) => x);
  const ms = Date.now() - t0;
  ok(ms < 3000, `ratings + seeding + preview for 1000 players / ~6250 matches in ${ms} ms (limit 3000)`, ms);
  ok(pv.groups.length === 250 && pv.spread <= pv.plainSpread, "250 groups, snake no worse than plain", [pv.spread, pv.plainSpread]);
}

console.log(`\nrating_unit: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
