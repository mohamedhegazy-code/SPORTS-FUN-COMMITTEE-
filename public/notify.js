"use strict";
// Notifications: the bell + inbox (members) / reminders (committee), email address and switches in Member Profile,
// the "add your email" banner, the reset-password page opened from the emailed link, and the admin announcement form.
// Shares helpers with app.js (api, t, showMsg, escapeAttr, switchTab, switchAdminTab, eventLabel, EVENTS_DATA,
// CURRENT_SESSION, currentLang).

const NF = { kind: null, items: [], unread: 0, open: false, timer: null, staff: null, settings: null };
const NF_POLL_MS = 60000;

function nfKind() {
  if (!CURRENT_SESSION) return null;
  if (CURRENT_SESSION.type === "member") return "member";
  if (CURRENT_SESSION.type === "staff" && CURRENT_SESSION.staff && (CURRENT_SESSION.staff.role === "admin" || CURRENT_SESSION.staff.role === "tournament")) return "staff";
  return null;
}
// Keeps an address (always left-to-right) in one piece inside an Arabic sentence.
const nfLtr = (s) => "\u2066" + s + "\u2069";
const nfFill = (s, vars) => String(s).replace(/\{(\w+)\}/g, (_, k) => (vars[k] === undefined ? "" : k === "email" ? nfLtr(vars[k]) : vars[k]));
function nfWhen(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return "";
  const mins = Math.round((Date.now() - d.getTime()) / 60000);
  if (mins < 1) return t("nfJustNow");
  try {
    return d.toLocaleString(currentLang === "ar" ? "ar-EG" : "en-GB", { dateStyle: "medium", timeStyle: "short" });
  } catch (e) {
    return d.toISOString().slice(0, 16).replace("T", " ");
  }
}
function nfSetBadge(n) {
  const b = document.getElementById("nf-badge");
  if (!b) return;
  if (n > 0) {
    b.textContent = n > 9 ? "9+" : String(n);
    b.classList.remove("hidden");
  } else b.classList.add("hidden");
  const bell = document.getElementById("nf-bell");
  if (bell) bell.setAttribute("aria-label", t(NF.kind === "staff" ? "rmTitle" : "nfBell") + (n > 0 ? " (" + n + ")" : ""));
}

// ---------------------------------------------------------------- member inbox ----
async function nfLoadMember(full) {
  try {
    if (!full) {
      const r = await api("/api/me/notifications?count=1");
      NF.unread = r.unread;
      nfSetBadge(r.unread);
      return;
    }
    const r = await api("/api/me/notifications");
    NF.items = r.items;
    NF.unread = r.unread;
    nfSetBadge(r.unread);
    nfRenderList();
  } catch (e) {
    if (full) document.getElementById("nf-list").innerHTML = `<div class="nf-empty">${escapeAttr(t("nfLoadFailed"))}</div>`;
  }
}
function nfRenderMemberList() {
  const box = document.getElementById("nf-list");
  if (!NF.items.length) {
    box.innerHTML = `<div class="nf-empty">${escapeAttr(t("nfEmpty"))}</div>`;
    return;
  }
  const ar = currentLang === "ar";
  box.innerHTML = NF.items
    .map(
      (n) =>
        `<button type="button" class="nf-item${n.read ? "" : " unread"}" data-id="${n.id}" data-view="${escapeAttr(n.view || "events")}">` +
        `<span class="nf-t">${escapeAttr(ar ? n.titleAr || n.titleEn : n.titleEn || n.titleAr)}</span>` +
        `<span class="nf-b">${escapeAttr(ar ? n.bodyAr || n.bodyEn : n.bodyEn || n.bodyAr)}</span>` +
        `<span class="nf-d">${escapeAttr(nfWhen(n.createdAt))}</span></button>`
    )
    .join("");
  box.querySelectorAll(".nf-item").forEach((el) =>
    el.addEventListener("click", async () => {
      const id = Number(el.dataset.id);
      const item = NF.items.find((x) => x.id === id);
      if (item && !item.read) {
        item.read = true;
        NF.unread = Math.max(0, NF.unread - 1);
        nfSetBadge(NF.unread);
        el.classList.remove("unread");
        api("/api/me/notifications/read", { method: "POST", body: JSON.stringify({ ids: [id] }) }).catch(() => {});
      }
      nfClose();
      if (typeof switchTab === "function") switchTab(el.dataset.view === "events" ? "events" : "mypoints");
    })
  );
}

// ---------------------------------------------------------------- committee reminders ----
async function nfLoadStaff() {
  try {
    const r = await api("/api/admin/reminders");
    NF.staff = r;
    const n = r.events.length + (r.passwordRequests || 0) + (r.mailFailed ? 1 : 0);
    nfSetBadge(n);
    nfRenderList();
  } catch (e) {
    NF.staff = null;
    document.getElementById("nf-wrap").classList.add("hidden");
  }
}
function nfRenderStaffList() {
  const box = document.getElementById("nf-list");
  const r = NF.staff;
  if (!r) return;
  const ar = currentLang === "ar";
  const rows = [];
  for (const ev of r.events) {
    const when = ev.days === 0 ? t("rmToday") : ev.days === 1 ? t("rmTomorrow") : nfFill(t("rmInDays"), { n: ev.days });
    const cap = ev.max == null ? "" : " / " + ev.max;
    rows.push(
      `<button type="button" class="nf-item" data-go="events"><span class="nf-t">${escapeAttr(ar ? ev.nameAr : ev.nameEn)}</span>` +
        `<span class="nf-b">${escapeAttr(when)} · ${escapeAttr(ev.date)}${ev.startTime ? " " + escapeAttr(ev.startTime) : ""}</span>` +
        `<span class="nf-d">${escapeAttr(nfFill(t("rmCounts"), { c: ev.confirmed + cap, w: ev.waiting }))}</span></button>`
    );
  }
  if (r.passwordRequests) rows.push(`<button type="button" class="nf-item unread" data-go="alerts"><span class="nf-t">${escapeAttr(nfFill(t("rmRequests"), { n: r.passwordRequests }))}</span></button>`);
  if (r.mailFailed) rows.push(`<button type="button" class="nf-item unread" data-go="alerts"><span class="nf-t">${escapeAttr(nfFill(t("rmMailFailed"), { n: r.mailFailed }))}</span></button>`);
  if (r.mailQueued) rows.push(`<button type="button" class="nf-item" data-go="messages"><span class="nf-t">${escapeAttr(nfFill(t("rmMailQueued"), { n: r.mailQueued }))}</span></button>`);
  box.innerHTML = rows.length ? rows.join("") : `<div class="nf-empty">${escapeAttr(t("rmNone"))}</div>`;
  box.querySelectorAll(".nf-item").forEach((el) =>
    el.addEventListener("click", () => {
      nfClose();
      if (typeof switchTab === "function") switchTab("admin");
      if (typeof switchAdminTab === "function") switchAdminTab(el.dataset.go);
    })
  );
}

// ---------------------------------------------------------------- bell wiring ----
function nfRenderList() {
  const kind = NF.kind;
  document.getElementById("nf-head-title").textContent = t(kind === "staff" ? "rmTitle" : "nfTitle");
  document.getElementById("nf-markall").classList.toggle("hidden", kind !== "member");
  if (kind === "member") nfRenderMemberList();
  else if (kind === "staff") nfRenderStaffList();
}
function nfRerender() {
  if (!NF.kind) return;
  nfSetBadge(NF.kind === "member" ? NF.unread : NF.staff ? NF.staff.events.length + (NF.staff.passwordRequests || 0) + (NF.staff.mailFailed ? 1 : 0) : 0);
  if (NF.open) nfRenderList();
  nfRenderSettings();
}
function nfClose() {
  NF.open = false;
  document.getElementById("nf-panel").classList.add("hidden");
  document.getElementById("nf-bell").setAttribute("aria-expanded", "false");
}
function nfToggle() {
  if (NF.open) return nfClose();
  NF.open = true;
  document.getElementById("nf-panel").classList.remove("hidden");
  document.getElementById("nf-bell").setAttribute("aria-expanded", "true");
  nfRenderList();
  if (NF.kind === "member") nfLoadMember(true);
  else if (NF.kind === "staff") nfLoadStaff();
}
// Called by updateUIForSession() whenever the sign-in state changes.
function nfSessionChanged() {
  const kind = nfKind();
  NF.kind = kind;
  const wrap = document.getElementById("nf-wrap");
  if (NF.timer) { clearInterval(NF.timer); NF.timer = null; }
  nfClose();
  wrap.classList.toggle("hidden", !kind);
  NF.items = []; NF.unread = 0; NF.staff = null; NF.settings = null;
  nfSetBadge(0);
  nfRenderBanner();
  if (!kind) return;
  const poll = () => (kind === "member" ? nfLoadMember(false) : nfLoadStaff());
  poll();
  NF.timer = setInterval(() => { if (!document.hidden) poll(); }, NF_POLL_MS);
  if (kind === "member") nfSettingsLoad();
}
document.getElementById("nf-bell").addEventListener("click", (e) => { e.stopPropagation(); nfToggle(); });
document.getElementById("nf-panel").addEventListener("click", (e) => e.stopPropagation());
document.addEventListener("click", () => { if (NF.open) nfClose(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && NF.open) { nfClose(); document.getElementById("nf-bell").focus(); } });
document.getElementById("nf-markall").addEventListener("click", async () => {
  try {
    await api("/api/me/notifications/read", { method: "POST", body: JSON.stringify({ all: true }) });
    NF.items.forEach((n) => (n.read = true));
    NF.unread = 0;
    nfSetBadge(0);
    nfRenderList();
  } catch (e) { /* the list stays as it is */ }
});

// ---------------------------------------------------------------- "add your email" banner ----
const NF_SNOOZE_KEY = "myahlawyEmailBannerUntil";
function nfSnoozed() {
  try { return Number(localStorage.getItem(NF_SNOOZE_KEY) || 0) > Date.now(); } catch (e) { return false; }
}
function nfRenderBanner() {
  const box = document.getElementById("email-reminder");
  if (!box) return;
  const m = CURRENT_SESSION && CURRENT_SESSION.type === "member" ? CURRENT_SESSION.member : null;
  box.classList.toggle("hidden", !(m && !m.email && !nfSnoozed()));
}
document.getElementById("email-reminder-btn").addEventListener("click", () => {
  if (typeof switchTab === "function") switchTab("mypoints");
  const card = document.getElementById("nf-settings-card");
  if (card) { card.scrollIntoView({ behavior: "smooth", block: "center" }); const i = document.getElementById("nf-email-input"); if (i) i.focus({ preventScroll: true }); }
});
document.getElementById("email-reminder-later").addEventListener("click", () => {
  try { localStorage.setItem(NF_SNOOZE_KEY, String(Date.now() + 7 * 86400000)); } catch (e) { /* storage blocked: it just returns next visit */ }
  nfRenderBanner();
});

// ---------------------------------------------------------------- Member Profile: email + switches ----
async function nfSettingsLoad() {
  try {
    NF.settings = await api("/api/me/mail-settings");
    nfRenderSettings();
  } catch (e) { /* settings card stays as it is */ }
}
function nfRenderSettings() {
  const s = NF.settings;
  const card = document.getElementById("nf-settings-card");
  if (!card) return;
  const m = CURRENT_SESSION && CURRENT_SESSION.type === "member" ? CURRENT_SESSION.member : null;
  card.classList.toggle("hidden", !m);
  if (!m || !s) return;
  document.getElementById("nf-email-status").textContent = s.hasEmail ? nfFill(t("nfSetHasEmail"), { email: s.emailMasked }) : t("nfSetNoEmail");
  document.getElementById("nf-email-pw-wrap").classList.toggle("hidden", !!m.signedInWithPasskey);
  const ev = document.getElementById("nf-sw-events"), an = document.getElementById("nf-sw-ann");
  if (document.activeElement !== ev) ev.checked = !!s.events;
  if (document.activeElement !== an) an.checked = !!s.announcements;
  document.getElementById("nf-off-note").classList.toggle("hidden", !!s.canSend);
}
document.getElementById("nf-email-save").addEventListener("click", async () => {
  const msg = document.getElementById("nf-email-msg");
  const email = document.getElementById("nf-email-input").value.trim();
  const pwEl = document.getElementById("nf-email-pw");
  const m = CURRENT_SESSION && CURRENT_SESSION.member;
  if (!email || (!(m && m.signedInWithPasskey) && !pwEl.value)) {
    highlightMissingFields([!email ? "nf-email-input" : null, !(m && m.signedInWithPasskey) && !pwEl.value ? "nf-email-pw" : null].filter(Boolean));
    return showMsg(msg, t("errFillFields"), false);
  }
  try {
    const r = await api("/api/me/email", { method: "PUT", body: JSON.stringify({ email, password: pwEl.value }) });
    NF.settings = r;
    if (m) m.email = email;
    pwEl.value = "";
    document.getElementById("nf-email-input").value = "";
    showMsg(msg, t("nfSetEmailSaved"), true);
    nfRenderSettings();
    nfRenderBanner();
    nfLoadMember(false);
  } catch (e) {
    showMsg(msg, e.message, false);
  }
});
async function nfSaveSwitches() {
  const msg = document.getElementById("nf-sw-msg");
  try {
    const r = await api("/api/me/mail-settings", { method: "PUT", body: JSON.stringify({ events: document.getElementById("nf-sw-events").checked, announcements: document.getElementById("nf-sw-ann").checked }) });
    NF.settings = r;
    showMsg(msg, t("nfSetSaved"), true);
  } catch (e) {
    showMsg(msg, e.message, false);
  }
}
document.getElementById("nf-sw-events").addEventListener("change", nfSaveSwitches);
document.getElementById("nf-sw-ann").addEventListener("change", nfSaveSwitches);

// ---------------------------------------------------------------- reset password from the emailed link ----
let RS_TOKEN = "";
function rsClose() { document.getElementById("reset-token-modal").classList.add("hidden"); RS_TOKEN = ""; }
async function nfHandleResetLink() {
  let token = "";
  try { token = new URLSearchParams(location.search).get("reset") || ""; } catch (e) { return; }
  if (!token) return;
  try { history.replaceState(null, "", location.pathname + location.hash); } catch (e) { /* address bar keeps the token: harmless, single use */ }
  const modal = document.getElementById("reset-token-modal");
  const msg = document.getElementById("rs-msg");
  document.getElementById("rs-login").classList.add("hidden");
  modal.classList.remove("hidden");
  try {
    const r = await api("/api/auth/reset-check", { method: "POST", body: JSON.stringify({ token }) });
    RS_TOKEN = token;
    document.getElementById("rs-who").textContent = nfFill(t("rsWho"), { id: r.loginId, name: r.name });
    document.getElementById("rs-user").value = r.loginId;
    document.getElementById("rs-form").classList.remove("hidden");
    modal.dataset.loginId = r.loginId;
    msg.classList.remove("show", "ok", "err");
    msg.textContent = "";
    document.getElementById("rs-new").focus();
  } catch (e) {
    document.getElementById("rs-form").classList.add("hidden");
    document.getElementById("rs-who").textContent = "";
    showMsg(msg, t("rsBad"), false);
  }
}
document.getElementById("rs-close").addEventListener("click", rsClose);
document.getElementById("rs-submit").addEventListener("click", async () => {
  const msg = document.getElementById("rs-msg");
  const p1 = document.getElementById("rs-new").value, p2 = document.getElementById("rs-new2").value;
  if (!p1 || !p2) { highlightMissingFields(["rs-new", "rs-new2"]); return showMsg(msg, t("errFillFields"), false); }
  if (p1.length < 6) return showMsg(msg, t("errPasswordShort"), false);
  if (p1 !== p2) return showMsg(msg, t("rsMismatch"), false);
  try {
    const r = await api("/api/auth/reset-with-token", { method: "POST", body: JSON.stringify({ token: RS_TOKEN, newPassword: p1 }) });
    RS_TOKEN = "";
    document.getElementById("rs-form").classList.add("hidden");
    document.getElementById("rs-new").value = "";
    document.getElementById("rs-new2").value = "";
    showMsg(msg, nfFill(t("rsDone"), { id: r.loginId }), true);
    document.getElementById("rs-login").classList.remove("hidden");
  } catch (e) {
    showMsg(msg, e.data && e.data.code === "bad_token" ? t("rsBad") : e.message, false);
  }
});
document.getElementById("rs-login").addEventListener("click", () => {
  rsClose();
  const b = document.getElementById("header-login-btn");
  if (b) b.click();
});

// ---------------------------------------------------------------- Admin: announcements ----
let AN_PREVIEW_OK = false;
async function anAdminLoad() {
  const card = document.getElementById("an-card");
  if (!card || card.classList.contains("hidden") || !CURRENT_SESSION || CURRENT_SESSION.type !== "staff" || CURRENT_SESSION.staff.role !== "admin") return;
  const sel = document.getElementById("an-event");
  const keep = sel.value;
  sel.innerHTML = `<option value="">${escapeAttr(t("anPickEvent"))}</option>` + (typeof EVENTS_DATA !== "undefined" ? EVENTS_DATA : []).map((ev) => `<option value="${ev.id}">${escapeAttr(eventLabel(ev))} - ${escapeAttr(ev.date)}</option>`).join("");
  if (keep) sel.value = keep;
  try {
    const r = await api("/api/admin/announcements");
    const lim = document.getElementById("an-limit");
    lim.textContent = (r.emailOn ? "" : t("anEmailOff") + " ") + nfFill(t("anLimit"), { limit: r.dailyLimit, queued: r.queued, today: r.sentToday });
    const box = document.getElementById("an-history");
    const ar = currentLang === "ar";
    box.innerHTML = r.list.length
      ? r.list
          .map(
            (a) =>
              `<div class="an-row"><b>${escapeAttr(ar ? a.titleAr || a.titleEn : a.titleEn || a.titleAr)}</b>` +
              `<small>${escapeAttr(nfWhen(a.createdAt))} · ${escapeAttr(a.byName || a.by)}${a.eventName ? " · " + escapeAttr(a.eventName) : ""}</small>` +
              `<small>${escapeAttr(nfFill(t("anStat"), { n: a.recipients, sent: a.sent, waiting: a.waiting, failed: a.failed, read: a.read }))}</small></div>`
          )
          .join("")
      : `<p class="hint-note">${escapeAttr(t("anNone"))}</p>`;
  } catch (e) { /* the card still works without history */ }
}
function anBody(extra) {
  return Object.assign(
    {
      audience: document.getElementById("an-audience").value,
      eventId: Number(document.getElementById("an-event").value) || null,
      titleAr: document.getElementById("an-title-ar").value,
      titleEn: document.getElementById("an-title-en").value,
      bodyAr: document.getElementById("an-body-ar").value,
      bodyEn: document.getElementById("an-body-en").value,
    },
    extra || {}
  );
}
document.getElementById("an-audience").addEventListener("change", () => {
  document.getElementById("an-event").classList.toggle("hidden", document.getElementById("an-audience").value !== "event");
  document.getElementById("an-preview").textContent = "";
});
document.getElementById("an-check").addEventListener("click", async () => {
  const msg = document.getElementById("an-msg");
  try {
    const r = await api("/api/admin/announcements", { method: "POST", body: JSON.stringify(anBody({ dryRun: true })) });
    document.getElementById("an-preview").textContent = nfFill(t("anPreview"), { n: r.preview.members, e: r.preview.emails });
    msg.classList.remove("show");
  } catch (e) {
    showMsg(msg, e.message, false);
  }
});
document.getElementById("an-send").addEventListener("click", async () => {
  const msg = document.getElementById("an-msg");
  const b = anBody();
  if (!(b.titleAr.trim() || b.titleEn.trim()) || !(b.bodyAr.trim() || b.bodyEn.trim())) return showMsg(msg, t("anNeedText"), false);
  try {
    const p = await api("/api/admin/announcements", { method: "POST", body: JSON.stringify(anBody({ dryRun: true })) });
    if (!confirm(nfFill(t("anConfirm"), { n: p.preview.members, e: p.preview.emails }))) return;
    await api("/api/admin/announcements", { method: "POST", body: JSON.stringify(anBody({ confirm: true })) });
    showMsg(msg, t("anSent"), true);
    ["an-title-ar", "an-title-en", "an-body-ar", "an-body-en"].forEach((id) => (document.getElementById(id).value = ""));
    document.getElementById("an-preview").textContent = "";
    anAdminLoad();
  } catch (e) {
    showMsg(msg, e.message, false);
  }
});

nfHandleResetLink();
if (typeof CURRENT_SESSION !== "undefined" && CURRENT_SESSION) nfSessionChanged(); // the page restored a session before this file loaded
