"use strict";
// Ratings + rating-based seeding through the real HTTP API.
// Usage: BASE_URL=http://localhost:3951 node loadtest/rating_e2e.js     (writes /tmp/rating_seed.json for the UI test)
const fs = require("fs");
const BASE = process.env.BASE_URL || "http://localhost:3951";
const ADMIN_USER = process.env.ADMIN_USER || "e2eadmin";
const ADMIN_PASS = process.env.ADMIN_PASS || "E2ETest!2026xyz";
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) pass++; else { fail++; console.log("FAIL:", l, x === undefined ? "" : JSON.stringify(x).slice(0, 400)); } };
const section = (s) => console.log("\n=== " + s + " ===");
const stamp = Date.now().toString(36);
// DEMO=1: realistic names and the sport "Padel", for screenshots / documents (never used by the normal suites)
const DEMO = process.env.DEMO === "1";
const DEMO_NAMES = { R1: "Ahmed Hassan", R2: "Omar Khaled", R3: "Youssef Adel", R4: "Karim Samir", R5: "Mostafa Ali", R6: "Tarek Nabil", R7: "Hossam Fathy", R8: "Mahmoud Ezz", N1: "Ali Mansour", N2: "Sherif Wael", N3: "Amr Salah", N4: "Ziad Hany", F1: "Khaled Reda", F2: "Nour Essam" };
const personName = (nm) => (DEMO ? DEMO_NAMES[nm] : `Rate ${nm}`);
const today = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });

const newJar = () => ({});
function applySetCookies(jar, res) {
  for (const raw of (typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [])) {
    const [pair] = raw.split(";"); const eq = pair.indexOf("=");
    if (eq > 0) jar[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
}
async function api(path, { method = "GET", body, jar, isForm = false } = {}) {
  jar = jar || newJar();
  const headers = {};
  const ck = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
  if (ck) headers.Cookie = ck;
  if (!["GET", "HEAD"].includes(method) && jar.csrfToken) headers["X-CSRF-Token"] = jar.csrfToken;
  let b;
  if (body !== undefined) { if (isForm) b = body; else { headers["Content-Type"] = "application/json"; b = JSON.stringify(body); } }
  const res = await fetch(BASE + path, { method, headers, body: b, redirect: "manual" });
  applySetCookies(jar, res);
  let json = null; try { json = await res.json(); } catch (e) { /* none */ }
  return { status: res.status, json, jar };
}
const prime = async (jar) => { await api("/", { jar }); return jar; };

(async () => {
  const admin = await prime(newJar());
  let r = await api("/api/auth/staff-login", { method: "POST", jar: admin, body: { username: ADMIN_USER, password: ADMIN_PASS } });
  ok(r.status === 200, "admin login");

  const sport = DEMO ? "Padel" : "RatingSport" + stamp;
  const mkEvent = async (name, spt = sport) => {
    const f = new FormData(); f.set("nameEn", DEMO ? name : `${name} ${stamp}`); f.set("nameAr", DEMO ? name : `${name} ${stamp}`); f.set("sport", spt); f.set("date", today); f.set("allowDuplicate", "true");
    const x = await api("/api/events", { method: "POST", jar: admin, body: f, isForm: true });
    return x.json.id;
  };
  const players = []; // skill order: index 0 is the strongest
  const names = [...Array.from({ length: 8 }, (_, i) => "R" + (i + 1)), ...Array.from({ length: 4 }, (_, i) => "N" + (i + 1))];
  for (const nm of names) {
    const jar = await prime(newJar());
    const mn = `RT${nm}${stamp}`;
    const s = await api("/api/auth/signup", { method: "POST", jar, body: { membershipNumber: mn, name: personName(nm), password: "abc12345", phone: "0100" + String(Math.floor(Math.random() * 1e7)).padStart(7, "0"), agreeTerms: true, recoveryPin: "Secret#1x", memberType: "main", birthDate: "1990-06-15" } });
    ok(s.status === 200 || s.status === 201, "signup " + nm, s.json);
    players.push({ nm, mn, jar });
  }
  const register = async (eventId, plist) => {
    const map = {}; // entrantId -> skill index
    for (const p of plist) {
      const x = await api("/api/register", { method: "POST", jar: p.jar, body: { eventId } });
      const id = (x.json.registration && x.json.registration.id) || x.json.id;
      if (!id) console.log("register failed", p.nm, x.json);
      map["reg" + id] = players.indexOf(p);
    }
    return map;
  };
  const skill = (map, a, b) => map[a] < map[b]; // true when a is the better player

  async function playGroups(eventId, t, map) {
    for (const g of t.groups) for (const m of g.matches) {
      const aWins = skill(map, m.a, m.b);
      const x = await api(`/api/admin/tournaments/${eventId}/group-result`, { method: "PUT", jar: admin, body: { matchId: m.id, scoreA: aWins ? 2 : 0, scoreB: aWins ? 0 : 2 } });
      if (x.status !== 200) console.log("group result failed", x.json);
      t = x.json.tournament;
    }
    return t;
  }

  // ---------------------------------------------------------------------------------------------
  section("1. First tournament: 8 players, knockout, the better player always wins");
  const ev1 = await mkEvent("Rating T1");
  const map1 = await register(ev1, players.slice(0, 8));
  r = await api(`/api/admin/tournaments/${ev1}`, { method: "POST", jar: admin, body: { mode: "individual", format: "knockout", courts: 2, matchMinutes: 10, startTime: "09:00", winPoints: 3, drawPoints: 1, lossPoints: 0, availableHours: 6 } });
  ok(r.status === 201, "create knockout tournament", r.json);
  const seed0 = await api(`/api/admin/tournaments/${ev1}/seeding`, { jar: admin });
  ok(seed0.status === 200 && seed0.json.sport === sport && Object.values(seed0.json.ratings).every((x) => x.rating === 1000 && x.unrated), "before any results: everybody 1000 and unrated", seed0.json);
  ok(seed0.json.preview && seed0.json.preview.type === "bracket" && seed0.json.preview.size === 8, "preview is an 8-slot bracket");
  r = await api(`/api/admin/tournaments/${ev1}/generate`, { method: "POST", jar: admin });
  ok(r.status === 200, "generate", r.json);
  let t = r.json.tournament;
  for (let ri = 0; ri < t.knockout.rounds.length; ri++) {
    for (const m of t.knockout.rounds[ri]) {
      if (m.bye || m.winnerId || !m.a || !m.b) continue;
      const aWins = skill(map1, m.a, m.b);
      const x = await api(`/api/admin/tournaments/${ev1}/knockout-result`, { method: "PUT", jar: admin, body: { roundIndex: ri, matchId: m.id, scoreA: aWins ? 1 : 0, scoreB: aWins ? 0 : 1 } });
      if (x.status !== 200) console.log("ko result failed", x.json);
      t = x.json.tournament;
    }
  }
  ok(t.status === "completed", "first tournament completed", t.status);

  // ---------------------------------------------------------------------------------------------
  section("2. Second tournament (groups): ratings now exist, seed by rating");
  const ev2 = await mkEvent("Rating T2");
  const map2 = await register(ev2, players);
  r = await api(`/api/admin/tournaments/${ev2}`, { method: "POST", jar: admin, body: { mode: "individual", format: "groups", numGroups: 3, advancePerGroup: 2 } });
  ok(r.status === 201, "create groups tournament", r.json);
  const s1 = await api(`/api/admin/tournaments/${ev2}/seeding`, { jar: admin });
  const rat = s1.json.ratings;
  const entOf = (idx) => Object.keys(map2).find((k) => map2[k] === idx);
  ok(rat[entOf(0)].rating > rat[entOf(1)].rating && rat[entOf(1)].rating > 1000 && !rat[entOf(0)].unrated, "R1 > R2 > 1000 after the first tournament", [rat[entOf(0)], rat[entOf(1)]]);
  ok(rat[entOf(7)].rating < 1000 && rat[entOf(7)].games === 1, "R8 (lost once) is below 1000 with 1 game");
  ok([8, 9, 10, 11].every((i) => rat[entOf(i)].unrated && rat[entOf(i)].rating === 1000), "newcomers N1-N4 are unrated at 1000");
  ok(s1.json.preview.type === "groups" && s1.json.preview.method === "plain" && s1.json.snakeDraw === false, "before seeding by rating: plain deal, snake off");
  ok(s1.json.preview.snakeSpread <= s1.json.preview.plainSpread, "the snake draw would be at least as even as the plain deal", [s1.json.preview.snakeSpread, s1.json.preview.plainSpread]);

  // permissions
  const anon = await api(`/api/admin/tournaments/${ev2}/seeding`);
  ok(anon.status === 401 || anon.status === 403, "anonymous cannot read ratings/seeding", anon.status);
  const memberTry = await api(`/api/admin/tournaments/${ev2}/seed-by-rating`, { method: "POST", jar: players[0].jar });
  ok(memberTry.status === 401 || memberTry.status === 403, "a member cannot seed", memberTry.status);
  const nope = await api(`/api/admin/tournaments/999999/seeding`, { jar: admin });
  ok(nope.status === 404 || nope.status === 403, "unknown event -> 404/403", nope.status);

  r = await api(`/api/admin/tournaments/${ev2}/seed-by-rating`, { method: "POST", jar: admin });
  ok(r.status === 200 && r.json.tournament.snakeDraw === true && r.json.seeding.snakeDraw === true, "seed-by-rating: ok, snake draw switched on", r.json && r.json.seeding && r.json.seeding.snakeDraw);
  const order = r.json.tournament.seedOrder;
  const seededPreview = r.json.seeding.preview;
  const ratings = r.json.seeding.ratings;
  ok(order.length === 12 && new Set(order).size === 12, "seed order is a permutation of all 12 entrants");
  ok(order.every((e, i) => i === 0 || ratings[order[i - 1]].rating >= ratings[e].rating), "seed order is non-increasing in rating", order.map((e) => ratings[e].rating));
  ok(order[0] === entOf(0) && order[1] === entOf(1), "R1 is seed 1 and R2 is seed 2");
  ok(r.json.seeding.preview.method === "snake" && r.json.seeding.preview.spread <= r.json.seeding.preview.plainSpread, "preview now reports the snake draw", r.json.seeding.preview);
  const again = await api(`/api/admin/tournaments/${ev2}/seed-by-rating`, { method: "POST", jar: admin });
  ok(again.json.tournament.seedOrder.join() === order.join(), "clicking again gives the same order (deterministic ties)");

  r = await api(`/api/admin/tournaments/${ev2}/generate`, { method: "POST", jar: admin });
  ok(r.status === 200, "generate groups", r.json);
  t = r.json.tournament;
  const gi = (id) => t.groups.findIndex((g) => g.entrantIds.includes(id));
  ok(gi(order[0]) === 0 && gi(order[1]) === 1 && gi(order[2]) === 2, "seeds 1, 2, 3 go to groups A, B, C");
  ok(gi(order[3]) === 2 && gi(order[4]) === 1 && gi(order[5]) === 0, "SNAKE: seeds 4, 5, 6 go to C, B, A (a plain deal would give A, B, C)", [gi(order[3]), gi(order[4]), gi(order[5])]);
  ok(t.groups.every((g) => g.entrantIds.length === 4), "three groups of four");
  const real = t.groups.map((g) => g.entrantIds.reduce((s, id) => s + ratings[id].rating, 0) / 4);
  const realSpread = Math.round(Math.max(...real) - Math.min(...real));
  ok(Math.abs(realSpread - seededPreview.spread) <= 1, "the real groups' spread equals the preview's spread", [realSpread, seededPreview.spread]);
  const after = await api(`/api/admin/tournaments/${ev2}/seed-by-rating`, { method: "POST", jar: admin });
  ok(after.status === 400, "cannot seed by rating once the draw is made", after.json);
  t = await playGroups(ev2, t, map2);

  // ---------------------------------------------------------------------------------------------
  section("3. Preview = the real draw (knockout)");
  const ev3 = await mkEvent("Rating T3");
  const six = players.slice(0, 6);
  await register(ev3, six);
  r = await api(`/api/admin/tournaments/${ev3}`, { method: "POST", jar: admin, body: { mode: "individual", format: "knockout", courts: 2, matchMinutes: 10, startTime: "09:00", winPoints: 3, drawPoints: 1, lossPoints: 0, availableHours: 6 } });
  ok(r.status === 201, "create 6-player knockout");
  r = await api(`/api/admin/tournaments/${ev3}/seed-by-rating`, { method: "POST", jar: admin });
  const pv = r.json.seeding.preview;
  ok(pv.type === "bracket" && pv.size === 8 && pv.pairs.length === 4, "bracket of 6 -> size 8");
  ok(pv.pairs.filter((p) => p.bye).length === 2 && pv.pairs[0].bye && pv.pairs[0].a.seed === 1, "two byes, the top seed gets one");
  const gen = await api(`/api/admin/tournaments/${ev3}/generate`, { method: "POST", jar: admin });
  const r0 = gen.json.tournament.knockout.rounds[0];
  ok(pv.pairs.every((p, i) => (p.a ? p.a.id : null) === r0[i].a && (p.b ? p.b.id : null) === r0[i].b), "every preview pair matches the generated first round", [pv.pairs.map((p) => [p.a && p.a.id, p.b && p.b.id]), r0.map((m) => [m.a, m.b])]);
  const live = pv.pairs.find((p) => !p.bye);
  ok(live.chanceA >= 1 && live.chanceA <= 99 && live.chanceA + 0 === Math.round(1 / (1 + Math.pow(10, (live.b.rating - live.a.rating) / 400)) * 100), "win chance matches the Elo formula", live);

  // ---------------------------------------------------------------------------------------------
  section("4. Other tournament types and guards");
  const evc = await mkEvent("Rating Casual");
  await register(evc, players.slice(0, 3));
  r = await api(`/api/admin/tournaments/${evc}`, { method: "POST", jar: admin, body: { mode: "individual", format: "casual" } });
  const cs = await api(`/api/admin/tournaments/${evc}/seeding`, { jar: admin });
  ok(cs.status === 400, "casual sessions have no seeding", cs.status);
  const evs = await mkEvent("Rating Swiss");
  await register(evs, players.slice(0, 6));
  r = await api(`/api/admin/tournaments/${evs}`, { method: "POST", jar: admin, body: { mode: "individual", format: "swiss", swissRounds: 3 } });
  const sw = await api(`/api/admin/tournaments/${evs}/seed-by-rating`, { method: "POST", jar: admin });
  const swR = sw.json.seeding.ratings, swOrder = sw.json.tournament.seedOrder;
  ok(sw.status === 200 && sw.json.seeding.preview.type === "swiss", "swiss: seeding works, no bracket preview", sw.status);
  ok(swOrder.every((e, i) => i === 0 || swR[swOrder[i - 1]].rating >= swR[e].rating), "swiss seed order is by rating (round 1 pairs top half against bottom half)");
  const other = await mkEvent("Rating Other Sport", "Other" + sport);
  await register(other, players.slice(0, 4));
  await api(`/api/admin/tournaments/${other}`, { method: "POST", jar: admin, body: { mode: "individual", format: "knockout", courts: 1, matchMinutes: 10, startTime: "09:00", winPoints: 3, drawPoints: 1, lossPoints: 0, availableHours: 6 } });
  const os = await api(`/api/admin/tournaments/${other}/seeding`, { jar: admin });
  ok(Object.values(os.json.ratings).every((x) => x.unrated && x.rating === 1000), "ratings never carry over to a different sport");

  // ---------------------------------------------------------------------------------------------
  section("5. Member view");
  const j = await api("/api/me/journey", { jar: players[0].jar });
  const mine = (j.json.ratings || []).find((x) => x.sport === sport);
  ok(j.status === 200 && mine, "journey carries ratings", j.json && j.json.ratings);
  ok(mine && mine.games === 3 + 3 && mine.rating > 1050 && mine.history.length === 2, "R1: 6 games over 2 tournaments, rating above 1050", mine);
  ok(mine && mine.rank === 1 && mine.of >= 4 && mine.provisional === true, "R1 is rank 1 among players with 5+ games (6 games: still provisional, under 10)", mine);
  const j8 = await api("/api/me/journey", { jar: players[7].jar });
  const m8 = (j8.json.ratings || []).find((x) => x.sport === sport);
  ok(m8 && m8.rating < 1000 && m8.rank !== 1, "R8 is rated below 1000", m8);
  const jn = await api("/api/me/journey", { jar: players[10].jar });
  const mn = (jn.json.ratings || []).find((x) => x.sport === sport);
  ok(mn && mn.games >= 1, "a newcomer who played group matches now has a rating", mn);
  const jx = await api("/api/me/journey", { jar: (await prime(newJar())) });
  ok(jx.status === 401, "journey needs a login");

  // two un-drawn tournaments for the browser test (rating_ui_e2e.js)
  const fresh = [];
  for (const nm of ["F1", "F2"]) { // never played a rated match: they must show as "New"
    const jar = await prime(newJar());
    const s = await api("/api/auth/signup", { method: "POST", jar, body: { membershipNumber: `RT${nm}${stamp}`, name: personName(nm), password: "abc12345", phone: "0100" + String(Math.floor(Math.random() * 1e7)).padStart(7, "0"), agreeTerms: true, recoveryPin: "Secret#1x", memberType: "main", birthDate: "1990-06-15" } });
    ok(s.status === 200 || s.status === 201, "signup " + nm, s.json);
    fresh.push({ nm, mn: `RT${nm}${stamp}`, jar });
  }
  const evG = await mkEvent("Rating UI Groups");
  for (const p of [...players, ...fresh]) await api("/api/register", { method: "POST", jar: p.jar, body: { eventId: evG } });
  await api(`/api/admin/tournaments/${evG}`, { method: "POST", jar: admin, body: { mode: "individual", format: "groups", numGroups: 3, advancePerGroup: 2 } });
  const evK = await mkEvent("Rating UI Knockout");
  await register(evK, players.slice(0, 6));
  await api(`/api/admin/tournaments/${evK}`, { method: "POST", jar: admin, body: { mode: "individual", format: "knockout", courts: 2, matchMinutes: 10, startTime: "09:00", winPoints: 3, drawPoints: 1, lossPoints: 0, availableHours: 6 } });
  fs.writeFileSync("/tmp/rating_seed.json", JSON.stringify({ stamp, sport, ev2, ev3, evs, evG, evK, players: players.map((p) => ({ nm: p.nm, mn: p.mn })) }));
  console.log(`\nrating_e2e: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
