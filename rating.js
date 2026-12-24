"use strict";
// Skill rating (Elo) and rating-based seeding - Phase B of the member dashboard work.
//
// Pure functions over the db object (no express, no I/O). server.js hands in the two helpers it owns
// (tournamentEntrants, tournamentIsGenerated) through `deps`.
//
// THE MATHS (the whole system fits in four lines):
//   expected score      E(A vs B) = 1 / (1 + 10 ^ ((R_B - R_A) / 400))     - also the win probability
//   rating change       delta     = K * (S - E)                             - S = 1 win, 0.5 draw, 0 loss
//   K (how fast moves)  40 for a player's first 10 games, 28 up to 30 games, then 20
//   start               every new player in a sport starts on 1000
// 400 points of difference means the stronger player is expected to win 10 times out of 11 (91%).
//
// Design choices (each is deliberate - see the policy note delivered with Phase B):
//  - Ratings are DERIVED from the recorded results every time, never stored, so they can never drift from the
//    real records (same rule as levels / badges in journey.js). Correcting a result corrects every later rating.
//  - One rating per person per SPORT (events.sport, lower-cased). A dependent has their own rating
//    (key = membershipNumber|dependentId, the same key the exclusive-events rule uses).
//  - Each TOURNAMENT is one "rating period": every match in it is scored against the ratings the players had
//    when the tournament started, and the changes are applied together at the end. So the order in which the
//    matches were typed in (or played) cannot change anyone's rating.
//  - Team tournaments: a team's strength is the average of its players' ratings; every player of the team gets
//    the change computed for the team result.
//  - Forfeits, byes and unplayed matches never count.

const START = 1000;
const SCALE = 400;
const NEW_UNTIL = 10;     // games with the high K
const MID_UNTIL = 30;     // games with the middle K
const K_NEW = 40, K_MID = 28, K_SETTLED = 20;
const PROVISIONAL_BELOW = 10; // fewer games than this = "provisional" rating
const RANK_MIN_GAMES = 5;     // a player needs this many games to appear in a rank table

const PLAYED = new Set(["1-0", "0-1", "1/2-1/2"]);

function kFor(games) {
  return games < NEW_UNTIL ? K_NEW : games < MID_UNTIL ? K_MID : K_SETTLED;
}
// Probability (0..1) that a player rated ra beats one rated rb; a draw counts as half a win.
function expected(ra, rb) {
  return 1 / (1 + Math.pow(10, (rb - ra) / SCALE));
}

function sportKeyOf(ev) {
  return String((ev && ev.sport) || "").trim().toLowerCase();
}
function playerKey(reg) {
  return `${reg.membershipNumber}|${reg.dependentId == null ? "" : reg.dependentId}`;
}

// Every decided match of a tournament as {a, b, s} where s is a's score (1, 0.5, 0). Same three places the
// app keeps matches in as journey.js: groups (and leagues), the knockout rounds, Swiss pairings.
function playedMatches(t) {
  const out = [];
  for (const g of t.groups || []) {
    for (const m of g.matches || []) {
      if (!m.a || !m.b || !m.result) continue;
      out.push({ a: m.a, b: m.b, s: m.result.winnerId === m.a ? 1 : m.result.winnerId === m.b ? 0 : 0.5 });
    }
  }
  if (t.knockout) {
    for (const round of t.knockout.rounds || []) {
      for (const m of round) {
        if (m.bye || !m.a || !m.b || !m.winnerId) continue;
        out.push({ a: m.a, b: m.b, s: m.winnerId === m.a ? 1 : 0 });
      }
    }
  }
  if (t.swiss) {
    for (const r of t.swiss.rounds || []) {
      for (const p of r.pairings || []) {
        if (p.b == null || !PLAYED.has(p.result)) continue;
        out.push({ a: p.a, b: p.b, s: p.result === "1-0" ? 1 : p.result === "0-1" ? 0 : 0.5 });
      }
    }
  }
  return out;
}

// ---- the rating table ------------------------------------------------------------------------
const cache = new WeakMap();
function invalidate(db) { cache.delete(db); }

function newPlayer() {
  return { rating: START, games: 0, wins: 0, losses: 0, draws: 0, peak: START, history: [] };
}

// -> Map(sportKey -> Map(playerKey -> {rating, games, wins, losses, draws, peak, history[]}))
function computeRatings(db, deps) {
  const hit = cache.get(db);
  if (hit) return hit;
  const events = new Map((db.events || []).map((e) => [e.id, e]));
  const regs = new Map((db.registrations || []).map((r) => [r.id, r]));
  const tours = (db.tournaments || [])
    .map((t) => ({ t, ev: events.get(t.eventId) }))
    .filter((x) => x.ev && sportKeyOf(x.ev) && deps.tournamentIsGenerated(x.t))
    .sort((p, q) => String(p.ev.date || "").localeCompare(String(q.ev.date || "")) || p.ev.id - q.ev.id);
  const table = new Map();

  for (const { t, ev } of tours) {
    const matches = playedMatches(t);
    if (!matches.length) continue;
    const sport = sportKeyOf(ev);
    if (!table.has(sport)) table.set(sport, new Map());
    const people = table.get(sport);
    const get = (k) => { let p = people.get(k); if (!p) { p = newPlayer(); people.set(k, p); } return p; };

    // entrant id -> the distinct people in it
    const members = new Map();
    for (const e of deps.tournamentEntrants(db, t, true)) {
      const keys = [...new Set(e.registrationIds.map((id) => regs.get(id)).filter(Boolean).map(playerKey))];
      if (keys.length) members.set(e.id, keys);
    }
    const strength = (id) => members.get(id).reduce((s, k) => s + get(k).rating, 0) / members.get(id).length;

    const delta = new Map(), won = new Map(), lost = new Map(), drew = new Map(), n = new Map();
    const bump = (m, k, v) => m.set(k, (m.get(k) || 0) + v);
    for (const m of matches) {
      const A = members.get(m.a), B = members.get(m.b);
      if (!A || !B || A.some((k) => B.includes(k))) continue;
      const eA = expected(strength(m.a), strength(m.b));
      for (const [keys, score, exp] of [[A, m.s, eA], [B, 1 - m.s, 1 - eA]]) {
        for (const k of keys) {
          bump(delta, k, kFor(get(k).games) * (score - exp));
          bump(n, k, 1);
          bump(score === 1 ? won : score === 0 ? lost : drew, k, 1);
        }
      }
    }
    // apply the whole period at once
    for (const [k, d] of delta) {
      const p = get(k);
      p.rating += d;
      p.games += n.get(k) || 0;
      p.wins += won.get(k) || 0;
      p.losses += lost.get(k) || 0;
      p.draws += drew.get(k) || 0;
      if (p.rating > p.peak) p.peak = p.rating;
      p.history.push({ eventId: ev.id, date: ev.date || "", rating: Math.round(p.rating), delta: Math.round(d) });
    }
  }
  cache.set(db, table);
  return table;
}

function lookup(table, sport, key) {
  const m = table.get(sport);
  return (m && m.get(key)) || null;
}

// Strength of one tournament entrant (a person, or a team = average of its players). Unrated players count as
// START but are flagged, so the admin can see which seeds are guesses.
function regMap(db) {
  return new Map((db.registrations || []).map((r) => [r.id, r]));
}
function entrantStrength(regs, ev, entrant, table) {
  const sport = sportKeyOf(ev);
  const keys = [...new Set(entrant.registrationIds.map((id) => regs.get(id)).filter(Boolean).map(playerKey))];
  const ps = keys.map((k) => lookup(table, sport, k));
  const rating = keys.length ? ps.reduce((s, p) => s + (p ? p.rating : START), 0) / keys.length : START;
  const games = ps.length ? Math.min(...ps.map((p) => (p ? p.games : 0))) : 0;
  return { rating: Math.round(rating), games, unrated: ps.every((p) => !p || p.games === 0), provisional: games < PROVISIONAL_BELOW };
}

// ---- seeding ---------------------------------------------------------------------------------
function hash32(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

// Entrants strongest first. Equal ratings (all the new players, for a start) are ordered by a fixed
// pseudo-random hash of the event + entrant, so nobody is favoured for registering early and the same click
// always gives the same order.
function seedByRating(db, t, ev, entrants, table) {
  const regs = regMap(db);
  const info = new Map(entrants.map((e) => [e.id, entrantStrength(regs, ev, e, table)]));
  const order = entrants.map((e) => e.id).sort((a, b) => {
    const ra = info.get(a).rating, rb = info.get(b).rating;
    if (ra !== rb) return rb - ra;
    return hash32(`${t.eventId}:${a}`) - hash32(`${t.eventId}:${b}`);
  });
  return { order, info };
}

// Snake draw: seeds 1..G go to groups A..G, the next G go back G..A, and so on, so every group gets the same
// mix of strong and weak players. (A plain 1..G,1..G deal makes group A the strongest group every time.)
function snakeIndex(i, groups) {
  const row = Math.floor(i / groups), col = i % groups;
  return row % 2 === 0 ? col : groups - 1 - col;
}

function nextPow2(n) { let p = 1; while (p < n) p *= 2; return p; }
// Same bracket-slot order as server.js bracketSeedSlots (kept here so this module has no dependency on it).
function bracketSlots(size) {
  let seeds = [1];
  while (seeds.length < size) {
    const n = seeds.length * 2, next = [];
    for (const s of seeds) next.push(s, n + 1 - s);
    seeds = next;
  }
  return seeds;
}

// What the draw will look like for the CURRENT seed order, with the numbers that justify it.
//   knockout/league finals: the first-round pairs with each side's win probability
//   groups: each group's members and average rating, the spread (best avg - worst avg) with the snake draw
//           and the spread a plain deal would give
//   swiss: nothing to preview (pairings are made round by round from the standings)
function seedingPreview(t, order, info, labelOf) {
  const row = (id, seed) => ({ id, seed, label: labelOf(id), rating: info.get(id).rating, provisional: info.get(id).provisional, unrated: info.get(id).unrated });
  if (t.format === "swiss") return { type: "swiss" };
  const n = order.length;
  if (t.format === "groups") {
    const g = Math.max(1, Math.min(Number(t.numGroups) || 1, n));
    const build = (idxOf) => {
      const groups = Array.from({ length: g }, (_, i) => ({ name: String.fromCharCode(65 + (i % 26)) + (i >= 26 ? Math.floor(i / 26) : ""), members: [] }));
      order.forEach((id, i) => groups[idxOf(i)].members.push(row(id, i + 1)));
      for (const grp of groups) grp.avg = grp.members.length ? Math.round(grp.members.reduce((s, m) => s + m.rating, 0) / grp.members.length) : 0;
      const avgs = groups.map((x) => x.avg);
      return { groups, spread: Math.max(...avgs) - Math.min(...avgs) };
    };
    const snake = build((i) => snakeIndex(i, g)), plain = build((i) => i % g);
    const used = t.snakeDraw ? snake : plain;
    return { type: "groups", method: t.snakeDraw ? "snake" : "plain", groups: used.groups, spread: used.spread, snakeSpread: snake.spread, plainSpread: plain.spread };
  }
  const size = nextPow2(Math.max(2, n));
  const slots = bracketSlots(size);
  const pairs = [];
  for (let i = 0; i < size; i += 2) {
    const sa = slots[i], sb = slots[i + 1];
    const a = sa <= n ? row(order[sa - 1], sa) : null, b = sb <= n ? row(order[sb - 1], sb) : null;
    pairs.push({ a, b, bye: !a || !b, chanceA: a && b ? Math.round(expected(a.rating, b.rating) * 100) : null });
  }
  return { type: "bracket", size, pairs };
}

// ---- member view -----------------------------------------------------------------------------
// One entry per sport the member has a rating in: rating, games, peak, record, a short history for the chart
// and the member's rank among players with enough games (null while they have fewer than RANK_MIN_GAMES).
function ratingsForMember(db, member, deps) {
  const table = computeRatings(db, deps);
  const key = `${member.membershipNumber}|`;
  const labels = new Map();
  for (const e of db.events || []) if (sportKeyOf(e) && !labels.has(sportKeyOf(e))) labels.set(sportKeyOf(e), String(e.sport).trim());
  const out = [];
  for (const [sport, people] of table) {
    const me = people.get(key);
    if (!me || !me.games) continue;
    let rank = null, of = 0;
    if (me.games >= RANK_MIN_GAMES) {
      const rated = [...people.values()].filter((p) => p.games >= RANK_MIN_GAMES);
      of = rated.length;
      rank = rated.filter((p) => Math.round(p.rating) > Math.round(me.rating)).length + 1;
    }
    out.push({
      sport: labels.get(sport) || sport, key: sport,
      rating: Math.round(me.rating), games: me.games, peak: Math.round(me.peak),
      wins: me.wins, losses: me.losses, draws: me.draws,
      provisional: me.games < PROVISIONAL_BELOW, rank, of,
      history: me.history.slice(-12),
    });
  }
  return out.sort((a, b) => b.games - a.games || b.rating - a.rating);
}

module.exports = {
  START, SCALE, K_NEW, K_MID, K_SETTLED, NEW_UNTIL, MID_UNTIL, PROVISIONAL_BELOW, RANK_MIN_GAMES,
  kFor, expected, sportKeyOf, playerKey, playedMatches, computeRatings, invalidate, lookup,
  regMap, entrantStrength, seedByRating, snakeIndex, nextPow2, bracketSlots, seedingPreview, ratingsForMember,
};
