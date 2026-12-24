"use strict";
// Attendance rules (no-shows): the sign-in "accept the rules" window, the confirm / blocked / warning banner,
// the attendance card on My Journey, the registration notice, and the admin "Attendance" tab (settings, list of
// no-shows, waive / restore with a written reason, record of decisions).
// Server: noshow.js + the /api/me/attendance, /api/me/accept-attendance-rules, /api/admin/no-show* routes.
// Shares helpers (api, t, fmt, escapeAttr, currentLang, CURRENT_SESSION, SETTINGS, I18N, showMsg, todayStr) with app.js.

const nsEl = (id) => document.getElementById(id);
const nsEsc = (v) => escapeAttr(v);
function nsTxt(lang, key, vars) {
  let s = (I18N[lang] && I18N[lang][key]) || I18N.en[key] || key;
  Object.keys(vars || {}).forEach((k) => { s = s.split("{" + k + "}").join(vars[k] == null ? "" : vars[k]); });
  return s;
}
const nsT = (key, vars) => nsTxt(currentLang, key, vars);
const nsRules = () => (SETTINGS && SETTINGS.noShow) || null;
const nsIsMember = () => !!(CURRENT_SESSION && CURRENT_SESSION.type === "member");
function nsDate(iso) {
  if (!iso) return "";
  try { return new Date(iso + "T00:00:00").toLocaleDateString(currentLang === "ar" ? "ar-EG-u-nu-latn" : "en-GB", { day: "numeric", month: "short", year: "numeric" }); } catch (e) { return iso; }
}
const nsEvName = (e) => (currentLang === "ar" ? e.nameAr || e.nameEn : e.nameEn || e.nameAr) || "";

// ------------------------------------------------------------------ the rules text --
function nsRuleLines(lang) {
  const r = nsRules();
  if (!r) return [];
  const scope = nsTxt(lang, r.onlyLimited ? "nsScopeLimited" : "nsScopeAll");
  const v = { cd: r.confirmFromDays, d1: r.deduct1, d2: r.deductNext, cap: r.pendingCap, b2: r.block2, b3: r.block3, ra: r.resetAttended, rm: r.resetMonths, scope, start: nsDate(r.startDate) };
  return ["nsRulePurpose", "nsRuleConfirm", "nsRuleCancel", "nsRuleNoShow", "nsRule1", "nsRule2", "nsRule3", "nsRulePoints", "nsRuleReset", "nsRuleExcuse", "nsRulesFrom"].map((k) => nsTxt(lang, k, v));
}
function nsRulesBodyHtml() {
  const other = currentLang === "ar" ? "en" : "ar";
  const block = (lang) => `<div class="ns-rules-lang" dir="${lang === "ar" ? "rtl" : "ltr"}" lang="${lang}"><ul>${nsRuleLines(lang).map((l) => `<li>${nsEsc(l)}</li>`).join("")}</ul></div>`;
  return block(currentLang) + `<hr class="ns-rules-sep" />` + block(other);
}

// ------------------------------------------------------------- sign-in "accept" window --
let NS_MODAL_MODE = null;
let NS_GATE_OPEN = false;
function nsOpenRules(mode) {
  NS_MODAL_MODE = mode;
  nsEl("rules-modal-body").innerHTML = nsRulesBodyHtml();
  nsEl("rules-modal-close").classList.toggle("hidden", mode === "gate");
  nsEl("rules-gate-intro").classList.toggle("hidden", mode !== "gate");
  nsEl("rules-agree-btn").classList.toggle("hidden", mode !== "gate");
  nsEl("rules-msg").classList.remove("show");
  nsEl("rules-modal").classList.remove("hidden");
}
function nsCloseRules() { nsEl("rules-modal").classList.add("hidden"); }
function applyMaybeShowRulesGate() {
  const r = nsRules();
  if (!nsIsMember() || !r || !r.enabled) {
    if (NS_GATE_OPEN) { NS_GATE_OPEN = false; nsCloseRules(); }
    return;
  }
  const accepted = CURRENT_SESSION.member.noShowRulesAcceptedVersion || 0;
  if (accepted < r.version) {
    if (!NS_GATE_OPEN) { NS_GATE_OPEN = true; nsOpenRules("gate"); }
  } else if (NS_GATE_OPEN) {
    NS_GATE_OPEN = false;
    nsCloseRules();
  }
}
nsEl("rules-modal-close").addEventListener("click", nsCloseRules);
nsEl("rules-agree-btn").addEventListener("click", async () => {
  try {
    const res = await api("/api/me/accept-attendance-rules", { method: "POST" });
    if (nsIsMember()) CURRENT_SESSION.member = res.member;
    NS_GATE_OPEN = false;
    nsCloseRules();
    nsRefresh();
  } catch (e) {
    showMsg(nsEl("rules-msg"), e.message, false);
  }
});

// ------------------------------------------------------------------- member banner --
let NS_ATT = null;
async function nsRefresh() {
  if (!nsIsMember()) { NS_ATT = null; nsRenderBanner(); return; }
  try { NS_ATT = await api("/api/me/attendance"); } catch (e) { NS_ATT = null; }
  nsRenderBanner();
}
function nsUntilText(until) {
  return until ? nsT("nsBannerUntil", { name: nsEvName(until), date: nsDate(until.date) }) : "";
}
function nsConfirmHtml(att) {
  if (!att.toConfirm.length) return "";
  return `<div class="ns-box ns-confirm"><strong>${nsEsc(nsT("nsConfirmTitle"))}</strong>${att.toConfirm.map((c) => {
    const when = c.daysLeft === 0 ? nsT("nsDayToday") : nsT("nsDaysLeft", { n: c.daysLeft });
    return `<div class="ns-confirm-row"><div class="ns-confirm-main"><div>${nsEsc(nsEvName(c.event))}${c.attendee ? " · " + nsEsc(c.attendee) : ""}</div><div class="jy-dim jy-small">${nsEsc(nsDate(c.event.date))} · ${nsEsc(when)} · ${nsEsc(c.canCancel ? nsT("nsCancelUntil") : nsT("nsCancelLockedShort"))}</div></div>
      <div class="ns-confirm-btns">${c.confirmed ? `<span class="jy-st st-attended">${nsEsc(nsT("nsConfirmed"))}</span>` : `<button type="button" class="primary small" data-ns-confirm="${c.regId}">${nsEsc(nsT("nsBtnConfirm"))}</button>`}
      ${c.canCancel ? `<button type="button" class="danger small" data-ns-cancel="${c.regId}">${nsEsc(t("btnCancelRegistration"))}</button>` : ""}</div></div>`;
  }).join("")}</div>`;
}
function nsStatusHtml(att) {
  let out = "";
  if (att.blockedEvents.length) {
    const first = att.blockedEvents[0];
    out += `<div class="ns-box ns-blocked">${nsEsc(nsT("nsBannerBlocked", { names: att.blockedEvents.map((e) => nsEvName(e) + " (" + nsDate(e.date) + ")").join("، "), until: "" }))}</div>`;
  } else if (att.strikes > 0) {
    out += `<div class="ns-box ns-warn">${nsEsc(nsT("nsBannerWarn", { n: att.strikes }))}</div>`;
  }
  if (att.pendingPenalty > 0) out += `<div class="ns-box ns-warn">${nsEsc(nsT("nsBannerPending", { n: fmt(att.pendingPenalty) }))}</div>`;
  return out;
}
function nsRenderBanner() {
  document.querySelectorAll(".ns-banner-slot").forEach((el) => {
    const att = NS_ATT;
    if (!att || att.status === "off") { el.innerHTML = ""; return; }
    el.innerHTML = nsConfirmHtml(att) + (el.dataset.ns === "confirm" ? "" : nsStatusHtml(att));
  });
}
document.addEventListener("click", async (e) => {
  const rd = e.target.closest("[data-ns-read]");
  if (rd) { e.preventDefault(); nsOpenRules("view"); return; }
  const cf = e.target.closest("[data-ns-confirm]");
  if (cf) {
    cf.disabled = true;
    try { await api(`/api/me/registrations/${cf.dataset.nsConfirm}/confirm-attendance`, { method: "POST", body: JSON.stringify({ status: "yes" }) }); } catch (err) { alert(err.message); }
    nsRefresh();
    if (typeof loadMyRegistrations === "function") loadMyRegistrations();
    return;
  }
  const cn = e.target.closest("[data-ns-cancel]");
  if (cn) {
    await cancelMyRegistration(Number(cn.dataset.nsCancel));
    nsRefresh();
  }
});

// ---------------------------------------------------- hooks used by app.js and journey.js --
function nsOnSettings() { applyMaybeShowRulesGate(); }
function nsOnSession() { applyMaybeShowRulesGate(); nsRefresh(); }
function nsRerender() {
  if (NS_GATE_OPEN || !nsEl("rules-modal").classList.contains("hidden")) nsEl("rules-modal-body").innerHTML = nsRulesBodyHtml();
  nsRenderBanner();
  nsaRender();
}
function nsRegNote() {
  const r = nsRules();
  if (!r || !r.enabled) return "";
  return `<p class="ns-reg-note">${nsEsc(nsT("nsRegNote"))} <a href="#" data-ns-read>${nsEsc(nsT("nsReadRules"))}</a></p>`;
}
// Server error codes -> a sentence in the member's language
function nsErrorText(e) {
  const d = e && e.data;
  if (!d) return null;
  if (d.code === "rules_not_accepted") { loadSettings().then(applyMaybeShowRulesGate); return nsT("nsMustAccept"); }
  if (d.code === "cancel_locked") return nsT("nsCancelLocked");
  if (d.code === "no_show_blocked") return nsT("nsBlockedMsg", { until: nsUntilText(d.until) });
  return null;
}
function nsCancelLocked(r) {
  const rs = nsRules();
  if (!rs || !rs.enabled || !r.event || !r.event.date || r.event.date < rs.startDate) return false;
  return r.waitlisted ? (r.event.endDate || r.event.date) < todayStr() : todayStr() >= r.event.date;
}
function nsRegRowExtras(r, finished) {
  const rs = nsRules();
  if (!rs || !rs.enabled || finished || r.waitlisted || r.checkedIn) return "";
  return r.attendanceConfirm === "yes"
    ? `<span class="jy-st st-attended">${nsEsc(nsT("nsConfirmed"))}</span>`
    : `<button type="button" class="primary small" data-ns-confirm="${r.id}">${nsEsc(nsT("nsBtnConfirm"))}</button>`;
}
function nsJourneyCard(att) {
  if (!att || att.status === "off") return "";
  const stLabel = { ok: "nsStatusOk", warning: "nsStatusWarning", blocked: "nsStatusBlocked" }[att.status];
  const misses = att.misses.length
    ? `<div class="jy-list">${att.misses.map((m) => `<div class="jy-row"><div class="jy-row-main"><strong>${nsEsc(m.event ? nsEvName(m.event) : "")}</strong><div class="jy-dim jy-small">${nsEsc(m.event ? nsDate(m.event.date) : "")}${m.attendee ? " · " + nsEsc(m.attendee) : ""}</div></div>${m.waived ? `<span class="jy-st st-attended">${nsEsc(nsT("nsWaived"))}</span>` : `<span class="jy-pill">${nsEsc(nsT("nsCountedN", { n: m.strikeNo }))}</span><span class="jy-pts" style="color:#9b1c1c">${nsEsc(nsT("nsDeductN", { n: m.deduct }))}</span>`}</div>`).join("")}</div>`
    : `<p class="jy-dim">${nsEsc(nsT("nsNoMiss"))}</p>`;
  const blocked = att.blockedEvents.length ? `<p><strong>${nsEsc(nsT("nsBlockedList"))}:</strong> ${att.blockedEvents.map((e) => nsEsc(nsEvName(e)) + " (" + nsEsc(nsDate(e.date)) + ")").join("، ")}</p>` : "";
  return `<div class="card ns-card ns-${att.status}">
    <h2>${nsEsc(nsT("nsCardTitle"))} <span class="ns-chip ns-chip-${att.status}">${nsEsc(nsT(stLabel))}</span></h2>
    <div class="stat-row jy-stats">
      <div class="stat jy-stat"><div class="n">${att.strikes}</div><div class="l">${nsEsc(nsT("nsStrikes"))}</div></div>
      <div class="stat jy-stat ${att.pendingPenalty ? "warn" : ""}"><div class="n">${fmt(att.pendingPenalty)}</div><div class="l">${nsEsc(nsT("nsPendingLbl"))}</div></div>
      <div class="stat jy-stat"><div class="n">${fmt(att.takenPenalty)}</div><div class="l">${nsEsc(nsT("nsTakenLbl"))}</div></div>
    </div>
    ${blocked}
    <h3 style="margin:10px 0 4px;font-size:0.95rem;">${nsEsc(nsT("nsMissList"))}</h3>
    ${misses}
    <p class="hint-note"><a href="#" data-ns-read>${nsEsc(nsT("nsReadRules"))}</a></p>
  </div>`;
}

// ============================================================================ admin tab ==
let NSA = null;
let NSA_TARGET = null;
function nsaF(n) { return Number(n); }
async function nsAdminLoad() {
  try { NSA = await api("/api/admin/no-shows"); } catch (e) { NSA = null; showMsg(nsEl("nsa-msg"), e.message, false); return; }
  nsaFillForm();
  nsaRender();
}
function nsaFillForm() {
  if (!NSA) return;
  const s = NSA.settings;
  nsEl("nsa-enabled").checked = !!s.enabled;
  nsEl("nsa-onlylimited").checked = s.onlyLimited !== false;
  nsEl("nsa-start").value = s.startDate || "";
  nsEl("nsa-deduct1").value = s.deduct1;
  nsEl("nsa-deductnext").value = s.deductNext;
  nsEl("nsa-cap").value = s.pendingCap;
  nsEl("nsa-block2").value = s.block2;
  nsEl("nsa-block3").value = s.block3;
  nsEl("nsa-reseta").value = s.resetAttended;
  nsEl("nsa-resetm").value = s.resetMonths;
  nsEl("nsa-version").textContent = nsT("nsaVersion", { v: s.version });
}
function nsaRender() {
  if (!NSA || !nsEl("nsa-list")) return;
  nsEl("nsa-version").textContent = nsT("nsaVersion", { v: NSA.settings.version });
  // blocked members
  nsEl("nsa-blocked").innerHTML = NSA.blockedMembers.length
    ? `<table><thead><tr><th>${nsEsc(nsT("nsaColMember"))}</th><th>${nsEsc(nsT("nsStrikes"))}</th><th>${nsEsc(nsT("nsBlockedList"))}</th><th></th></tr></thead><tbody>${NSA.blockedMembers.map((m) => `<tr><td><strong>${nsEsc(m.name)}</strong><div class="jy-dim jy-small">#${nsEsc(m.membershipNumber)}</div></td><td>${m.strikes}</td><td style="white-space:normal">${m.events.map((e) => nsEsc(e.nameEn) + " (" + nsEsc(nsDate(e.date)) + ")").join("<br>")}</td><td><button type="button" class="secondary small" data-nsa-member="${nsEsc(m.membershipNumber)}" data-nsa-name="${nsEsc(m.name)}" data-nsa-act="waive">${nsEsc(nsT("nsaBtnWaiveAll"))}</button></td></tr>`).join("")}</tbody></table>`
    : `<p class="hint-note">${nsEsc(nsT("nsaBlockedNone"))}</p>`;
  // list
  const f = nsEl("nsa-filter").value, q = nsEl("nsa-search").value.trim().toLowerCase();
  const rows = NSA.misses.filter((m) => (f === "all" || m.state === f) && (!q || (m.name + " " + m.nickname + " " + m.membershipNumber).toLowerCase().includes(q)));
  nsEl("nsa-list").innerHTML = rows.length
    ? `<table><thead><tr><th>${nsEsc(nsT("nsaColEvent"))}</th><th>${nsEsc(nsT("nsaColMember"))}</th><th>${nsEsc(nsT("nsaColStep"))}</th><th>${nsEsc(nsT("nsaColState"))}</th><th></th></tr></thead><tbody>${rows.map((m) => {
      const step = m.state === "counted" ? nsT("nsaStepText", { n: m.strikeNo, d: m.deduct, b: m.blockN ? nsT("nsaStepBlock", { n: m.blockN }) : "" }) : "—";
      const state = m.state === "waived"
        ? `<span class="jy-st st-attended">${nsEsc(nsT("nsaStateWaived"))}</span><div class="jy-dim jy-small" style="white-space:normal;max-width:280px">${nsEsc(m.waiver ? m.waiver.byName + ": " + m.waiver.reason : "")}</div>`
        : `<span class="jy-st st-missed">${nsEsc(nsT("nsaStateCounted"))}</span>`;
      return `<tr><td><strong>${nsEsc(m.event ? nsEvName(m.event) : "")}</strong><div class="jy-dim jy-small">${nsEsc(m.event ? nsDate(m.event.date) : "")}</div></td><td>${nsEsc(m.name)}${m.attendee ? " · " + nsEsc(m.attendee) : ""}<div class="jy-dim jy-small">#${nsEsc(m.membershipNumber)}</div></td><td>${nsEsc(step)}</td><td>${state}</td><td><button type="button" class="${m.state === "waived" ? "secondary" : "primary"} small" data-nsa-reg="${m.regId}" data-nsa-name="${nsEsc(m.name)}" data-nsa-act="${m.state === "waived" ? "restore" : "waive"}">${nsEsc(nsT(m.state === "waived" ? "nsaBtnRestore" : "nsaBtnWaive"))}</button></td></tr>`;
    }).join("")}</tbody></table>`
    : `<p class="hint-note">${nsEsc(nsT("nsaListNone"))}</p>`;
  // log
  const actKey = { waive: "nsaActWaive", restore: "nsaActRestore", settings: "nsaActSettings" };
  nsEl("nsa-log").innerHTML = NSA.log.length
    ? `<table><thead><tr><th>${nsEsc(nsT("nsaLogWhen"))}</th><th>${nsEsc(nsT("nsaLogWho"))}</th><th>${nsEsc(nsT("nsaLogWhat"))}</th><th>${nsEsc(nsT("nsaLogReason"))}</th></tr></thead><tbody>${NSA.log.map((l) => `<tr><td>${nsEsc(new Date(l.at).toLocaleString(currentLang === "ar" ? "ar-EG-u-nu-latn" : "en-GB"))}</td><td>${nsEsc(l.byName || l.by)}</td><td>${nsEsc(nsT(actKey[l.action] || "nsaActSettings"))}${l.membershipNumber ? `<div class="jy-dim jy-small">#${nsEsc(l.membershipNumber)}</div>` : ""}</td><td style="white-space:normal;max-width:420px">${nsEsc(l.reason || l.details || "")}</td></tr>`).join("")}</tbody></table>`
    : `<p class="hint-note">${nsEsc(nsT("nsaNoLog"))}</p>`;
}
nsEl("nsa-filter").addEventListener("change", nsaRender);
nsEl("nsa-search").addEventListener("input", nsaRender);
nsEl("nsa-save").addEventListener("click", async () => {
  const msg = nsEl("nsa-msg");
  const body = {
    enabled: nsEl("nsa-enabled").checked, startDate: nsEl("nsa-start").value, onlyLimited: nsEl("nsa-onlylimited").checked,
    deduct1: nsaF(nsEl("nsa-deduct1").value), deductNext: nsaF(nsEl("nsa-deductnext").value), pendingCap: nsaF(nsEl("nsa-cap").value),
    block2: nsaF(nsEl("nsa-block2").value), block3: nsaF(nsEl("nsa-block3").value), resetAttended: nsaF(nsEl("nsa-reseta").value), resetMonths: nsaF(nsEl("nsa-resetm").value),
  };
  try {
    NSA = await api("/api/admin/no-show-settings", { method: "PUT", body: JSON.stringify(body) });
    nsaFillForm();
    nsaRender();
    showMsg(msg, nsT("nsaSaved"), true);
    loadSettings();
  } catch (e) {
    showMsg(msg, e.message, false);
  }
});
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-nsa-act]");
  if (!b) return;
  NSA_TARGET = { act: b.dataset.nsaAct, regId: b.dataset.nsaReg || null, mn: b.dataset.nsaMember || null, name: b.dataset.nsaName || "" };
  const waive = NSA_TARGET.act === "waive";
  nsEl("nsa-modal-title").textContent = NSA_TARGET.mn ? nsT(waive ? "nsaWaiveWaiveAll" : "nsaRestoreAll") : nsT(waive ? "nsaWaiveTitle" : "nsaRestoreTitle");
  nsEl("nsa-modal-who").textContent = NSA_TARGET.name;
  nsEl("nsa-modal-help").textContent = nsT(waive ? "nsaWaiveHelp" : "nsaRestoreHelp");
  nsEl("nsa-reason").value = "";
  nsEl("nsa-modal-msg").classList.remove("show");
  nsaCount();
  nsEl("nsa-modal").classList.remove("hidden");
  nsEl("nsa-reason").focus();
});
function nsaCount() {
  const min = (NSA && NSA.settings.minReason) || 20;
  const n = nsEl("nsa-reason").value.trim().length;
  nsEl("nsa-reason-count").textContent = nsT("nsaReasonCount", { n, min });
  nsEl("nsa-modal-ok").disabled = n < min;
}
nsEl("nsa-reason").addEventListener("input", nsaCount);
const nsaCloseModal = () => nsEl("nsa-modal").classList.add("hidden");
nsEl("nsa-modal-close").addEventListener("click", nsaCloseModal);
nsEl("nsa-modal-cancel").addEventListener("click", nsaCloseModal);
nsEl("nsa-modal-ok").addEventListener("click", async () => {
  if (!NSA_TARGET) return;
  const url = NSA_TARGET.mn ? `/api/admin/no-shows/member/${encodeURIComponent(NSA_TARGET.mn)}/${NSA_TARGET.act}` : `/api/admin/no-shows/${NSA_TARGET.regId}/${NSA_TARGET.act}`;
  nsEl("nsa-modal-ok").disabled = true;
  try {
    const res = await api(url, { method: "POST", body: JSON.stringify({ reason: nsEl("nsa-reason").value.trim() }) });
    NSA = res.overview || NSA;
    nsaCloseModal();
    nsaRender();
  } catch (e) {
    showMsg(nsEl("nsa-modal-msg"), e.message, false);
    nsaCount();
  }
});
