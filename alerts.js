"use strict";
// Committee alerts by email and SMS. Pure helpers + the two "drivers" that actually deliver.
//
// Email: two ways, both configured only with Railway variables (nothing secret is ever stored in the database).
//   1) HTTPS email service (use this on Railway Free/Trial/Hobby, which block SMTP): MAIL_API_KEY, optional
//      MAIL_API_PROVIDER = brevo (default) | resend, and MAIL_FROM ("Name <address>" or just the address).
//   2) SMTP through nodemailer: SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS and MAIL_FROM (needs a Railway Pro plan).
//   When MAIL_API_KEY is set it wins, because it works everywhere.
// SMS:   the sending address is one function below (sendSms). Until the eZagel details are known it is "not
//        configured" and the Admin page says so; the rest of the feature is already complete.
// Test:  ALERT_MAIL_DRIVER=test / ALERT_SMS_DRIVER=test keep messages in memory instead of sending them, so the
//        automated tests can read what would have gone out.
const nodemailer = require("nodemailer");

const outbox = []; // test driver only
const MAX_OUTBOX = 400;

const EMAIL_RE = /^[^\s@<>"']{1,64}@[^\s@<>"']{1,190}\.[A-Za-z]{2,}$/;
const isEmail = (v) => typeof v === "string" && v.length <= 254 && EMAIL_RE.test(v.trim());
// SMS numbers: digits with optional leading +; 8-15 digits.
function cleanSmsNumber(v) {
  const s = String(v || "").replace(/[\s\-()]/g, "");
  return /^\+?\d{8,15}$/.test(s) ? s : "";
}
const maskEmail = (e) => {
  const [u, d] = String(e || "").split("@");
  return u ? u[0] + "***@" + (d || "") : "";
};
const maskPhone = (p) => {
  const s = String(p || "");
  return s.length > 4 ? s.slice(0, 3) + "***" + s.slice(-2) : "***";
};

function emailMode() {
  if (process.env.ALERT_MAIL_DRIVER === "test") return "test";
  if (process.env.MAIL_API_KEY) return "api";
  return process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS ? "smtp" : "none";
}
function smsMode() {
  if (process.env.ALERT_SMS_DRIVER === "test") return "test";
  return "none"; // the eZagel connection is added here once its details are known
}

let transport = null;
function getTransport() {
  if (transport) return transport;
  const port = Number(process.env.SMTP_PORT) || 465;
  transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 20000,
  });
  return transport;
}
// "Name <a@b.c>" or "a@b.c" -> { name, email }
function parseFrom(v) {
  const m = /^\s*(?:"?([^"<]*?)"?\s*)?<\s*([^<>\s]+@[^<>\s]+)\s*>\s*$/.exec(String(v || ""));
  if (m && isEmail(m[2])) return { name: (m[1] || "").trim() || "MyAhlawy", email: m[2].trim() };
  const bare = String(v || "").trim();
  return isEmail(bare) ? { name: "MyAhlawy", email: bare } : null;
}
const API_TIMEOUT_MS = 15000;
// Sends one message through an HTTPS email service. Port 443 only, so it works where SMTP is blocked.
async function sendViaApi({ to, subject, text, html }) {
  const provider = String(process.env.MAIL_API_PROVIDER || "brevo").toLowerCase();
  const from = parseFrom(process.env.MAIL_FROM || process.env.SMTP_USER);
  if (!from) return { ok: false, error: "MAIL_FROM must be an email address, e.g. MyAhlawy <name@gmail.com>" };
  let url, headers, body;
  if (provider === "brevo") {
    url = process.env.MAIL_API_URL || "https://api.brevo.com/v3/smtp/email";
    headers = { "api-key": process.env.MAIL_API_KEY, "content-type": "application/json", accept: "application/json" };
    body = { sender: { name: from.name, email: from.email }, to: [{ email: to }], subject, textContent: text, htmlContent: html || undefined };
  } else if (provider === "resend") {
    url = process.env.MAIL_API_URL || "https://api.resend.com/emails";
    headers = { authorization: "Bearer " + process.env.MAIL_API_KEY, "content-type": "application/json" };
    body = { from: `${from.name} <${from.email}>`, to: [to], subject, text, html: html || undefined };
  } else {
    return { ok: false, error: "Unknown MAIL_API_PROVIDER (use brevo or resend)" };
  }
  try {
    const r = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(API_TIMEOUT_MS) });
    if (r.ok) return { ok: true };
    let detail = "";
    try {
      const j = await r.json();
      detail = String(j.message || j.error || j.name || "").replace(/\s+/g, " ").slice(0, 100);
    } catch (_) {}
    return { ok: false, error: ("HTTP " + r.status + (detail ? ": " + detail : "")).replace(process.env.MAIL_API_KEY, "***") };
  } catch (e) {
    return { ok: false, error: String((e && (e.name === "TimeoutError" ? "ETIMEDOUT" : (e.cause && e.cause.code) || e.code)) || "send failed").slice(0, 80) };
  }
}
const fromAddress = () => process.env.MAIL_FROM || `MyAhlawy <${process.env.SMTP_USER || "no-reply@localhost"}>`;

// Resolves { ok:true } or { ok:false, error }. Never throws, never leaks credentials in the error text.
async function sendEmail({ to, subject, text, html }) {
  const mode = emailMode();
  if (mode === "none") return { ok: false, error: "Email is not set up on the server yet" };
  if (!isEmail(to)) return { ok: false, error: "Invalid email address" };
  if (mode === "test") {
    outbox.push({ channel: "email", to, subject, text, at: new Date().toISOString() });
    if (outbox.length > MAX_OUTBOX) outbox.shift();
    return { ok: true };
  }
  if (mode === "api") return sendViaApi({ to: to.trim(), subject, text, html });
  try {
    await getTransport().sendMail({ from: fromAddress(), to, subject, text, html });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String((e && e.code) || "send failed").slice(0, 80) };
  }
}
async function sendSms({ to, text }) {
  const mode = smsMode();
  if (mode === "none") return { ok: false, error: "SMS is not set up on the server yet" };
  if (!cleanSmsNumber(to)) return { ok: false, error: "Invalid mobile number" };
  if (mode === "test") {
    outbox.push({ channel: "sms", to, text, at: new Date().toISOString() });
    if (outbox.length > MAX_OUTBOX) outbox.shift();
    return { ok: true };
  }
  return { ok: false, error: "SMS driver missing" };
}

// ---- message texts. They never carry a password, a full name or a member's phone number. ----
function alertMessages({ count, siteUrl }) {
  const url = siteUrl ? String(siteUrl).replace(/\/+$/, "") : "";
  const plural = count === 1 ? "1 new password request" : `${count} new password requests`;
  const subject = `MyAhlawy: ${plural} from members`;
  const textLines = [
    `${plural} from members are waiting for the committee.`,
    "Open the platform > Admin > Alert from members to send each member a new temporary password.",
    url ? url : "",
    "",
    count === 1 ? "يوجد طلب جديد من أحد الأعضاء لكلمة مرور جديدة بانتظار اللجنة." : `يوجد ${count} طلبات جديدة من الأعضاء لكلمة مرور جديدة بانتظار اللجنة.`,
    "افتح المنصة ثم الإدارة ثم «تنبيهات من الأعضاء».",
    "",
    "This message contains no passwords or personal details.",
  ].filter((l, i, a) => !(l === "" && a[i - 1] === ""));
  const text = textLines.join("\n");
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const html =
    `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#222">` +
    `<p><b>${esc(plural)}</b> from members are waiting for the committee.</p>` +
    `<p>Open the platform &gt; Admin &gt; <b>Alert from members</b> to send each member a new temporary password.</p>` +
    (url ? `<p><a href="${esc(url)}">${esc(url)}</a></p>` : "") +
    `<p dir="rtl" style="text-align:right">${esc(count === 1 ? "يوجد طلب جديد من أحد الأعضاء لكلمة مرور جديدة بانتظار اللجنة." : `يوجد ${count} طلبات جديدة من الأعضاء لكلمة مرور جديدة بانتظار اللجنة.`)}<br>افتح المنصة ثم الإدارة ثم «تنبيهات من الأعضاء».</p>` +
    `<p style="color:#777;font-size:12px">This message contains no passwords or personal details.</p></div>`;
  const sms = `MyAhlawy: ${plural} from members. Open Admin > Alert from members.${url ? " " + url : ""}`;
  return { subject, text, html, sms };
}
function testMessages() {
  return {
    subject: "MyAhlawy: test alert",
    text: "This is a test alert from MyAhlawy. If you can read this, alerts reach you on this channel.\nهذه رسالة تجريبية من منصة أهلاوي.",
    html:
      `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#222">` +
      `<p>This is a test alert from MyAhlawy. If you can read this, alerts reach you on this channel.</p>` +
      `<p dir="rtl" style="text-align:right">هذه رسالة تجريبية من منصة أهلاوي. إذا وصلتك هذه الرسالة فإن التنبيهات تصلك عبر هذه القناة.</p></div>`,
    sms: "MyAhlawy: test alert. Alerts reach you on this number.",
  };
}

module.exports = { parseFrom, isEmail, cleanSmsNumber, maskEmail, maskPhone, emailMode, smsMode, sendEmail, sendSms, alertMessages, testMessages, outbox };
