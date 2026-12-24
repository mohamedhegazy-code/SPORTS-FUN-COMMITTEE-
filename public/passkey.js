"use strict";
// Face ID / fingerprint / Windows Hello sign-in for members (passkeys). The phone or computer keeps the private key
// and does the face / fingerprint check itself; the server only keeps a public key. See passkey.js on the server.
// Shares helpers (api, t, showMsg, escapeAttr, CURRENT_SESSION, SESSION_EXPIRY_HANDLED, updateUIForSession) with app.js.

const pkEl = (id) => document.getElementById(id);
const pkB64uToBuf = (s) => {
  const b = atob(String(s).replace(/-/g, "+").replace(/_/g, "/") + "===".slice((String(s).length + 3) % 4));
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out.buffer;
};
const pkBufToB64u = (buf) => {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const pkSupported = () => !!(window.PublicKeyCredential && navigator.credentials && navigator.credentials.create && navigator.credentials.get);
const pkIsMember = () => !!(CURRENT_SESSION && CURRENT_SESSION.type === "member");
let PK_LIST = null; // the member's passkeys, once loaded

function pkDeviceName() {
  const ua = navigator.userAgent || "";
  if (/iPhone/i.test(ua)) return t("pkDevIphone");
  if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) return t("pkDevIpad");
  if (/Android/i.test(ua)) return t("pkDevAndroid");
  if (/Macintosh|Mac OS X/i.test(ua)) return t("pkDevMac");
  if (/Windows/i.test(ua)) return t("pkDevWindows");
  return t("pkDevOther");
}
// Apps such as WhatsApp, Google, Instagram or Facebook open links in their own mini browser, which iPhone and Android do
// not allow to use Face ID / fingerprint passkeys. Those browsers fail at once with "NotAllowedError", which looks just like
// pressing Cancel, so tell the two apart: an instant refusal (or a known in-app browser) gets its own explanation.
function pkInAppBrowser() {
  const ua = navigator.userAgent || "";
  if (/FBAN|FBAV|Instagram|Snapchat|Twitter|GSA\/|GoogleApp|WhatsApp|MicroMessenger|Line\/|; wv\)/i.test(ua)) return true;
  return /iPhone|iPad|iPod/.test(ua) && /AppleWebKit/.test(ua) && !/Safari\//.test(ua);
}
function pkErrorText(e, startedAt) {
  if (e && e.name === "NotAllowedError" && ((startedAt && Date.now() - startedAt < 1500) || pkInAppBrowser())) return t("pkBlocked");
  if (e && (e.name === "NotAllowedError" || e.name === "AbortError")) return t("pkCancelled");
  if (e && e.name === "InvalidStateError") return t("pkAlready");
  if (e && e.name === "SecurityError") return t("pkUnsupported");
  return (e && e.message) || t("pkLoginFail");
}

// ------------------------------------------------------------------------------------------ sign in --
async function pkLogin() {
  const msg = pkEl("li-msg");
  let startedAt = 0;
  msg.classList.remove("show");
  try {
    const o = await api("/api/auth/passkey-options", { method: "POST", body: "{}" });
    const pub = o.publicKey;
    startedAt = Date.now();
    const cred = await navigator.credentials.get({
      publicKey: { challenge: pkB64uToBuf(pub.challenge), rpId: pub.rpId, userVerification: pub.userVerification, timeout: pub.timeout },
    });
    const r = cred.response;
    const result = await api("/api/auth/passkey-login", {
      method: "POST",
      body: JSON.stringify({
        challengeId: o.challengeId,
        credential: {
          id: cred.id,
          type: cred.type,
          response: {
            clientDataJSON: pkBufToB64u(r.clientDataJSON),
            authenticatorData: pkBufToB64u(r.authenticatorData),
            signature: pkBufToB64u(r.signature),
            userHandle: r.userHandle ? pkBufToB64u(r.userHandle) : null,
          },
        },
      }),
    });
    CURRENT_SESSION = { type: "member", member: result.member };
    SESSION_EXPIRY_HANDLED = false;
    pkEl("li-password").value = "";
    updateUIForSession();
  } catch (e) {
    showMsg(msg, pkErrorText(e, startedAt), false);
  }
}

// ------------------------------------------------------------------------------------- turn it on --
async function pkRegister(msgEl) {
  msgEl.classList.remove("show");
  let startedAt = 0;
  try {
    const o = await api("/api/me/passkeys/options", { method: "POST", body: "{}" });
    const pub = o.publicKey;
    startedAt = Date.now();
    const cred = await navigator.credentials.create({
      publicKey: {
        rp: pub.rp,
        user: { id: pkB64uToBuf(pub.user.id), name: pub.user.name, displayName: pub.user.displayName },
        challenge: pkB64uToBuf(pub.challenge),
        pubKeyCredParams: pub.pubKeyCredParams,
        excludeCredentials: (pub.excludeCredentials || []).map((c) => ({ type: c.type, id: pkB64uToBuf(c.id) })),
        authenticatorSelection: pub.authenticatorSelection,
        attestation: pub.attestation,
        timeout: pub.timeout,
      },
    });
    const r = cred.response;
    const result = await api("/api/me/passkeys", {
      method: "POST",
      body: JSON.stringify({
        challengeId: o.challengeId,
        name: pkDeviceName(),
        credential: {
          id: cred.id,
          type: cred.type,
          response: {
            clientDataJSON: pkBufToB64u(r.clientDataJSON),
            attestationObject: pkBufToB64u(r.attestationObject),
            transports: typeof r.getTransports === "function" ? r.getTransports() : [],
          },
        },
      }),
    });
    PK_LIST = result.passkeys;
    if (CURRENT_SESSION && CURRENT_SESSION.member) CURRENT_SESSION.member.hasPasskey = true;
    try { localStorage.setItem("pkOffered", "done"); } catch (e) { /* private mode */ }
    pkRenderCard();
    pkRenderOffer();
    showMsg(msgEl, t("pkAddedMsg"), true);
    return true;
  } catch (e) {
    showMsg(msgEl, pkErrorText(e, startedAt), false);
    return false;
  }
}

// ---------------------------------------------------------------------------------- the profile card --
function pkWhen(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString(currentLang === "ar" ? "ar-EG-u-nu-latn" : "en-GB", { day: "numeric", month: "short", year: "numeric" });
}
function pkRenderCard() {
  const card = pkEl("pk-card");
  if (!card) return;
  const show = pkIsMember() && pkSupported();
  card.classList.toggle("hidden", !show);
  if (!show) return;
  const list = pkEl("pk-list");
  if (!PK_LIST || !PK_LIST.length) {
    list.innerHTML = `<p class="pk-empty">${escapeAttr(t("pkNone"))}</p>`;
    return;
  }
  list.innerHTML = PK_LIST.map(
    (k) => `<div class="pk-item"><div><div class="pk-name">${escapeAttr(k.name)}</div>
      <div class="pk-sub">${escapeAttr(t("pkAddedOn"))} ${escapeAttr(pkWhen(k.createdAt))} · ${k.lastUsedAt ? escapeAttr(t("pkLastUsed")) + " " + escapeAttr(pkWhen(k.lastUsedAt)) : escapeAttr(t("pkNeverUsed"))}</div></div>
      <button type="button" class="danger small pk-remove" data-id="${escapeAttr(k.id)}">${escapeAttr(t("pkRemove"))}</button></div>`
  ).join("");
  list.querySelectorAll(".pk-remove").forEach((b) => b.addEventListener("click", () => pkRemove(b.dataset.id)));
}
async function pkLoadList() {
  if (!pkIsMember() || !pkSupported()) return;
  try {
    const r = await api("/api/me/passkeys");
    PK_LIST = r.passkeys;
    if (CURRENT_SESSION && CURRENT_SESSION.member) CURRENT_SESSION.member.hasPasskey = PK_LIST.length > 0;
  } catch (e) {
    PK_LIST = null;
  }
  pkRenderCard();
  pkRenderOffer();
}
async function pkRemove(id) {
  if (!confirm(t("pkRemoveConfirm"))) return;
  const msg = pkEl("pk-msg");
  try {
    const r = await api("/api/me/passkeys/" + encodeURIComponent(id), { method: "DELETE" });
    PK_LIST = r.passkeys;
    if (CURRENT_SESSION && CURRENT_SESSION.member) CURRENT_SESSION.member.hasPasskey = PK_LIST.length > 0;
    pkRenderCard();
    showMsg(msg, t("pkRemovedMsg"), true);
  } catch (e) {
    showMsg(msg, e.message, false);
  }
}

// ------------------------------------------------------------------------------------- the nudge --
// Once per device, to a signed-in member with no passkey. "Not now" keeps it quiet for 30 days.
function pkOfferWanted() {
  if (!pkIsMember() || !pkSupported() || PK_LIST === null || PK_LIST.length) return false;
  try {
    const v = localStorage.getItem("pkOffered");
    if (v === "done") return false;
    if (v && Number(v) > Date.now()) return false;
  } catch (e) { /* private mode: just show it */ }
  return true;
}
function pkRenderOffer() {
  const box = pkEl("pk-offer");
  if (box) box.classList.toggle("hidden", !pkOfferWanted());
}

// ------------------------------------------------------------------------------------------- hooks --
function pkOnSession() {
  const loginBtn = pkEl("li-passkey");
  if (loginBtn) loginBtn.classList.toggle("hidden", !(pkSupported() && !pkIsMember()));
  if (pkIsMember()) {
    if (PK_LIST === null) pkLoadList();
    else {
      pkRenderCard();
      pkRenderOffer();
    }
  } else {
    PK_LIST = null;
    pkRenderCard();
    pkRenderOffer();
  }
}
function pkRerender() {
  pkRenderCard();
}
pkEl("li-passkey").addEventListener("click", pkLogin);
pkEl("pk-add").addEventListener("click", () => pkRegister(pkEl("pk-msg")));
pkEl("pk-offer-yes").addEventListener("click", () => pkRegister(pkEl("pk-offer-msg")));
pkEl("pk-offer-no").addEventListener("click", () => {
  try { localStorage.setItem("pkOffered", String(Date.now() + 30 * 24 * 3600 * 1000)); } catch (e) { /* ignore */ }
  pkRenderOffer();
});
pkOnSession();
