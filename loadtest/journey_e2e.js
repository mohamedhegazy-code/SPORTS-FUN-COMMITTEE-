"use strict";
// My Journey (private dashboard) + Champions (public page), server side.
// Plays real events: attended / missed / upcoming, a 3-run streak, two knockout tournaments (a title and a semi-final
// loss), and checks every number the dashboard and the Champions page report.
// Usage (fresh server, empty data dir): BASE_URL=http://localhost:3951 node loadtest/journey_e2e.js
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

(async () => {
  const stamp = Date.now().toString(36);
  const admin = await prime({});
  ok((await api("/api/auth/staff-login", { method: "POST", jar: admin, body: { username: ADMIN_USER, password: ADMIN_PASS } })).status === 200, "admin login");

  const mkEvent = async (name, sport, date) => {
    const f = new FormData(); f.set("nameEn", name + " " + stamp); f.set("nameAr", "فعالية " + name); f.set("sport", sport); f.set("date", date);
    const r = await api("/api/events", { method: "POST", jar: admin, form: f });
    ok(r.status === 201, "event " + name, r.json);
    return r.json.id;
  };
  const moveEvent = async (id, name, sport, date) => {
    const f = new FormData(); f.set("nameEn", name + " " + stamp); f.set("nameAr", "فعالية " + name); f.set("sport", sport); f.set("date", date);
    const r = await api("/api/events/" + id, { method: "PUT", jar: admin, form: f });
    ok(r.status === 200, "move " + name + " to " + date, r.json);
  };
  const today = dayOffset(0);

  // ---- members -------------------------------------------------------------
  const players = [];
  for (let i = 0; i < 4; i++) {
    const jar = await prime({});
    const mem = `JNY${i}${stamp}`;
    const r = await api("/api/auth/signup", { method: "POST", jar, body: { membershipNumber: mem, name: `Journey Player ${i + 1}`, password: "abc12345", phone: `0101${String(2000 + i).padStart(7, "0")}`, agreeTerms: true, recoveryPin: "Secret#1x", memberType: "main", birthDate: "1990-06-15" } });
    ok(r.status === 201, "signup " + i, r.json);
    players.push({ jar, mem, name: `Journey Player ${i + 1}` });
  }
  const [m1, m2, m3, m4] = players;
  ok((await api("/api/me/nickname", { method: "POST", jar: m1.jar, body: { nickname: "Champ" + stamp } })).status === 200, "nickname for player 1");

  section("Access rules");
  let r = await api("/api/me/journey", { jar: await prime({}) });
  ok(r.status === 401, "journey needs a signed-in member", r.status);
  r = await api("/api/me/journey", { jar: admin });
  ok(r.status === 401, "a staff session is not a member", r.status);
  r = await api("/api/champions", { jar: await prime({}) });
  ok(r.status === 200 && Array.isArray(r.json.sports), "champions is public", r.json);
  r = await api("/api/me/journey", { jar: m1.jar });
  ok(r.status === 200 && r.json.totals.registered === 0 && r.json.totals.attended === 0 && r.json.totals.rate === null && r.json.sports.length === 0, "a new member has an empty journey", r.json);
  ok(r.json.badges.length === 17 && r.json.badges.every((b) => !b.earned), "17 badges, none earned yet");

  // ---- events --------------------------------------------------------------
  const E = {};
  E.e1 = await mkEvent("Padel One", "Padel", today);
  E.e2 = await mkEvent("Padel Two", "PADEL", today); // same sport, different spelling
  E.e3 = await mkEvent("Padel Three", "Padel", today);
  E.e4 = await mkEvent("Padel Four", "Padel", today); // will be missed
  E.e5 = await mkEvent("Squash Five", "Squash", today);
  E.fut = await mkEvent("Padel Future", "Padel", dayOffset(6));
  const reg = {};
  const register = async (p, ev) => {
    const rr = await api("/api/register", { method: "POST", jar: p.jar, body: { eventId: ev } });
    ok(rr.status === 201 || rr.status === 200, "register " + p.mem + " -> " + ev, rr.json);
    return rr.json.registration.id;
  };
  const checkIn = async (id) => ok((await api("/api/checkin/manual", { method: "POST", jar: admin, body: { registrationId: id } })).status === 200, "check in " + id);
  for (const k of ["e1", "e2", "e3", "e4", "e5", "fut"]) reg[k] = await register(m1, E[k]);
  const m2e1 = await register(m2, E.e1);
  for (const k of ["e1", "e2", "e3", "e5"]) await checkIn(reg[k]);
  await checkIn(m2e1);

  // ---- two knockout tournaments (4 players each) ---------------------------
  const playTournament = async (name, sport, loserOfFinal, mustWin) => {
    const ev = await mkEvent(name, sport, today);
    const regs = {};
    for (const p of players) { regs[p.mem] = await register(p, ev); await checkIn(regs[p.mem]); }
    ok((await api(`/api/admin/tournaments/${ev}`, { method: "POST", jar: admin, body: { mode: "individual", format: "knockout", courts: 2, matchMinutes: 10, startTime: "09:00" } })).status === 201, "create tournament " + name);
    const gen = await api(`/api/admin/tournaments/${ev}/generate`, { method: "POST", jar: admin });
    ok(gen.status === 200, "generate " + name, gen.json);
    let t = gen.json.tournament;
    const favour = "reg" + regs[m1.mem];
    for (let ri = 0; ri < t.knockout.rounds.length; ri++) {
      for (const m of t.knockout.rounds[ri]) {
        const cur = t.knockout.rounds[ri].find((x) => x.id === m.id);
        if (cur.bye || cur.winnerId || !cur.a || !cur.b) continue;
        let winner = cur.a;
        if (mustWin) { if (cur.a === favour || cur.b === favour) winner = favour; }
        else if (cur.a === favour) winner = cur.b; else if (cur.b === favour) winner = cur.a; // player 1 always loses
        const res = await api(`/api/admin/tournaments/${ev}/knockout-result`, { method: "PUT", jar: admin, body: { roundIndex: ri, matchId: m.id, winnerId: winner } });
        ok(res.status === 200, `result ${name} r${ri} m${m.id}`, res.json);
        t = res.json.tournament;
      }
    }
    ok(t.status === "completed", name + " completed", t.status);
    ok((await api(`/api/admin/tournaments/${ev}/award-points`, { method: "POST", jar: admin })).status === 200, "award points " + name);
    return { ev, t };
  };
  const T1 = await playTournament("Chess Cup", "Chess", null, true);
  const T2 = await playTournament("Tennis Cup", "Tennis", null, false);
  ok(T1.t.standings.find((s) => s.entrantId.startsWith("reg") && s.rank === 1), "tournament 1 has a winner");

  section("Undo a check-in takes the numbers away");
  r = await api("/api/me/journey", { jar: m2.jar });
  const beforeUndo = r.json.totals.attended;
  const undo = await api("/api/checkin/undo", { method: "POST", jar: admin, body: { registrationId: m2e1 } });
  ok(undo.status === 200, "undo check-in", undo.json);
  r = await api("/api/me/journey", { jar: m2.jar });
  ok(r.json.totals.attended === beforeUndo - 1 && !r.json.sports.some((s) => s.key === "padel" && s.points > 0), "after the undo the event is no longer attended and its points are gone", r.json.totals);
  await checkIn(m2e1);
  r = await api("/api/me/journey", { jar: m2.jar });
  ok(r.json.totals.attended === beforeUndo, "checked in again, back to the same count");

  // ---- push the finished events into the past ------------------------------
  await moveEvent(E.e1, "Padel One", "Padel", dayOffset(-10));
  await moveEvent(E.e2, "Padel Two", "PADEL", dayOffset(-8));
  await moveEvent(E.e3, "Padel Three", "Padel", dayOffset(-6));
  await moveEvent(E.e4, "Padel Four", "Padel", dayOffset(-4));
  await moveEvent(E.e5, "Squash Five", "Squash", dayOffset(-2));
  await moveEvent(T1.ev, "Chess Cup", "Chess", dayOffset(-1));
  await moveEvent(T2.ev, "Tennis Cup", "Tennis", dayOffset(-1));

  section("Journey numbers - player 1");
  r = await api("/api/me/journey", { jar: m1.jar });
  const J = r.json;
  ok(r.status === 200, "journey loads", r.status);
  ok(J.totals.attended === 6 && J.totals.missed === 1 && J.totals.upcoming === 1 && J.totals.registered === 8, "attended 6, missed 1, upcoming 1, registered 8", J.totals);
  ok(J.totals.rate === 86, "attendance rate 6 of 7 = 86%", J.totals.rate);
  ok(J.streak.best === 3 && J.streak.current === 3, "streak: best 3, current 3 (the missed Padel Four broke the first run)", J.streak);
  ok(J.totals.points === 2100, "points 300 + 100 + 1100 + 600 = 2100", J.totals.points);
  const sp = Object.fromEntries(J.sports.map((s) => [s.key, s]));
  ok(sp.padel && sp.padel.attended === 3 && sp.padel.missed === 1 && sp.padel.points === 300, "Padel (PADEL merged): 3 attended, 1 missed, 300 pts", sp.padel);
  ok(sp.padel.label === "Padel", "label comes from the first spelling", sp.padel.label);
  ok(sp.padel.level.id === "bronze" && sp.padel.level.next === "silver" && sp.padel.level.toNext === 500, "Padel is Bronze, 500 pts to Silver", sp.padel.level);
  ok(sp.padel.rank === 1 && sp.padel.of === 2, "Padel rank 1 of 2", [sp.padel.rank, sp.padel.of]);
  ok(sp.squash && sp.squash.points === 100 && sp.squash.level.id === "rookie", "Squash 100 pts, Rookie", sp.squash);
  ok(sp.chess && sp.chess.points === 1100 && sp.chess.level.id === "silver" && sp.chess.rank === 1 && sp.chess.of === 4, "Chess 1100 pts, Silver, rank 1 of 4", sp.chess);
  ok(sp.tennis && sp.tennis.points === 600 && sp.tennis.level.id === "bronze", "Tennis 600 pts, Bronze (a semi-final loss earns the 3rd-place bonus)", sp.tennis);
  ok(sp.padel && !J.sports.some((s) => s.key === "padel" && s !== sp.padel), "one Padel entry only");
  const st = Object.fromEntries(J.timeline.map((x) => [x.eventId, x.status]));
  ok(st[E.e1] === "attended" && st[E.e4] === "missed" && st[E.fut] === "upcoming", "timeline statuses", st);
  ok(J.timeline[0].date >= J.timeline[J.timeline.length - 1].date, "timeline is newest first");
  const tr = Object.fromEntries(J.tournaments.map((x) => [x.eventId, x]));
  ok(tr[T1.ev] && tr[T1.ev].played === 2 && tr[T1.ev].won === 2 && tr[T1.ev].lost === 0 && tr[T1.ev].finish === 1 && tr[T1.ev].done, "Chess Cup: 2 played, 2 won, finished 1st", tr[T1.ev]);
  ok(tr[T2.ev] && tr[T2.ev].played === 1 && tr[T2.ev].won === 0 && tr[T2.ev].lost === 1 && tr[T2.ev].finish === 3, "Tennis Cup: lost the semi-final, finished 3rd", tr[T2.ev]);
  ok(J.record.tournaments === 2 && J.record.matches === 3 && J.record.wins === 2 && J.record.losses === 1 && J.record.draws === 0, "record 3 matches, 2W 1L", J.record);
  ok(J.record.winRate === 67 && J.record.titles === 1 && J.record.podiums === 2, "win rate 67%, 1 title, 2 podiums", J.record);
  const earned = new Set(J.badges.filter((b) => b.earned).map((b) => b.id));
  for (const id of ["firstStep", "regular", "streak3", "allRounder", "firstWin", "podium", "champion", "topThree"]) ok(earned.has(id), "badge earned: " + id);
  for (const id of ["dedicated", "legend", "streak5", "streak10", "perfect", "earlyBird", "winner10", "champion3", "goldLevel"]) ok(!earned.has(id), "badge still locked: " + id);
  const dedicated = J.badges.find((b) => b.id === "dedicated");
  ok(dedicated.current === 6 && dedicated.target === 10, "locked badge shows progress 6 / 10", dedicated);
  ok(J.nextUp === "dedicated" || J.nextUp === "streak5", "closest unearned badge is suggested", J.nextUp);

  section("Journey numbers - player 2 (private to each member)");
  r = await api("/api/me/journey", { jar: m2.jar });
  ok(r.status === 200 && r.json.totals.attended === 3 && r.json.totals.registered === 3 && r.json.totals.missed === 0, "player 2 sees only their own events", r.json.totals);
  ok(r.json.sports.find((s) => s.key === "padel").rank === 2, "player 2 is rank 2 in Padel");
  ok(r.json.record.tournaments === 2 && r.json.record.titles === 0, "player 2 has no title", r.json.record);
  ok(JSON.stringify(r.json).indexOf(m1.mem) < 0 && JSON.stringify(r.json).indexOf("Journey Player 1") < 0, "no other member's details in the response");

  section("Champions page");
  r = await api("/api/champions", { jar: await prime({}) });
  const C = r.json;
  const cs = Object.fromEntries(C.sports.map((s) => [s.key, s]));
  ok(cs.chess && cs.chess.top.length === 3 && cs.chess.top[0].name === "Champ" + stamp && cs.chess.top[0].points === 1100 && cs.chess.top[0].rank === 1, "Chess top 3 starts with the nickname, 1100 pts", cs.chess && cs.chess.top);
  ok(cs.chess.top[1].name === "Journey Player 2" || cs.chess.top[1].points >= cs.chess.top[2].points, "top 3 is sorted by points");
  ok(cs.chess.top[0].level === "silver", "level shown for the champion");
  ok(cs.padel && cs.padel.top[0].name === "Champ" + stamp && cs.padel.top.length === 2, "Padel top: 2 players have points", cs.padel && cs.padel.top);
  ok(cs.squash && cs.squash.top.length === 1, "Squash has one player");
  const pod = cs.chess.podiums[0];
  ok(pod && pod.first.length === 1 && pod.first[0] === "Champ" + stamp && pod.second.length === 1 && pod.third.length === 2, "Chess podium: 1st nickname, one 2nd, two 3rd", pod);
  ok(JSON.stringify(C).indexOf(m1.mem) < 0 && JSON.stringify(C).indexOf("0101") < 0 && JSON.stringify(C).indexOf("Journey Player 1") < 0, "no membership numbers, phones or real names of nicknamed players");
  ok(cs.tennis.podiums[0].first.length === 1 && cs.tennis.podiums[0].first[0] !== "Champ" + stamp, "player 1 lost in Tennis, so not first there");

  section("Opt out of the Champions page");
  r = await api("/api/me/champions-visibility", { method: "POST", jar: m1.jar, body: { hidden: true } });
  ok(r.status === 200 && r.json.hideFromChampions === true, "hide switched on", r.json);
  r = await api("/api/me/champions-visibility", { method: "POST", jar: await prime({}), body: { hidden: true } });
  ok(r.status === 401, "anonymous cannot change it", r.status);
  r = await api("/api/champions", { jar: await prime({}) });
  const C2 = Object.fromEntries(r.json.sports.map((s) => [s.key, s]));
  ok(C2.chess.top.every((p) => p.name !== "Champ" + stamp) && C2.chess.top[0].name === "Journey Player 2", "hidden member leaves the top 3; the next player moves up", C2.chess.top);
  ok(C2.padel.top.length === 1 && C2.padel.top[0].name === "Journey Player 2", "Padel top now only player 2");
  ok(!C2.squash, "a sport whose only player is hidden disappears");
  ok(C2.chess.podiums[0].first.length === 1 && C2.chess.podiums[0].first[0] === "", "podium shows a private place, not the name", C2.chess.podiums[0]);
  r = await api("/api/me/journey", { jar: m1.jar });
  ok(r.json.member.hideFromChampions === true && r.json.sports.find((s) => s.key === "chess").rank === 1, "own dashboard still ranks them, and shows the switch", r.json.member);
  r = await api("/api/me/champions-visibility", { method: "POST", jar: m1.jar, body: { hidden: false } });
  r = await api("/api/champions", { jar: await prime({}) });
  ok(r.json.sports.find((s) => s.key === "chess").top[0].name === "Champ" + stamp, "switching back on restores them");

  require("fs").writeFileSync("/tmp/journey_seed.json", JSON.stringify({ stamp, m1: m1.mem, m2: m2.mem, nick: "Champ" + stamp }));
  ok(serverErrors.length === 0, "no server errors", serverErrors);
  console.log(`\njourney_e2e: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
