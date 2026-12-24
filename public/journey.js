"use strict";
// "My Journey" (private member dashboard) and "Champions" (public page).
// Data: GET /api/me/journey, POST /api/me/champions-visibility, GET /api/champions.
// Shares helpers (api, t, fmt, escapeAttr, currentLang, CURRENT_SESSION, switchTab) with app.js, which loads first.

let JY_DATA = null;
let JY_BUSY = false;
let CHM_DATA = null;

const jyEsc = (v) => escapeAttr(v);
function jyF(key, vars) {
  let s = t(key);
  Object.keys(vars || {}).forEach((k) => { s = s.split("{" + k + "}").join(vars[k] == null ? "" : vars[k]); });
  return s;
}
const jyName = (x) => (currentLang === "ar" ? x.nameAr || x.nameEn : x.nameEn || x.nameAr) || "";
const jySport = (label) => label || t("jyNoSport");
function jyDate(iso) {
  if (!iso) return "";
  try {
    return new Date(iso + "T00:00:00").toLocaleDateString(currentLang === "ar" ? "ar-EG-u-nu-latn" : "en-GB", { day: "numeric", month: "short", year: "numeric" });
  } catch (e) { return iso; }
}
const jyLevelName = (id) => t("jyLvl" + id.charAt(0).toUpperCase() + id.slice(1));

// One small glyph per badge family, drawn inside a round medal.
const JY_GLYPH = {
  attend: '<path d="M6 10.5l2.8 2.8L14.2 7.5" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/>',
  streak: '<path d="M10 3c.4 2.6-2.8 4-2.8 7a3.2 3.2 0 0 0 6.4 0c0-1-.4-1.7-1-2.4-.1 1-.6 1.5-1.2 1.6C11.6 7.3 11 4.8 10 3z" fill="currentColor"/>',
  habit: '<path d="M10 3.5l1.9 3.9 4.3.6-3.1 3 .7 4.3L10 13.2l-3.8 2.1.7-4.3-3.1-3 4.3-.6L10 3.5z" fill="currentColor"/>',
  compete: '<path d="M6 4h8v3.2A4 4 0 0 1 10 11a4 4 0 0 1-4-3.8V4zM10 11v3M7.5 16h5" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/>',
  level: '<path d="M10 3.5l5 2v4.3c0 3-2.1 5.1-5 6.2-2.9-1.1-5-3.2-5-6.2V5.5l5-2z" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linejoin="round"/>',
};

// -------------------------------------------------------------- My Journey --
function jyStat(n, label, cls) {
  return `<div class="stat jy-stat ${cls || ""}"><div class="n">${jyEsc(n)}</div><div class="l">${jyEsc(label)}</div></div>`;
}
function jySportCard(s) {
  const lv = s.level;
  const bar = `<div class="jy-bar" role="progressbar" aria-valuenow="${lv.pct}" aria-valuemin="0" aria-valuemax="100"><span class="jy-fill lvl-${lv.id}" style="width:${lv.pct}%"></span></div>`;
  const next = lv.next ? jyF("jyToNext", { n: fmt(lv.toNext), lvl: jyLevelName(lv.next) }) : t("jyTopLevel");
  const rank = s.rank ? jyF("jyRankOf", { r: s.rank, n: s.of }) : "";
  return `<div class="jy-sport">
    <div class="jy-sport-head"><strong>${jyEsc(jySport(s.label))}</strong><span class="jy-lvl lvl-${lv.id}">${jyEsc(jyLevelName(lv.id))}</span></div>
    <div class="jy-sport-pts"><span class="jy-big">${fmt(s.points)}</span> <span class="jy-dim">${jyEsc(t("jyPointsEarned"))}</span></div>
    ${bar}
    <div class="jy-sport-foot"><span>${jyEsc(next)}</span>${rank ? `<span class="jy-rank">${jyEsc(rank)}</span>` : ""}</div>
    <div class="jy-dim jy-small">${jyEsc(jyF("jyEventsN", { a: s.attended, m: s.missed }))}</div>
  </div>`;
}
function jyBadgeCard(b, nextUp) {
  const name = t("jyBadge_" + b.id), desc = t("jyBadge_" + b.id + "_d");
  const pct = Math.round((b.current / b.target) * 100);
  const prog = b.earned ? "" : `<div class="jy-bar jy-bar-s"><span class="jy-fill" style="width:${pct}%"></span></div><div class="jy-dim jy-small" dir="ltr">${b.current} / ${b.target}</div>`;
  return `<div class="jy-badge ${b.earned ? "on" : "off"} ${nextUp === b.id ? "next" : ""}" title="${jyEsc(desc)}">
    <div class="jy-medal g-${b.group}"><svg viewBox="0 0 20 20" aria-hidden="true">${JY_GLYPH[b.group] || ""}</svg></div>
    <div class="jy-badge-name">${jyEsc(name)}</div>
    <div class="jy-dim jy-small">${jyEsc(desc)}</div>
    ${prog}
  </div>`;
}
function jyTournamentRow(x) {
  const fin = x.finish && x.done ? `<span class="jy-pill ${x.finish <= 3 ? "pod p" + x.finish : ""}">${jyEsc(jyF("jyFinishN", { n: x.finish }))}</span>` : `<span class="jy-pill">${jyEsc(t("jyInProgress"))}</span>`;
  return `<div class="jy-row"><div class="jy-row-main"><strong>${jyEsc(jyName(x))}</strong><div class="jy-dim jy-small">${jyEsc(jyDate(x.date))}${x.sport ? " · " + jyEsc(x.sport) : ""} · ${jyEsc(jyF("jyMatchLine", { p: x.played, w: x.won, l: x.lost, d: x.drawn }))}</div></div>${fin}</div>`;
}
function jyTimelineRow(x) {
  const st = { attended: "jyStAttended", missed: "jyStMissed", upcoming: "jyStUpcoming", waitlist: "jyStWaitlist" }[x.status];
  const extra = x.status === "attended" ? `<span class="jy-pts">${jyEsc(jyF("jyPtsN", { n: fmt(x.points) }))}</span>` : "";
  const place = x.position ? `<span class="jy-pill pod p${x.position <= 3 ? x.position : 0}">${jyEsc(jyF("jyPlaceN", { n: x.position }))}</span>` : "";
  return `<div class="jy-row"><div class="jy-row-main"><strong>${jyEsc(jyName(x))}</strong><div class="jy-dim jy-small">${jyEsc(jyDate(x.date))}${x.sport ? " · " + jyEsc(x.sport) : ""}</div></div>${place}${extra}<span class="jy-st st-${x.status}">${jyEsc(t(st))}</span></div>`;
}

// ---- skill rating (Elo, rating.js on the server) ---------------------------------------------
function jySpark(history) {
  const pts = [1000].concat(history.map((h) => h.rating));
  if (pts.length < 2) return "";
  const w = 120, h = 34, pad = 4;
  const lo = Math.min(...pts), hi = Math.max(...pts), span = Math.max(1, hi - lo);
  const xy = pts.map((v, i) => [pad + (i * (w - 2 * pad)) / (pts.length - 1), h - pad - ((v - lo) * (h - 2 * pad)) / span]);
  const last = xy[xy.length - 1];
  return `<svg class="jy-spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="rating history"><polyline fill="none" points="${xy.map((q) => q[0].toFixed(1) + "," + q[1].toFixed(1)).join(" ")}"/><circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="3"/></svg>`;
}
function jyRatingCard(list) {
  if (!list || !list.length) return "";
  const rows = list.map((r) => {
    const rank = r.rank ? t("jyRatingRank").replace("{r}", r.rank).replace("{n}", r.of) : t("jyRatingNoRank").replace("{n}", Math.max(1, 5 - r.games));
    return `<div class="jy-rate-row">
      <div class="jy-rate-main"><strong>${jyEsc(r.sport)}</strong> ${r.provisional ? `<span class="jy-pill">${jyEsc(t("jyRatingProvisional"))}</span>` : ""}
        <div class="jy-dim jy-small">${jyEsc(t("jyRatingRecord").replace("{w}", r.wins).replace("{l}", r.losses).replace("{d}", r.draws))} · ${jyEsc(t("jyRatingGames").replace("{n}", r.games))}</div></div>
      <div class="jy-rate-spark" dir="ltr">${jySpark(r.history)}</div>
      <div class="jy-rate-num"><div class="jy-rate-val">${r.rating}</div><div class="jy-dim jy-small">${jyEsc(t("jyRatingPeak").replace("{n}", r.peak))}</div><div class="jy-dim jy-small">${jyEsc(rank)}</div></div>
    </div>`;
  }).join("");
  return `<div class="card jy-rating-card"><h2>${jyEsc(t("jyRatingTitle"))}</h2>${rows}<p class="hint-note">${jyEsc(t("jyRatingHint"))}</p></div>`;
}

function jyRender() {
  const body = document.getElementById("jy-body");
  const out = document.getElementById("jy-signed-out");
  if (!body || !out) return;
  const isMember = CURRENT_SESSION && CURRENT_SESSION.type === "member";
  out.classList.toggle("hidden", !!isMember);
  body.classList.toggle("hidden", !isMember);
  if (!isMember) return;
  const d = JY_DATA;
  if (!d) { body.innerHTML = `<div class="card"><p class="jy-dim">${jyEsc(t("jyLoading"))}</p></div>`; return; }
  const tot = d.totals, rec = d.record;
  if (!tot.registered) {
    body.innerHTML = `<div class="card"><p class="jy-dim">${jyEsc(t("jyEmpty"))}</p></div>` + jyPrivacyCard(d);
    jyWirePrivacy();
    return;
  }
  const earned = d.badges.filter((b) => b.earned).length;
  const nextBadge = d.nextUp ? `<p class="jy-dim jy-small">${jyEsc(jyF("jyNextBadge", { name: t("jyBadge_" + d.nextUp) }))}</p>` : "";
  const recBlock = rec.matches || rec.tournaments
    ? `<div class="stat-row jy-stats jy-rec">${jyStat(rec.tournaments, t("jyRecTournaments"))}${jyStat(rec.matches, t("jyRecMatches"))}${jyStat(rec.wins, t("jyRecWins"), "good")}${jyStat(rec.losses, t("jyRecLosses"))}${jyStat(rec.draws, t("jyRecDraws"))}${jyStat(rec.winRate == null ? "—" : rec.winRate + "%", t("jyRecWinRate"))}${jyStat(rec.titles, t("jyRecTitles"), "gold")}${jyStat(rec.podiums, t("jyRecPodiums"))}</div>
       <div class="jy-list">${d.tournaments.map(jyTournamentRow).join("")}</div>`
    : `<p class="jy-dim">${jyEsc(t("jyNoTournaments"))}</p>`;
  body.innerHTML = `
    <div class="card">
      <div class="stat-row jy-stats">
        ${jyStat(tot.attended, t("jyAttended"), "good")}
        ${jyStat(tot.missed, t("jyMissed"), tot.missed ? "warn" : "")}
        ${jyStat(tot.rate == null ? "—" : tot.rate + "%", t("jyRate"))}
        ${jyStat(tot.upcoming, t("jyUpcoming"))}
        ${jyStat(fmt(tot.points), t("jyPointsEarned"))}
      </div>
      <div class="jy-streak">
        <div class="jy-flame" aria-hidden="true"><svg viewBox="0 0 20 20"><path d="M10 2c.5 3-3.2 4.7-3.2 8.2a3.7 3.7 0 0 0 7.4 0c0-1.2-.5-2-1.2-2.8-.1 1.2-.7 1.8-1.4 1.9C12 7.6 11.2 4.8 10 2z" fill="currentColor"/></svg></div>
        <div><div><span class="jy-big">${d.streak.current}</span> <span class="jy-dim">${jyEsc(t("jyStreakNow"))} · ${jyEsc(t("jyStreakUnit"))}</span></div>
        <div class="jy-dim jy-small">${jyEsc(t("jyStreakBest"))}: ${d.streak.best} · ${jyEsc(t("jyStreakHint"))}</div></div>
      </div>
    </div>
    ${typeof nsJourneyCard === "function" ? nsJourneyCard(d.attendance) : ""}
    ${jyRatingCard(d.ratings)}
    <div class="card">
      <h2>${jyEsc(t("jySportsTitle"))}</h2>
      <p class="hint-note">${jyEsc(t("jySportsHint"))}</p>
      <div class="jy-sports">${d.sports.length ? d.sports.map(jySportCard).join("") : `<p class="jy-dim">${jyEsc(t("jyEmpty"))}</p>`}</div>
    </div>
    <div class="card">
      <h2>${jyEsc(t("jyRecordTitle"))}</h2>
      ${recBlock}
    </div>
    <div class="card">
      <h2>${jyEsc(t("jyBadgesTitle"))} <span class="jy-dim jy-small">${jyEsc(jyF("jyBadgesCount", { n: earned, m: d.badges.length }))}</span></h2>
      ${nextBadge}
      <div class="jy-badges">${d.badges.slice().sort((a, b) => Number(b.earned) - Number(a.earned)).map((b) => jyBadgeCard(b, d.nextUp)).join("")}</div>
    </div>
    <div class="card">
      <h2>${jyEsc(t("jyTimelineTitle"))}</h2>
      <div class="jy-list">${d.timeline.map(jyTimelineRow).join("")}</div>
    </div>` + jyPrivacyCard(d);
  jyWirePrivacy();
}
function jyPrivacyCard(d) {
  return `<div class="card"><h2>${jyEsc(t("jyPrivacyTitle"))}</h2>
    <label class="jy-switch"><input type="checkbox" id="jy-champ-show" ${d.member.hideFromChampions ? "" : "checked"} /> <span>${jyEsc(t("jyPrivacyShow"))}</span></label>
    <p class="hint-note">${jyEsc(t("jyPrivacyNote"))}</p><div class="msg" id="jy-privacy-msg"></div></div>`;
}
function jyWirePrivacy() {
  const box = document.getElementById("jy-champ-show");
  if (!box) return;
  box.addEventListener("change", async () => {
    const msg = document.getElementById("jy-privacy-msg");
    try {
      const r = await api("/api/me/champions-visibility", { method: "POST", body: JSON.stringify({ hidden: !box.checked }) });
      if (JY_DATA) JY_DATA.member.hideFromChampions = r.hideFromChampions;
      showMsg(msg, t("jySaved"), true);
    } catch (e) {
      box.checked = !box.checked;
      showMsg(msg, e.message, false);
    }
  });
}
async function jyLoad() {
  if (!(CURRENT_SESSION && CURRENT_SESSION.type === "member")) { jyRender(); return; }
  if (JY_BUSY) return;
  JY_BUSY = true;
  try {
    JY_DATA = await api("/api/me/journey");
  } catch (e) {
    JY_DATA = null;
  }
  JY_BUSY = false;
  jyRender();
}
function jyRerender() { jyRender(); }
function jySessionChanged(isMember) {
  if (!isMember) {
    JY_DATA = null;
    const v = document.getElementById("view-journey");
    if (v && v.classList.contains("active")) switchTab("events");
  } else if (document.getElementById("view-journey").classList.contains("active")) {
    jyLoad();
  }
}

// ---------------------------------------------------------------- Champions --
function chmNames(list) {
  const names = (list || []).map((n) => (n ? jyEsc(n) : `<span class="jy-dim">${jyEsc(t("chmPrivate"))}</span>`));
  return names.length ? names.join("<br>") : "—";
}
function chmSportCard(s) {
  const medals = ["gold", "silver", "bronze"];
  const top = s.top.length
    ? `<h3>${jyEsc(t("chmTop3"))}</h3><div class="chm-top">${s.top.map((p) => `<div class="chm-place"><div class="chm-medal m-${medals[p.rank - 1]}">${p.rank}</div><div class="chm-who"><strong>${jyEsc(p.name)}</strong><div class="jy-dim jy-small">${jyEsc(jyF("chmPts", { n: fmt(p.points) }))} · <span class="jy-lvl lvl-${p.level}">${jyEsc(jyLevelName(p.level))}</span></div></div></div>`).join("")}</div>`
    : "";
  const pods = s.podiums.length
    ? `<h3>${jyEsc(t("chmPodiums"))}</h3><div class="rows"><table class="chm-table"><thead><tr><th></th><th>${jyEsc(t("chmFirst"))}</th><th>${jyEsc(t("chmSecond"))}</th><th>${jyEsc(t("chmThird"))}</th></tr></thead><tbody>${s.podiums.map((p) => `<tr><td><strong>${jyEsc(jyName(p))}</strong><div class="jy-dim jy-small">${jyEsc(jyDate(p.date))}</div></td><td>${chmNames(p.first)}</td><td>${chmNames(p.second)}</td><td>${chmNames(p.third)}</td></tr>`).join("")}</tbody></table></div>`
    : "";
  return `<div class="card chm-sport"><h2>${jyEsc(s.label || t("chmNoSport"))}</h2>${top}${pods}</div>`;
}
function chmRender() {
  const el = document.getElementById("chm-body");
  if (!el) return;
  if (!CHM_DATA) { el.innerHTML = `<div class="card"><p class="jy-dim">${jyEsc(t("chmLoading"))}</p></div>`; return; }
  el.innerHTML = CHM_DATA.sports.length ? CHM_DATA.sports.map(chmSportCard).join("") : `<div class="card"><p class="jy-dim">${jyEsc(t("chmEmpty"))}</p></div>`;
}
async function chmLoad() {
  try {
    CHM_DATA = await (await fetch("/api/champions", { credentials: "include" })).json();
    if (!CHM_DATA || !Array.isArray(CHM_DATA.sports)) CHM_DATA = { sports: [] };
  } catch (e) {
    CHM_DATA = { sports: [] };
  }
  chmRender();
}
function chmRerender() { chmRender(); }
