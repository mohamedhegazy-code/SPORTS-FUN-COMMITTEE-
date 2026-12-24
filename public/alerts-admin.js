"use strict";
// Admin > "Alert from members": the badge, the committee member's own email / SMS settings, channel status and the
// delivery log. The list of password requests itself is loadResetRequests() in app.js (it lives on this tab now).
// Shares helpers with app.js (api, t, showMsg, escapeAttr, fmt, rrWhen, staffCan, CURRENT_SESSION).

let AL_STATE = null;

function alSetBadge(n) {
  const b = document.getElementById("admin-tab-badge-alerts");
  if (!b) return;
  if (n > 0) {
    b.textContent = n > 9 ? "9+" : String(n);
    b.classList.remove("hidden");
  } else b.classList.add("hidden");
}
function alIsStaffAdmin() {
  return !!(CURRENT_SESSION && CURRENT_SESSION.type === "staff" && CURRENT_SESSION.staff && CURRENT_SESSION.staff.role === "admin" && typeof staffCan === "function" && staffCan("members"));
}
// Light refresh used by the 30-second poll and after sign-in: only the badge.
async function alPollBadge() {
  if (!alIsStaffAdmin()) return;
  try {
    const r = await api("/api/admin/alerts");
    alSetBadge(r.open);
  } catch (e) { /* the badge is a convenience */ }
}
function alChannelHtml(key, c, canConfigure) {
  const name = t(key === "email" ? "alChanEmail" : "alChanSms");
  let state;
  if (!c.configured) state = `<span class="al-pill al-off">${escapeAttr(t("alNotSetUp"))}</span>`;
  else if (!c.enabled) state = `<span class="al-pill al-paused">${escapeAttr(t("alPaused"))}</span>`;
  else state = `<span class="al-pill al-on">${escapeAttr(t("alReady"))}</span>`;
  const sw = canConfigure && c.configured
    ? `<label class="checkbox-row al-sw"><input type="checkbox" data-chan="${key}" ${c.enabled ? "checked" : ""} /> <span>${escapeAttr(t("alChannelOn"))}</span></label>`
    : "";
  return `<div class="al-chan"><b>${escapeAttr(name)}</b> ${state}${sw}</div>`;
}
function alRender() {
  const s = AL_STATE;
  if (!s) return;
  alSetBadge(s.open);
  document.getElementById("al-channels").innerHTML = alChannelHtml("email", s.channels.email, s.canConfigure) + alChannelHtml("sms", s.channels.sms, s.canConfigure);
  document.querySelectorAll("#al-channels input[data-chan]").forEach((cb) =>
    cb.addEventListener("change", async () => {
      try {
        await api("/api/admin/alerts/settings", { method: "PUT", body: JSON.stringify(cb.dataset.chan === "email" ? { emailEnabled: cb.checked } : { smsEnabled: cb.checked }) });
        alLoad();
      } catch (e) {
        showMsg(document.getElementById("al-msg"), e.message, false);
        cb.checked = !cb.checked;
      }
    })
  );
  const emailEl = document.getElementById("al-email");
  if (document.activeElement !== emailEl) {
    emailEl.value = s.mine.alertEmail;
    document.getElementById("al-phone").value = s.mine.alertPhone;
    document.getElementById("al-email-on").checked = s.mine.alertEmailOn;
    document.getElementById("al-sms-on").checked = s.mine.alertSmsOn;
  }
  document.getElementById("al-email-on").disabled = !s.channels.email.configured;
  document.getElementById("al-sms-on").disabled = !s.channels.sms.configured;
  const note = document.getElementById("al-log-note");
  note.textContent = t("alLogNote").replace("{n}", String(s.groupMinutes));
  const log = document.getElementById("al-log");
  log.innerHTML = s.log.length
    ? s.log
        .map((x) => `<div class="al-log-row ${x.status === "failed" ? "al-failed" : ""}"><span>${escapeAttr(rrWhen(x.at))}</span><span>${escapeAttr(t(x.channel === "email" ? "alChanEmail" : "alChanSms"))}</span><bdi>${escapeAttr(x.to)}</bdi><span>${escapeAttr(x.kind === "test" ? t("alKindTest") : t("alKindPw").replace("{n}", String(x.count)))}</span><span class="al-status">${escapeAttr(x.status === "sent" ? t("alSent") : t("alFailed") + (x.error ? ": " + x.error : ""))}</span></div>`)
        .join("")
    : `<p class="hint-note">${escapeAttr(t("alLogEmpty"))}</p>`;
}
async function alLoad() {
  if (!document.getElementById("al-channels")) return;
  try {
    AL_STATE = await api("/api/admin/alerts");
    alRender();
  } catch (e) {
    showMsg(document.getElementById("al-msg"), e.message, false);
  }
}
function alAdminLoad() {
  alLoad();
  if (typeof loadResetRequests === "function") loadResetRequests();
}
async function alSave() {
  const msg = document.getElementById("al-msg");
  try {
    const r = await api("/api/admin/alerts/me", {
      method: "PUT",
      body: JSON.stringify({
        alertEmail: document.getElementById("al-email").value,
        alertPhone: document.getElementById("al-phone").value,
        alertEmailOn: document.getElementById("al-email-on").checked,
        alertSmsOn: document.getElementById("al-sms-on").checked,
      }),
    });
    if (AL_STATE) AL_STATE.mine = r.mine;
    showMsg(msg, t("alSaved"), true);
    alLoad();
  } catch (e) {
    showMsg(msg, e.message, false);
  }
}
async function alTest() {
  const msg = document.getElementById("al-msg");
  try {
    await alSave();
    const r = await api("/api/admin/alerts/test", { method: "POST", body: "{}" });
    const parts = Object.entries(r.results).map(([k, v]) => `${t(k === "email" ? "alChanEmail" : "alChanSms")}: ${v.ok ? t("alSent") : t("alFailed") + " (" + v.error + ")"}`);
    showMsg(msg, parts.join(" · "), Object.values(r.results).every((v) => v.ok));
    alLoad();
  } catch (e) {
    showMsg(msg, e.message, false);
  }
}
document.getElementById("al-save").addEventListener("click", alSave);
document.getElementById("al-test").addEventListener("click", alTest);
setInterval(alPollBadge, 30000);
