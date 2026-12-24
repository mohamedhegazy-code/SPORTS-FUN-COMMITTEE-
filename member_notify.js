"use strict";
// Texts for member notifications (shown in the portal inbox AND sent by email) and for the password-reset email.
// Pure functions only: no database, no network. Every message is bilingual (Arabic MSA + English).
//
// Categories decide who may switch a message off:
//   "events"         registration, waiting list, reminders, event changes   - member can switch off the EMAIL
//   "announcements"  committee announcements                                - member can switch off the EMAIL
//   "security"       password / secret code / email / passkey changes       - always sent
// The portal inbox always shows everything; the switches only affect email.

const CATEGORY = {
  registration: "events",
  waitlisted: "events",
  promoted: "events",
  reminder: "events",
  event_changed: "events",
  event_cancelled: "events",
  announcement: "announcements",
  password_changed: "security",
  secret_code_changed: "security",
  passkey_added: "security",
  email_changed: "security",
  email_added: "security",
};
const categoryOf = (type) => CATEGORY[type] || "events";

const esc = (s) =>
  String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

function whenText(date, startTime) {
  const d = String(date || "").slice(0, 10);
  return [d, startTime || ""].filter(Boolean).join(" ");
}
// Days from today (UTC date strings) to the event, for the reminder wording.
function daysAway(date, today) {
  const a = Date.parse(String(date).slice(0, 10) + "T00:00:00Z");
  const b = Date.parse(String(today).slice(0, 10) + "T00:00:00Z");
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((a - b) / 86400000);
}
const whenWordEn = (n) => (n === 0 ? "today" : n === 1 ? "tomorrow" : `in ${n} days`);
const whenWordAr = (n) => (n === 0 ? "اليوم" : n === 1 ? "غدًا" : n === 2 ? "بعد غد" : `بعد ${n} أيام`);

// ctx: { eventNameEn, eventNameAr, date, startTime, locationEn, locationAr, attendee, days, changes, title/body for announcements }
function build(type, ctx = {}) {
  const evEn = ctx.eventNameEn || "the event";
  const evAr = ctx.eventNameAr || ctx.eventNameEn || "الفعالية";
  const when = whenText(ctx.date, ctx.startTime);
  const locEn = ctx.locationEn ? ` at ${ctx.locationEn}` : "";
  const locAr = ctx.locationAr || ctx.locationEn ? ` في ${ctx.locationAr || ctx.locationEn}` : "";
  const whoEn = ctx.attendee ? `${ctx.attendee} is` : "You are";
  const whoAr = ctx.attendee ? `تم تسجيل ${ctx.attendee}` : "تم تسجيلك";
  const detailEn = `${evEn}${when ? ` on ${when}` : ""}${locEn}`;
  const detailAr = `${evAr}${when ? ` بتاريخ ${when}` : ""}${locAr}`;
  switch (type) {
    case "registration":
      return {
        titleEn: `Registration confirmed: ${evEn}`,
        titleAr: `تأكيد التسجيل: ${evAr}`,
        bodyEn: `${whoEn} registered for ${detailEn}. Show your QR code at the gate (Member Profile > My registrations).`,
        bodyAr: `${whoAr} في ${detailAr}. أبرز رمز الاستجابة السريعة (QR) عند البوابة (الملف الشخصي ← تسجيلاتي).`,
        view: "mypoints",
      };
    case "waitlisted":
      return {
        titleEn: `You are on the waiting list: ${evEn}`,
        titleAr: `أنت على قائمة الانتظار: ${evAr}`,
        bodyEn: `${ctx.attendee ? ctx.attendee + " is" : "You are"} on the waiting list for ${detailEn}. We will tell you as soon as a place opens.`,
        bodyAr: `${ctx.attendee ? "تم وضع " + ctx.attendee : "تم وضعك"} على قائمة الانتظار في ${detailAr}. سنُبلغك فور توفر مكان.`,
        view: "mypoints",
      };
    case "promoted":
      return {
        titleEn: `A place opened up: ${evEn}`,
        titleAr: `توفر مكان لك: ${evAr}`,
        bodyEn: `Good news: ${ctx.attendee ? ctx.attendee + " is" : "you are"} now confirmed for ${detailEn}. Your QR code is in Member Profile > My registrations.`,
        bodyAr: `خبر سار: تم تأكيد ${ctx.attendee ? "تسجيل " + ctx.attendee : "تسجيلك"} في ${detailAr}. ستجد رمز الاستجابة السريعة في الملف الشخصي ← تسجيلاتي.`,
        view: "mypoints",
      };
    case "reminder": {
      const n = ctx.days == null ? 1 : ctx.days;
      return {
        titleEn: `Reminder: ${evEn} is ${whenWordEn(n)}`,
        titleAr: `تذكير: ${evAr} ${whenWordAr(n)}`,
        bodyEn: `${evEn}${when ? ` is on ${when}` : ""}${locEn}. Please bring your QR code${ctx.attendee ? ` (registered: ${ctx.attendee})` : ""}. If you can no longer come, cancel your registration so someone on the waiting list can take your place.`,
        bodyAr: `${evAr}${when ? ` بتاريخ ${when}` : ""}${locAr}. يرجى إحضار رمز الاستجابة السريعة${ctx.attendee ? ` (المسجَّل: ${ctx.attendee})` : ""}. وإذا تعذر حضورك فنرجو إلغاء التسجيل ليتمكن أحد المنتظرين من الحصول على مكانك.`,
        view: "mypoints",
      };
    }
    case "event_changed":
      return {
        titleEn: `Event updated: ${evEn}`,
        titleAr: `تحديث على الفعالية: ${evAr}`,
        bodyEn: `The details of ${evEn} have changed${ctx.changes ? ` (${ctx.changes.en})` : ""}. It is now ${detailEn}.`,
        bodyAr: `تم تعديل بيانات ${evAr}${ctx.changes ? ` (${ctx.changes.ar})` : ""}. الموعد الحالي: ${detailAr}.`,
        view: "mypoints",
      };
    case "event_cancelled":
      return {
        titleEn: `Event cancelled: ${evEn}`,
        titleAr: `إلغاء الفعالية: ${evAr}`,
        bodyEn: `${evEn}${when ? ` (${when})` : ""} has been cancelled and your registration was removed. We are sorry for the inconvenience.`,
        bodyAr: `تم إلغاء ${evAr}${when ? ` (${when})` : ""} وإزالة تسجيلك. نعتذر عن أي إزعاج.`,
        view: "events",
      };
    case "password_changed":
      return {
        titleEn: "Your password was changed",
        titleAr: "تم تغيير كلمة المرور",
        bodyEn: "The password of your MyAhlawy account was just changed. If this was not you, contact the committee at once.",
        bodyAr: "تم تغيير كلمة مرور حسابك في منصة أهلاوي. إذا لم تكن أنت من قام بذلك فتواصل مع اللجنة فورًا.",
        view: "mypoints",
      };
    case "secret_code_changed":
      return {
        titleEn: "Your secret code was changed",
        titleAr: "تم تغيير الرمز السري",
        bodyEn: "The secret code of your MyAhlawy account was just changed. If this was not you, contact the committee at once.",
        bodyAr: "تم تغيير الرمز السري لحسابك في منصة أهلاوي. إذا لم تكن أنت من قام بذلك فتواصل مع اللجنة فورًا.",
        view: "mypoints",
      };
    case "passkey_added":
      return {
        titleEn: "Face ID / passkey added",
        titleAr: "تمت إضافة بصمة الوجه / مفتاح المرور",
        bodyEn: "A passkey (Face ID or fingerprint) was just added to your MyAhlawy account. If this was not you, contact the committee at once.",
        bodyAr: "تمت إضافة مفتاح مرور (بصمة الوجه أو الإصبع) إلى حسابك في منصة أهلاوي. إذا لم تكن أنت من قام بذلك فتواصل مع اللجنة فورًا.",
        view: "mypoints",
      };
    case "email_added":
      return {
        titleEn: "Email address added",
        titleAr: "تمت إضافة البريد الإلكتروني",
        bodyEn: "This email address was added to your MyAhlawy account. You will now receive reminders and can reset your password by email.",
        bodyAr: "تمت إضافة هذا البريد الإلكتروني إلى حسابك في منصة أهلاوي. ستصلك التذكيرات ويمكنك استعادة كلمة المرور عبره.",
        view: "mypoints",
      };
    case "email_changed":
      return {
        titleEn: "Your email address was changed",
        titleAr: "تم تغيير البريد الإلكتروني",
        bodyEn: `The email address of your MyAhlawy account was changed${ctx.newMasked ? ` to ${ctx.newMasked}` : ""}. If this was not you, contact the committee at once.`,
        bodyAr: `تم تغيير البريد الإلكتروني لحسابك في منصة أهلاوي${ctx.newMasked ? ` إلى ${ctx.newMasked}` : ""}. إذا لم تكن أنت من قام بذلك فتواصل مع اللجنة فورًا.`,
        view: "mypoints",
      };
    case "announcement":
      return {
        titleEn: ctx.titleEn || ctx.titleAr || "",
        titleAr: ctx.titleAr || ctx.titleEn || "",
        bodyEn: ctx.bodyEn || ctx.bodyAr || "",
        bodyAr: ctx.bodyAr || ctx.bodyEn || "",
        view: "events",
      };
    default:
      return { titleEn: "", titleAr: "", bodyEn: "", bodyAr: "", view: "events" };
  }
}

const para = (s, extra = "") => `<p style="margin:0 0 12px;${extra}">${esc(s).replace(/\n/g, "<br>")}</p>`;

function shell(innerHtml, footerEn, footerAr, url) {
  return (
    `<div style="background:#f4f1f1;padding:18px 0;font-family:Arial,Tahoma,sans-serif">` +
    `<div style="max-width:560px;margin:0 auto;background:#fff;border-radius:10px;overflow:hidden;border:1px solid #e6dcdc">` +
    `<div style="background:#a30010;color:#fff;padding:14px 20px;font-size:18px;font-weight:bold">MyAhlawy &nbsp;·&nbsp; أهلاوي</div>` +
    `<div style="padding:20px;font-size:15px;line-height:1.6;color:#222">${innerHtml}</div>` +
    `<div style="padding:12px 20px;background:#faf7f7;color:#777;font-size:12px;line-height:1.5;border-top:1px solid #eee">` +
    (footerAr ? `<div dir="rtl" style="text-align:right">${esc(footerAr)}</div>` : "") +
    (footerEn ? `<div>${esc(footerEn)}</div>` : "") +
    (url ? `<div style="margin-top:6px"><a href="${esc(url)}" style="color:#a30010">${esc(url)}</a></div>` : "") +
    `</div></div></div>`
  );
}

// A notification as an email. Returns { subject, text, html }.
function emailFor(note, siteUrl) {
  const url = siteUrl ? String(siteUrl).replace(/\/+$/, "") : "";
  const cat = categoryOf(note.type);
  const footerEn = cat === "security" ? "This is a security message from your account." : "You can switch these emails off in Member Profile > Notification settings.";
  const footerAr = cat === "security" ? "هذه رسالة أمان تخص حسابك." : "يمكنك إيقاف هذه الرسائل من الملف الشخصي ← إعدادات الإشعارات.";
  const subject = `MyAhlawy: ${note.titleEn}${note.titleAr && note.titleAr !== note.titleEn ? " | " + note.titleAr : ""}`.slice(0, 200);
  const text = [note.titleAr, note.bodyAr, "", note.titleEn, note.bodyEn, "", url, "", footerAr, footerEn].filter((l, i, a) => l !== undefined && !(l === "" && a[i - 1] === "")).join("\n");
  const html = shell(
    `<div dir="rtl" style="text-align:right"><h2 style="margin:0 0 8px;font-size:17px">${esc(note.titleAr)}</h2>${para(note.bodyAr)}</div>` +
      `<hr style="border:0;border-top:1px solid #eee;margin:14px 0">` +
      `<div><h2 style="margin:0 0 8px;font-size:17px">${esc(note.titleEn)}</h2>${para(note.bodyEn)}</div>`,
    footerEn,
    footerAr,
    url
  );
  return { subject, text, html };
}

// Password-reset email. link = full URL with the one-time token.
function resetEmail({ link, minutes }) {
  const subject = "MyAhlawy: reset your password | إعادة تعيين كلمة المرور";
  const button = (label) =>
    `<p style="margin:16px 0"><a href="${esc(link)}" style="background:#a30010;color:#fff;text-decoration:none;padding:11px 22px;border-radius:7px;font-weight:bold;display:inline-block">${esc(label)}</a></p>`;
  const html = shell(
    `<div dir="rtl" style="text-align:right"><h2 style="margin:0 0 8px;font-size:17px">إعادة تعيين كلمة المرور</h2>` +
      para(`طلب أحدهم إعادة تعيين كلمة مرور حسابك. اضغط على الزر لاختيار كلمة مرور جديدة. الرابط صالح لمدة ${minutes} دقيقة ويُستخدم مرة واحدة فقط.`) +
      button("اختيار كلمة مرور جديدة") +
      para("إذا لم تطلب ذلك فتجاهل هذه الرسالة، وستبقى كلمة مرورك كما هي.") +
      `</div><hr style="border:0;border-top:1px solid #eee;margin:14px 0"><div><h2 style="margin:0 0 8px;font-size:17px">Reset your password</h2>` +
      para(`Someone asked to reset the password of your account. Press the button to choose a new one. The link works for ${minutes} minutes and only once.`) +
      button("Choose a new password") +
      para("If you did not ask for this, ignore this email. Your password stays the same.") +
      `</div>`,
    "Never share this link with anyone, including the committee.",
    "لا تشارك هذا الرابط مع أي شخص، بما في ذلك اللجنة.",
    ""
  );
  const text = [
    "إعادة تعيين كلمة المرور",
    `اضغط على الرابط لاختيار كلمة مرور جديدة (صالح ${minutes} دقيقة، لمرة واحدة):`,
    link,
    "إذا لم تطلب ذلك فتجاهل هذه الرسالة.",
    "",
    "Reset your password",
    `Open this link to choose a new password (valid ${minutes} minutes, one use):`,
    link,
    "If you did not ask for this, ignore this email.",
  ].join("\n");
  return { subject, text, html };
}

module.exports = { build, emailFor, resetEmail, categoryOf, daysAway, whenText, CATEGORY };
