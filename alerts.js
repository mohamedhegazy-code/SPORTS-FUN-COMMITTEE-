"use strict";
// Committee alerts by email and SMS. Pure helpers + the two "drivers" that actually deliver.
//
// Email: SMTP through nodemailer. Configure with Railway variables SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS and
//        MAIL_FROM (works with a Gmail "app password"). Nothing secret is ever stored in the database.
// SMS:   the sending address is one function below (sendSms). Until the eZagel details are known it is "not
//        configured" and the Admin page says so; the rest of the feature is already complete.
// Test:  ALERT_MAIL_DRIVER=test / ALERT_SMS_DRIVER=test keep messages in memory instead of sending them, so the
//        automated tests can read what would have gone out.
const nodemailer = require("nodemailer");

const outbox = []; // test driver only
const MAX_OUTBOX = 100;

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
    sms: "MyAhlawy: test alert. Alerts reach you on this number.",
  };
}

module.exports = { isEmail, cleanSmsNumber, maskEmail, maskPhone, emailMode, smsMode, sendEmail, sendSms, alertMessages, testMessages, outbox };
