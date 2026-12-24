/* Offline gate scanning.
 *
 * What the phone keeps while it has a connection ("scan pack"): for each event the signed-in staff member may
 * check in - who is registered, a short fingerprint of each QR code (never the secret that signs the codes),
 * and who is already in. With no signal a scan is judged from that pack (PASS / FAILED), saved in a queue on
 * the phone, and sent to the server the moment the connection returns. The server re-checks every queued scan
 * exactly like a live one: the first scan of a person wins, later ones are reported as "already checked in".
 *
 * Also here: the saved staff sign-in used to open the app offline, the status bar on the scanner screen, the
 * offline version of the manual check-in list, and the service worker registration (sw.js).
 */

// ------------------------------------------------------------------ storage ----
const OFF_KEYS = { pack: "ahlawyScanPack", queue: "ahlawyScanQueue", session: "ahlawyOfflineSession", device: "ahlawyDeviceId", report: "ahlawyScanReport" };
const OFF_MEM = {}; // used when the browser blocks localStorage (the queue then lives until the page closes)
function offGet(key) {
  try {
    const raw = localStorage.getItem(key);
    if (raw !== null) return JSON.parse(raw);
  } catch (e) { /* blocked or damaged: use memory */ }
  return Object.prototype.hasOwnProperty.call(OFF_MEM, key) ? OFF_MEM[key] : null;
}
function offSet(key, val) {
  OFF_MEM[key] = val;
  try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) { /* memory copy only */ }
}
function offDel(key) {
  delete OFF_MEM[key];
  try { localStorage.removeItem(key); } catch (e) { /* ignore */ }
}

// ------------------------------------------------------------------- sha-256 ----
// Small built-in SHA-256 (the browser's own crypto.subtle only exists on https pages).
const OFF_PRIMES = (() => {
  const out = [];
  for (let n = 2; out.length < 64; n++) if (out.every((p) => n % p)) out.push(n);
  return out;
})();
const OFF_K = OFF_PRIMES.map((p) => Math.floor((Math.cbrt(p) % 1) * 4294967296));
const OFF_H0 = OFF_PRIMES.slice(0, 8).map((p) => Math.floor((Math.sqrt(p) % 1) * 4294967296));
function offSha256Hex(msg) {
  const bytes = new TextEncoder().encode(msg);
  const l = bytes.length;
  const buf = new Uint8Array(((l + 9 + 63) >> 6) << 6);
  buf.set(bytes);
  buf[l] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(buf.length - 4, (l * 8) >>> 0);
  dv.setUint32(buf.length - 8, Math.floor((l * 8) / 4294967296));
  const h = OFF_H0.slice();
  const w = new Uint32Array(64);
  for (let i = 0; i < buf.length; i += 64) {
    for (let j = 0; j < 16; j++) w[j] = dv.getUint32(i + j * 4);
    for (let j = 16; j < 64; j++) {
      const a = w[j - 15], b = w[j - 2];
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[j] = (w[j - 16] + s0 + w[j - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let j = 0; j < 64; j++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + OFF_K[j] + w[j]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
  }
  return h.map((x) => x.toString(16).padStart(8, "0")).join("");
}

// ------------------------------------------------------------- state & helpers ----
const OFF_FETCH_MS = 6000;     // a live scan that has not been answered by now is treated as "no signal"
const OFF_PACK_MAX_AGE = 120000; // refresh the pack at least this often while online
let OFF_LINK_DOWN = false;     // true after a request failed for lack of connection, until one gets through
let OFF_PACK = null;           // { v, at, fetchedAt, staff, events, regs }
let OFF_IDX = { byHash: new Map(), byId: new Map() };
let OFF_PACK_BUSY = false;
let OFF_SYNCING = false;
let OFF_SYNC_NOTE = "";        // last sync problem shown in the status bar ("" = none)
let OFF_ROSTER_MODE = false;   // the manual check-in list is showing the saved list
let OFF_TICK = null;

function offIsNetErr(e) {
  // A refused/aborted fetch has no server answer (api() errors always carry .data).
  return !!e && !e.data && (e instanceof TypeError || e.name === "AbortError" || /failed to fetch|network|load failed/i.test(String(e.message || "")));
}
function offIsStaffSession() {
  return !!(CURRENT_SESSION && CURRENT_SESSION.type === "staff" && ["admin", "staff", "tournament"].includes(CURRENT_SESSION.staff.role));
}
function offPreferOffline() {
  return OFF_LINK_DOWN || navigator.onLine === false;
}
function offQueue() {
  const q = offGet(OFF_KEYS.queue);
  return Array.isArray(q) ? q : [];
}
function offDeviceId() {
  let id = offGet(OFF_KEYS.device);
  if (!id) {
    id = Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);
    offSet(OFF_KEYS.device, id);
  }
  return id;
}
function offNewRef() {
  return `${offDeviceId()}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}
function offTimeoutSignal(ms) {
  const c = new AbortController();
  setTimeout(() => c.abort(), ms);
  return c.signal;
}
function offTime(iso) {
  try { return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); } catch (e) { return ""; }
}

function offBuildIndex(pack) {
  const byHash = new Map(), byId = new Map();
  if (pack && Array.isArray(pack.regs)) pack.regs.forEach((r) => { byHash.set(r.h, r); byId.set(r.i, r); });
  OFF_IDX = { byHash, byId };
}
function offLoadPack() {
  const p = offGet(OFF_KEYS.pack);
  OFF_PACK = p && Array.isArray(p.regs) ? p : null;
  offBuildIndex(OFF_PACK);
}
offLoadPack();

// ----------------------------------------------------------------- scan pack ----
async function offRefreshPack(manual) {
  if (!offIsStaffSession() || OFF_PACK_BUSY) return;
  if (!manual && offPreferOffline()) return;
  OFF_PACK_BUSY = true;
  offRenderStatus();
  try {
    const pack = await api("/api/staff/scan-pack");
    OFF_LINK_DOWN = false;
    pack.fetchedAt = Date.now();
    OFF_PACK = pack;
    offSet(OFF_KEYS.pack, pack);
    offBuildIndex(pack);
    OFF_SYNC_NOTE = "";
  } catch (e) {
    if (offIsNetErr(e)) OFF_LINK_DOWN = true;
    else if (manual) OFF_SYNC_NOTE = e.message || "";
  } finally {
    OFF_PACK_BUSY = false;
    offRenderStatus();
  }
}

// When this phone itself checks someone in (live), its saved list learns it at once, so going offline a moment
// later does not let the same person pass a second time on this phone.
function offMarkIn(regId, whenIso) {
  const reg = OFF_IDX.byId.get(Number(regId));
  if (!reg || reg.c) return;
  reg.c = 1;
  reg.t = whenIso || new Date().toISOString();
  if (OFF_PACK) offSet(OFF_KEYS.pack, OFF_PACK);
}
function offMarkInByCode(code, whenIso) {
  if (!OFF_PACK) return;
  const reg = OFF_IDX.byHash.get(offSha256Hex(String(code || "").trim()).slice(0, 16));
  if (reg) offMarkIn(reg.i, whenIso);
}

// ------------------------------------------------------------------ the queue ----
function offEnqueue(item) {
  const q = offQueue();
  q.push(item);
  offSet(OFF_KEYS.queue, q.slice(-2000));
  offRenderStatus();
}
function offQueuedFor(regId) {
  return offQueue().find((x) => x.regId === regId) || null;
}

// Decides one scan from the saved pack. Returns { outcome: "pass"|"fail"|"retry", name, detail, msg }.
function offDecide(rawCode, ref) {
  const code = String(rawCode || "").trim();
  if (!OFF_PACK) return { outcome: "retry", name: "", detail: t("scanOffNoList"), msg: t("scanOffNoList") };
  const parts = code.split(":");
  if (parts.length !== 3 || parts[0] !== "AHLAWY") return { outcome: "fail", name: "", detail: t("scanInvalid"), msg: t("scanInvalid") };
  const reg = OFF_IDX.byHash.get(offSha256Hex(code).slice(0, 16));
  if (!reg) return { outcome: "fail", name: "", detail: t("scanOffNotInList"), msg: t("scanOffNotInList") };
  if (reg.w) return { outcome: "fail", name: reg.n, detail: t("scanWaitlistDetail"), msg: `${reg.n} — ${t("scanWaitlistDetail")}` };
  const queued = offQueuedFor(reg.i);
  if (queued) {
    const when = offTime(queued.at);
    return { outcome: "fail", name: reg.n, detail: `${t("scanOffAlreadyPhone")} · ${when}`, msg: `${reg.n} — ${t("scanOffAlreadyPhone")} ${when}` };
  }
  if (reg.c) {
    const when = reg.t ? offTime(reg.t) : "";
    return { outcome: "fail", name: reg.n, detail: `${t("scanAlreadyShort")}${when ? " · " + when : ""}`, msg: `${reg.n} — ${t("scanAlready")} ${reg.t ? new Date(reg.t).toLocaleString() : ""}` };
  }
  offEnqueue({ ref, kind: "qr", code, regId: reg.i, eventId: reg.e, name: reg.n, at: new Date().toISOString(), by: offStaffName() });
  return { outcome: "pass", name: reg.n, points: reg.p, detail: `+${fmt(reg.p)} ${t("scanPointsAwarded")} · ${t("scanOffSavedShort")}`, msg: `${reg.n} — ${t("scanOffSaved")} (+${fmt(reg.p)} ${t("scanPointsAwarded")})` };
}
function offStaffName() {
  return CURRENT_SESSION && CURRENT_SESSION.staff ? CURRENT_SESSION.staff.username : "";
}
// Called by the scanner when a live scan could not reach the server.
function offScanFallback(data, ref) {
  const resultMsg = document.getElementById("scan-result-msg");
  const out = offDecide(data, ref);
  if (out.outcome === "retry") SCAN_LAST = { code: data, until: Date.now() + 1500, retry: true };
  showMsg(resultMsg, out.msg, out.outcome === "pass");
  showScanFlash(out.outcome === "pass" ? "pass" : out.outcome, out.name, out.detail);
  return out;
}

// ------------------------------------------------------------------- syncing ----
async function offSync(manual) {
  const q = offQueue();
  if (!q.length || OFF_SYNCING) return;
  if (!offIsStaffSession()) { OFF_SYNC_NOTE = t("scanNetSignIn"); offRenderStatus(); return; }
  if (!manual && offPreferOffline()) return;
  OFF_SYNCING = true;
  OFF_SYNC_NOTE = "";
  offRenderStatus();
  const report = { at: new Date().toISOString(), ok: 0, issues: [] };
  try {
    for (let guard = 0; guard < 20; guard++) {
      const batch = offQueue().slice(0, 200);
      if (!batch.length) break;
      const r = await api("/api/checkin/sync", {
        method: "POST",
        body: JSON.stringify({ scans: batch.map((x) => ({ ref: x.ref, code: x.kind === "qr" ? x.code : undefined, registrationId: x.kind === "manual" ? x.regId : undefined, at: x.at })) }),
      });
      OFF_LINK_DOWN = false;
      const byRef = new Map((r.results || []).map((x) => [x.ref, x]));
      batch.forEach((it) => {
        const res = byRef.get(it.ref);
        if (!res || res.status === "ok") { report.ok++; return; }
        report.issues.push({ name: res.attendeeName || it.name || "", status: res.status, checkedInAt: res.checkedInAt || "", error: res.error || "", scannedAt: it.at });
      });
      const sent = new Set(batch.map((x) => x.ref));
      offSet(OFF_KEYS.queue, offQueue().filter((x) => !sent.has(x.ref)));
    }
    if (report.ok || report.issues.length) {
      const prev = offGet(OFF_KEYS.report);
      const merged = prev && !prev.dismissed ? { at: report.at, ok: (prev.ok || 0) + report.ok, issues: (prev.issues || []).concat(report.issues) } : report;
      offSet(OFF_KEYS.report, merged);
    }
    offRefreshPack(true);
    if (typeof CHECKIN_ROSTER !== "undefined" && OFF_ROSTER_MODE) loadCheckinRoster(true);
  } catch (e) {
    if (offIsNetErr(e)) OFF_LINK_DOWN = true;
    else if (e.sessionExpired) OFF_SYNC_NOTE = t("scanNetSignIn");
    else OFF_SYNC_NOTE = e.message || t("errGeneric");
  } finally {
    OFF_SYNCING = false;
    offRenderStatus();
  }
}

// A check-in from the manual list when there is no signal.
function offQueueManual(regId, ref) {
  const reg = OFF_IDX.byId.get(regId);
  if (!reg) return { ok: false, msg: t("scanOffNotInList") };
  if (reg.w) return { ok: false, msg: `${reg.n} — ${t("scanWaitlistDetail")}` };
  const queued = offQueuedFor(regId);
  if (queued) return { ok: false, msg: `${reg.n} — ${t("scanOffAlreadyPhone")} ${offTime(queued.at)}` };
  if (reg.c) return { ok: false, msg: `${reg.n} — ${t("scanAlready")} ${reg.t ? new Date(reg.t).toLocaleString() : ""}` };
  offEnqueue({ ref: ref || offNewRef(), kind: "manual", regId, eventId: reg.e, name: reg.n, at: new Date().toISOString(), by: offStaffName() });
  return { ok: true, msg: `${reg.n} — ${t("scanOffSaved")} (+${fmt(reg.p)} ${t("scanPointsAwarded")})` };
}

// Rows for the manual check-in list built from the saved pack (same fields as GET /api/staff/events/:id/roster).
function offRosterRows(eventId) {
  if (!OFF_PACK) return [];
  const queued = new Map(offQueue().map((x) => [x.regId, x]));
  return OFF_PACK.regs.filter((r) => r.e === Number(eventId)).map((r) => {
    const q = queued.get(r.i);
    return {
      registrationId: r.i, attendeeName: r.n, membershipNumber: r.m, eventNo: r.no, memberUid: null,
      phone: "", hasPhone: false, checkedIn: !!(r.c || q), checkInAt: r.t || (q ? q.at : null), waitlisted: !!r.w,
      teamId: null, teamName: r.tm, registeredAt: null, whatsappConfirmedAt: null, whatsappReminderAt: null,
      whatsappDayOfAt: null, attendanceConfirm: null, attendanceConfirmAt: null, qrDataUrl: null,
    };
  }).sort((a, b) => a.attendeeName.localeCompare(b.attendeeName));
}
// Gives the event dropdown on the scanner screen its choices from the pack when the app started with no event list.
function offEnsureEventSelect() {
  const sel = document.getElementById("checkin-event-select");
  if (!sel || !OFF_PACK || (sel.options.length && sel.options[0].value)) return;
  sel.innerHTML = OFF_PACK.events.map((ev) => `<option value="${ev.id}">${escapeAttr(currentLang === "ar" && ev.nameAr ? ev.nameAr : ev.nameEn)} — ${ev.date}</option>`).join("");
}

// -------------------------------------------------------------------- status bar ----
function offRenderStatus() {
  const bar = document.getElementById("scan-net");
  if (!bar) return;
  const q = offQueue();
  const down = offPreferOffline();
  const have = !!OFF_PACK;
  let text;
  if (OFF_SYNCING) text = t("scanNetSyncing").replace("{n}", fmt(q.length));
  else if (down) text = have ? t("scanNetOffline") : t("scanNetOfflineNoList");
  else if (have) text = t("scanNetOnlineReady").replace("{n}", fmt(OFF_PACK.regs.length)).replace("{time}", offTime(OFF_PACK.at));
  else text = t("scanNetOnlineNoList");
  bar.className = "scan-net " + (down ? "off" : have ? "on" : "warn");
  document.getElementById("scan-net-text").textContent = text;
  const queueEl = document.getElementById("scan-net-queue");
  queueEl.textContent = q.length ? t("scanNetQueued").replace("{n}", fmt(q.length)) : "";
  queueEl.classList.toggle("hidden", !q.length);
  const noteEl = document.getElementById("scan-net-note");
  noteEl.textContent = OFF_SYNC_NOTE;
  noteEl.classList.toggle("hidden", !OFF_SYNC_NOTE);
  document.getElementById("scan-net-sync").classList.toggle("hidden", !q.length || down || OFF_SYNCING);
  const packBtn = document.getElementById("scan-net-pack");
  packBtn.classList.toggle("hidden", down);
  packBtn.disabled = OFF_PACK_BUSY;
  // report of the last sync
  const rep = offGet(OFF_KEYS.report);
  const repEl = document.getElementById("scan-net-report");
  if (rep && !rep.dismissed && (rep.ok || (rep.issues && rep.issues.length))) {
    const bad = rep.issues || [];
    const rows = bad.map((x) => {
      let why;
      if (x.status === "already") why = t("scanNetItemAlready").replace("{time}", offTime(x.checkedInAt));
      else if (x.status === "waitlist") why = t("scanNetItemWaitlist");
      else why = t("scanNetItemInvalid").replace("{why}", x.error || x.status);
      return `<li><strong>${escapeAttr(x.name || "?")}</strong> — ${escapeAttr(why)}</li>`;
    }).join("");
    repEl.innerHTML = `<div class="snr-head">${escapeAttr(t("scanNetReportTitle").replace("{ok}", fmt(rep.ok || 0)).replace("{bad}", fmt(bad.length)))}</div>${rows ? `<ul>${rows}</ul>` : ""}<button type="button" class="secondary sn-btn" id="scan-net-dismiss">${escapeAttr(t("scanNetReportDismiss"))}</button>`;
    repEl.classList.remove("hidden");
  } else {
    repEl.innerHTML = "";
    repEl.classList.add("hidden");
  }
}
document.addEventListener("click", (e) => {
  if (e.target.closest("#scan-net-sync")) offSync(true);
  else if (e.target.closest("#scan-net-pack")) offRefreshPack(true);
  else if (e.target.closest("#scan-net-dismiss")) {
    offSet(OFF_KEYS.report, { dismissed: true });
    offRenderStatus();
  }
});

// ------------------------------------------------------------ session & timers ----
// A signed-in gate account is remembered on the phone so the app can open with no signal (for up to 3 days).
function offRememberSession() {
  if (offIsStaffSession() && !CURRENT_SESSION.offlineCached) offSet(OFF_KEYS.session, { staff: CURRENT_SESSION.staff, savedAt: Date.now() });
}
function offCachedSession() {
  const s = offGet(OFF_KEYS.session);
  if (!s || !s.staff || Date.now() - (s.savedAt || 0) > 3 * 86400000) return null;
  return { type: "staff", staff: s.staff, offlineCached: true };
}
// Forget the saved sign-in and the saved list (sign-out, expired session). Scans still waiting to be sent stay.
function offForgetSession() {
  offDel(OFF_KEYS.session);
  offDel(OFF_KEYS.pack);
  OFF_PACK = null;
  offBuildIndex(null);
}
// Called from updateUIForSession() every time the signed-in state changes.
function offSessionChanged() {
  if (offIsStaffSession()) {
    offRememberSession();
    offRenderStatus();
    offTickNow();
    if (!OFF_TICK) OFF_TICK = setInterval(offTickNow, 15000);
  } else {
    if (OFF_TICK) { clearInterval(OFF_TICK); OFF_TICK = null; }
    if (!(CURRENT_SESSION && CURRENT_SESSION.offlineCached)) offForgetSession();
    offRenderStatus();
  }
}
// Is the server reachable? Any answer (even "please sign in") means yes.
async function offProbe() {
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), 3500);
  try {
    await fetch("/api/auth/me", { credentials: "include", cache: "no-store", signal: ctrl.signal });
    return true;
  } catch (e) {
    return false;
  } finally {
    clearTimeout(to);
  }
}
async function offTickNow() {
  if (!offIsStaffSession()) return;
  if (navigator.onLine === false) { OFF_LINK_DOWN = true; offRenderStatus(); return; }
  if (OFF_LINK_DOWN) {
    if (await offProbe()) {
      OFF_LINK_DOWN = false;
      if (CURRENT_SESSION && CURRENT_SESSION.offlineCached) { await checkSession(); }
    } else { offRenderStatus(); return; }
  }
  if (!offIsStaffSession()) return;
  if (offQueue().length) await offSync(false);
  if (!OFF_PACK || Date.now() - (OFF_PACK.fetchedAt || 0) > OFF_PACK_MAX_AGE) await offRefreshPack(false);
  offRenderStatus();
}
window.addEventListener("online", () => { OFF_LINK_DOWN = false; offTickNow(); });
window.addEventListener("offline", () => { OFF_LINK_DOWN = true; offRenderStatus(); });
// A slow offline scan list is refreshed when a different event is picked on the scanner screen.
document.addEventListener("change", (e) => {
  if (e.target && e.target.id === "checkin-event-select") offRenderStatus();
});

// ------------------------------------------------------------- service worker ----
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => { /* not available here (e.g. private window): the scanner still works online */ });
  });
}
