"use strict";
// Member notifications (portal inbox + email), password reset by email link, announcements, committee reminders.
// Needs a server started with ALERT_MAIL_DRIVER=test REMINDER_MIN_AGE_MS=0 (rs.sh / run_all.sh do).
// Usage: BASE_URL=http://localhost:3951 node loadtest/member_notify_e2e.js
const BASE = process.env.BASE_URL || "http://localhost:3951";
const ADMIN_USER = process.env.ADMIN_USER || "e2eadmin";
const ADMIN_PASS = process.env.ADMIN_PASS || "E2ETest!2026xyz";
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) pass++; else { fail++; console.log("FAIL:", l, x === undefined ? "" : JSON.stringify(x).slice(0, 500)); } };
const section = (s) => console.log("\n=== " + s + " ===");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const serverErrors = [];
const applySetCookies = (jar, res) => { const sc = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : []; for (const raw of sc) { const [pair] = raw.split(";"); const i = pair.indexOf("="); if (i > 0) jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim(); } };
async function api(path, { method = "GET", body, jar = {}, form } = {}) {
  const headers = {};
  const ck = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
  if (ck) headers.Cookie = ck;
  if (method !== "GET" && jar.csrfToken) headers["X-CSRF-Token"] = jar.csrfToken;
  let b;
  if (form) b = form; else if (body !== undefined) { headers["Content-Type"] = "application/json"; b = JSON.stringify(body); }
  const res = await fetch(BASE + path, { method, headers, body: b, redirect: "manual" });
  applySetCookies(jar, res);
  if (res.status >= 500) serverErrors.push(`${method} ${path} -> ${res.status}`);
  let json = null; try { json = await res.json(); } catch (e) { /* none */ }
  return { status: res.status, json };
}
const prime = async (jar) => { await api("/", { jar }); return jar; };
const ymd = (d) => d.toISOString().slice(0, 10);
const cairoDay = (plus) => { const d = new Date(new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" }) + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + plus); return ymd(d); };

(async () => {
  const stamp = Date.now().toString(36).toUpperCase();
  const tail = String(Date.now()).slice(-6);
  const A = await prime({});
  ok((await api("/api/auth/staff-login", { method: "POST", jar: A, body: { username: ADMIN_USER, password: ADMIN_PASS } })).status === 200, "admin login");
  const outbox = async () => (await api("/api/admin/alerts/test-outbox", { jar: A })).json.outbox;
  const mailTo = async (addr) => (await outbox()).filter((m) => m.to === addr);
  let seq = 0;
  const newMember = async (label, email) => {
    const n = ++seq;
    const club = `NTF${stamp}${n}`, phone = `0109${String(n).padStart(2, "0")}${tail}`.slice(0, 11);
    const jar = await prime({});
    const su = await api("/api/auth/signup", { method: "POST", jar, body: { membershipNumber: club, name: `Notify ${label} Member${n}`, password: "abc12345", phone, email: email || undefined, agreeTerms: true, recoveryPin: "Secret#1x", memberType: "main", birthDate: "1990-01-01" } });
    ok(su.status === 201, `signup ${label}`, su.json);
    return { jar, club, phone, email };
  };
  const mkEvent = async (name, extra = {}) => {
    const form = new FormData();
    form.set("nameEn", name + " " + stamp); form.set("nameAr", "فعالية " + name + " " + stamp); form.set("sport", "Padel"); form.set("date", cairoDay(5)); form.set("startTime", "18:00");
    form.set("locationEn", "Court 1"); form.set("locationAr", "ملعب ١");
    for (const [k, v] of Object.entries(extra)) form.set(k, v);
    return api("/api/events", { method: "POST", jar: A, form });
  };
  const editEvent = async (id, name, extra = {}) => {
    const form = new FormData();
    form.set("nameEn", name + " " + stamp); form.set("nameAr", "فعالية " + name + " " + stamp); form.set("sport", "Padel"); form.set("date", cairoDay(5)); form.set("startTime", "18:00");
    form.set("locationEn", "Court 1"); form.set("locationAr", "ملعب ١");
    for (const [k, v] of Object.entries(extra)) form.set(k, v);
    return api(`/api/events/${id}`, { method: "PUT", jar: A, form });
  };
  const register = async (p, eventId) => {
    let r = await api("/api/register", { method: "POST", jar: p.jar, body: { eventId } });
    if (r.status === 200 && r.json.needsWaitlistConfirmation) r = await api("/api/register", { method: "POST", jar: p.jar, body: { eventId, joinWaitlist: true } });
    return r;
  };
  const inbox = async (p) => (await api("/api/me/notifications", { jar: p.jar })).json;

  section("Access");
  ok((await api("/api/me/notifications", { jar: await prime({}) })).status === 401, "inbox needs a member session");
  ok((await api("/api/admin/announcements", { jar: await prime({}) })).status === 401, "announcements need staff");
  ok((await api("/api/auth/forgot-email", { method: "POST", jar: await prime({}), body: { phone: "010", membershipNumber: "x", memberType: "main" } })).status === 404, "forgot-email with junk is refused");

  section("Member with email: registration, waiting list, promotion");
  const withMail = `ntf.a.${stamp.toLowerCase()}@example.com`;
  const P1 = await newMember("A", withMail);
  const P2 = await newMember("B", `ntf.b.${stamp.toLowerCase()}@example.com`);
  const P3 = await newMember("NoMail", "");
  const ev = await mkEvent("NTF Cap", { maxCapacity: "1" });
  ok(ev.status === 201, "event created", ev.json);
  const evId = ev.json.id;
  ok((await register(P1, evId)).status === 201, "P1 registers");
  let box = await inbox(P1);
  ok(box.unread >= 1 && box.items.some((n) => n.type === "registration" && n.titleEn.includes("NTF Cap") && n.bodyAr.includes("فعالية")), "P1 inbox has the confirmation (EN + AR)", box.items.map((n) => n.type));
  ok((await register(P2, evId)).status === 201, "P2 registers (waiting list)");
  ok((await inbox(P2)).items.some((n) => n.type === "waitlisted"), "P2 told: waiting list");
  ok((await register(P3, evId)).status === 201, "P3 (no email) registers (waiting list)");
  ok((await inbox(P3)).items.some((n) => n.type === "waitlisted"), "P3 inbox works without email");
  await sleep(2600);
  let m1 = await mailTo(withMail);
  ok(m1.length === 1 && /Registration confirmed/.test(m1[0].subject) && /تأكيد التسجيل/.test(m1[0].subject), "P1 got ONE confirmation email, bilingual subject", m1.map((m) => m.subject));
  ok(/<html|<div/.test(m1[0].html || "") || /QR/.test(m1[0].text), "email carries text");
  ok((await mailTo(P2.email)).some((m) => /waiting list/.test(m.subject)), "P2 got the waiting-list email");
  ok(!(await outbox()).some((m) => /NTF Cap/.test(m.subject) && !m.to.endsWith("@example.com")), "nothing sent to anyone without an address");
  // capacity raised -> P2 then P3 promoted
  const ed = await editEvent(evId, "NTF Cap", { maxCapacity: "2" });
  ok(ed.status === 200 && ed.json.promotedFromWaitlist.people === 1, "capacity raised, one person promoted", ed.json.promotedFromWaitlist);
  ok((await inbox(P2)).items.some((n) => n.type === "promoted"), "P2 told: a place opened");
  ok(!(await inbox(P3)).items.some((n) => n.type === "promoted"), "P3 still waiting");
  await sleep(2600);
  ok((await mailTo(P2.email)).some((m) => /place opened/.test(m.subject)), "P2 got the promotion email");

  section("Event changed / cancelled");
  const ed2 = await editEvent(evId, "NTF Cap", { maxCapacity: "2", startTime: "20:30", locationEn: "Court 9", locationAr: "ملعب ٩" });
  ok(ed2.status === 200, "event time+place edited", ed2.json);
  ok((await inbox(P1)).items.some((n) => n.type === "event_changed" && /time/.test(n.bodyEn) && /20:30/.test(n.bodyEn) && /Court 9/.test(n.bodyEn)), "P1 told about the new time and place");
  ok((await inbox(P3)).items.filter((n) => n.type === "event_changed").length === 1, "even a waiting-list member is told (once)");
  const ed3 = await editEvent(evId, "NTF Cap", { maxCapacity: "2", startTime: "20:30", locationEn: "Court 9", locationAr: "ملعب ٩" });
  ok(ed3.status === 200 && (await inbox(P1)).items.filter((n) => n.type === "event_changed").length === 1, "saving with no change sends nothing new");
  const evDel = await mkEvent("NTF Gone", {});
  await register(P1, evDel.json.id);
  ok((await api(`/api/events/${evDel.json.id}`, { method: "DELETE", jar: A })).status === 200, "event deleted");
  ok((await inbox(P1)).items.some((n) => n.type === "event_cancelled" && /NTF Gone/.test(n.titleEn)), "P1 told the event was cancelled");

  section("Inbox: read / unread");
  box = await inbox(P1);
  const unread0 = box.unread;
  ok(unread0 >= 3, "several unread", unread0);
  ok((await api("/api/me/notifications?count=1", { jar: P1.jar })).json.unread === unread0, "cheap unread count matches");
  let r = await api("/api/me/notifications/read", { method: "POST", jar: P1.jar, body: { ids: [box.items[0].id] } });
  ok(r.status === 200 && r.json.marked === 1 && r.json.unread === unread0 - 1, "mark one read", r.json);
  r = await api("/api/me/notifications/read", { method: "POST", jar: P1.jar, body: { all: true } });
  ok(r.status === 200 && r.json.unread === 0, "mark all read", r.json);
  ok((await api("/api/me/notifications/read", { method: "POST", jar: P1.jar, body: {} })).status === 400, "empty mark refused");
  ok((await api("/api/me/notifications/read", { method: "POST", jar: P2.jar, body: { ids: box.items.map((n) => n.id) } })).json.marked === 0, "cannot mark someone else's notifications");
  ok(!JSON.stringify((await inbox(P2)).items).includes(P1.club), "P2 never sees P1's items");

  section("Switches: events / announcements");
  let ms = (await api("/api/me/mail-settings", { jar: P1.jar })).json;
  ok(ms.hasEmail && ms.events && ms.announcements && /\*\*\*@example\.com$/.test(ms.emailMasked), "settings default: all on, address masked", ms);
  ok((await api("/api/me/mail-settings", { method: "PUT", jar: P1.jar, body: { events: false, announcements: true } })).status === 200, "P1 switches event emails off");
  const evB = await mkEvent("NTF Quiet", {});
  await register(P1, evB.json.id);
  await sleep(2600);
  ok((await inbox(P1)).items.some((n) => /NTF Quiet/.test(n.titleEn)), "still in the portal inbox");
  ok(!(await mailTo(withMail)).some((m) => /NTF Quiet/.test(m.subject)), "but no email while event emails are off");
  await api("/api/me/mail-settings", { method: "PUT", jar: P1.jar, body: { events: true, announcements: true } });

  section("Security notices (always emailed)");
  await api("/api/me/mail-settings", { method: "PUT", jar: P1.jar, body: { events: false, announcements: false } });
  r = await api("/api/auth/change-password", { method: "POST", jar: P1.jar, body: { oldPassword: "abc12345", newPassword: "newpass123" } });
  ok(r.status === 200, "P1 changes password", r.json);
  await sleep(2600);
  ok((await inbox(P1)).items.some((n) => n.type === "password_changed"), "inbox shows the password change");
  ok((await mailTo(withMail)).some((m) => /password was changed/.test(m.subject)), "security email sent even with all switches off");
  r = await api("/api/me/recovery-pin", { method: "POST", jar: P1.jar, body: { password: "newpass123", pin: "Other#Code9" } });
  ok(r.status === 200 && (await inbox(P1)).items.some((n) => n.type === "secret_code_changed"), "secret code change noted");

  section("Adding / changing the email address");
  ok((await api("/api/me/email", { method: "PUT", jar: P3.jar, body: { email: "nope", password: "abc12345" } })).status === 400, "bad address refused");
  ok((await api("/api/me/email", { method: "PUT", jar: P3.jar, body: { email: `late.${stamp.toLowerCase()}@example.com`, password: "wrong" } })).status === 401, "wrong password refused");
  ok((await api("/api/me/email", { method: "PUT", jar: await prime({}), body: { email: "a@b.co", password: "x" } })).status === 401, "needs a session");
  r = await api("/api/me/email", { method: "PUT", jar: P3.jar, body: { email: `late.${stamp.toLowerCase()}@example.com`, password: "abc12345" } });
  ok(r.status === 200 && r.json.hasEmail, "P3 adds an email", r.json);
  await sleep(2600);
  ok((await mailTo(`late.${stamp.toLowerCase()}@example.com`)).some((m) => /Email address added/.test(m.subject)), "welcome email to the new address");
  const newAddr = `moved.${stamp.toLowerCase()}@example.com`;
  r = await api("/api/me/email", { method: "PUT", jar: P3.jar, body: { email: newAddr, password: "abc12345" } });
  ok(r.status === 200, "P3 changes the email", r.json);
  await sleep(2600);
  ok((await mailTo(`late.${stamp.toLowerCase()}@example.com`)).some((m) => /email address was changed/.test(m.subject)), "the OLD address is warned about the change");
  ok(!JSON.stringify((await mailTo(`late.${stamp.toLowerCase()}@example.com`)).find((m) => /changed/.test(m.subject)) || {}).includes(newAddr), "the warning does not reveal the full new address");

  section("Password reset by emailed link");
  const R = await newMember("Reset", `reset.${stamp.toLowerCase()}@example.com`);
  const Rno = await newMember("ResetNoMail", "");
  const find = await api("/api/auth/forgot-find", { method: "POST", jar: await prime({}), body: { phone: R.phone, memberType: "main" } });
  ok(find.status === 200 && find.json.accounts.length === 1 && /\*\*\*@example\.com$/.test(find.json.accounts[0].emailHint), "forgot-find shows a masked email hint", find.json);
  const find2 = await api("/api/auth/forgot-find", { method: "POST", jar: await prime({}), body: { phone: Rno.phone, memberType: "main" } });
  ok(find2.json.accounts[0].emailHint === "", "no hint when no email on file");
  let fe = await api("/api/auth/forgot-email", { method: "POST", jar: await prime({}), body: { phone: Rno.phone, membershipNumber: Rno.club, memberType: "main" } });
  ok(fe.status === 400 && fe.json.code === "no_email", "no email -> told to ask the committee", fe.json);
  fe = await api("/api/auth/forgot-email", { method: "POST", jar: await prime({}), body: { phone: "01000000000", membershipNumber: R.club, memberType: "main" } });
  ok(fe.status === 404, "wrong phone refused");
  fe = await api("/api/auth/forgot-email", { method: "POST", jar: await prime({}), body: { phone: R.phone, membershipNumber: R.club, memberType: "main" } });
  ok(fe.status === 200 && fe.json.ok && /\*\*\*@example\.com$/.test(fe.json.sentTo) && fe.json.minutes === 30, "link requested", fe.json);
  let mails = await mailTo(R.email);
  const resetMail = mails.find((m) => /reset your password/.test(m.subject));
  ok(!!resetMail, "reset email arrived");
  const link = (resetMail && /https?:\/\/[^\s"<]+\?reset=[A-Za-z0-9_-]+/.exec(resetMail.text)) || [""];
  const token = link[0].split("reset=")[1];
  ok(token && token.length >= 40, "link carries a long random token");
  const chk = await api("/api/auth/reset-check", { method: "POST", jar: await prime({}), body: { token } });
  ok(chk.status === 200 && chk.json.loginId === R.club && /\*\*\*/.test(chk.json.name), "link checks out, shows masked name", chk.json);
  ok((await api("/api/auth/reset-check", { method: "POST", jar: await prime({}), body: { token: "x".repeat(43) } })).status === 400, "random token refused");
  ok((await api("/api/auth/reset-with-token", { method: "POST", jar: await prime({}), body: { token, newPassword: "123" } })).status === 400, "short password refused (link still valid)");
  // second request supersedes the first
  await sleep(300);
  fe = await api("/api/auth/forgot-email", { method: "POST", jar: await prime({}), body: { phone: R.phone, membershipNumber: R.club, memberType: "main" } });
  ok(fe.status === 200, "second request ok");
  ok((await api("/api/auth/reset-check", { method: "POST", jar: await prime({}), body: { token } })).status === 400, "the OLD link stopped working");
  const resetMail2 = (await mailTo(R.email)).filter((m) => /reset your password/.test(m.subject)).pop();
  const token2 = /reset=([A-Za-z0-9_-]+)/.exec(resetMail2.text)[1];
  const RJ = await prime({});
  await api("/api/auth/login", { method: "POST", jar: RJ, body: { membershipNumber: R.club, password: "abc12345" } });
  const sessionBefore = await api("/api/me/notifications", { jar: RJ });
  ok(sessionBefore.status === 200, "member was signed in somewhere");
  const done = await api("/api/auth/reset-with-token", { method: "POST", jar: await prime({}), body: { token: token2, newPassword: "BrandNew#77" } });
  ok(done.status === 200 && done.json.loginId === R.club, "password reset with the new link", done.json);
  ok((await api("/api/auth/reset-with-token", { method: "POST", jar: await prime({}), body: { token: token2, newPassword: "Again#12345" } })).status === 400, "a link works only once");
  ok((await api("/api/me/notifications", { jar: RJ })).status === 401, "old sessions were signed out");
  const lg = await api("/api/auth/login", { method: "POST", jar: await prime({}), body: { membershipNumber: R.club, password: "BrandNew#77" } });
  ok(lg.status === 200, "signs in with the new password", lg.json);
  ok((await api("/api/auth/login", { method: "POST", jar: await prime({}), body: { membershipNumber: R.club, password: "abc12345" } })).status === 401, "old password no longer works");
  await sleep(2600);
  ok((await mailTo(R.email)).some((m) => /password was changed/.test(m.subject)), "and a 'password changed' notice was emailed");
  // per-member throttle: 3 links an hour (2 used)
  fe = await api("/api/auth/forgot-email", { method: "POST", jar: await prime({}), body: { phone: R.phone, membershipNumber: R.club, memberType: "main" } });
  ok(fe.status === 200, "third link ok");
  fe = await api("/api/auth/forgot-email", { method: "POST", jar: await prime({}), body: { phone: R.phone, membershipNumber: R.club, memberType: "main" } });
  ok(fe.status === 429 && fe.json.code === "too_many", "fourth link in an hour is refused", fe.json);

  section("Committee announcements");
  const Q = await newMember("Ann1", `ann1.${stamp.toLowerCase()}@example.com`);
  const Q2 = await newMember("Ann2", `ann2.${stamp.toLowerCase()}@example.com`);
  await api("/api/me/mail-settings", { method: "PUT", jar: Q2.jar, body: { events: true, announcements: false } });
  const annBody = { titleEn: "Ramadan hours", titleAr: "مواعيد رمضان", bodyEn: "The courts open at 9 pm.", bodyAr: "تفتح الملاعب الساعة التاسعة مساءً.", audience: "all" };
  ok((await api("/api/admin/announcements", { method: "POST", jar: Q.jar, body: { ...annBody, dryRun: true } })).status === 403 || (await api("/api/admin/announcements", { method: "POST", jar: Q.jar, body: { ...annBody, dryRun: true } })).status === 401, "a member cannot send announcements");
  ok((await api("/api/admin/announcements", { method: "POST", jar: A, body: { titleEn: "", bodyEn: "x", audience: "all" } })).status === 400, "title required");
  const prev = await api("/api/admin/announcements", { method: "POST", jar: A, body: { ...annBody, dryRun: true } });
  ok(prev.status === 200 && prev.json.preview.members >= 5 && prev.json.preview.emails >= 3 && prev.json.preview.dailyLimit === 250, "preview counts", prev.json);
  ok((await api("/api/admin/announcements", { method: "POST", jar: A, body: annBody })).status === 400, "must be confirmed");
  const previewEvent = await api("/api/admin/announcements", { method: "POST", jar: A, body: { ...annBody, audience: "event", eventId: evId, dryRun: true } });
  ok(previewEvent.status === 200 && previewEvent.json.preview.members === 3, "event audience = the 3 people registered", previewEvent.json);
  ok((await api("/api/admin/announcements", { method: "POST", jar: A, body: { ...annBody, audience: "event", eventId: 999999, dryRun: true } })).status === 400, "unknown event refused");
  const sendA = await api("/api/admin/announcements", { method: "POST", jar: A, body: { ...annBody, audience: "event", eventId: evId, confirm: true } });
  ok(sendA.status === 201 && sendA.json.announcement.recipients === 3, "sent to the event's people", sendA.json);
  ok((await api("/api/admin/announcements", { method: "POST", jar: A, body: { ...annBody, audience: "event", eventId: evId, confirm: true } })).status === 429, "double-click protection");
  await sleep(2600);
  ok((await inbox(P2)).items.some((n) => n.type === "announcement" && n.titleAr === "مواعيد رمضان"), "P2 sees it in the inbox, text resolved");
  ok((await mailTo(P2.email)).some((m) => /Ramadan hours/.test(m.subject)), "P2 emailed");
  ok(!(await mailTo(withMail)).some((m) => /Ramadan hours/.test(m.subject)), "P1 switched announcement emails off: not emailed");
  ok((await inbox(P1)).items.some((n) => n.type === "announcement"), "...but still sees it in the inbox");
  ok((await inbox(Q)).items.every((n) => n.type !== "announcement"), "people outside the audience get nothing");
  const lst = await api("/api/admin/announcements", { jar: A });
  const mine = lst.json.list.find((a) => a.titleEn === "Ramadan hours");
  ok(lst.status === 200 && mine && mine.recipients === 3 && mine.sent >= 1 && lst.json.sentToday >= 1 && lst.json.dailyLimit === 250, "history shows delivery counts", mine);
  await sleep(21000);
  const sendAll = await api("/api/admin/announcements", { method: "POST", jar: A, body: { ...annBody, titleEn: "Hello everyone", confirm: true } });
  ok(sendAll.status === 201 && sendAll.json.announcement.recipients >= 6, "announcement to everyone", sendAll.json);
  ok((await inbox(Q2)).items.some((n) => n.titleEn === "Hello everyone"), "Q2 sees it in the portal");

  section("Daily email limit");
  ok((await api("/api/admin/notify-test/set-sent", { method: "POST", jar: A, body: { sent: 250 } })).status === 200, "pretend today's quota is used up");
  const before = (await outbox()).length;
  const Z = await newMember("Quota", `quota.${stamp.toLowerCase()}@example.com`);
  const evZ = await mkEvent("NTF Quota", {});
  await register(Z, evZ.json.id);
  await sleep(2600);
  ok((await outbox()).length === before, "nothing is sent once the daily limit is reached");
  ok((await inbox(Z)).items.some((n) => /NTF Quota/.test(n.titleEn)), "the portal inbox is unaffected");
  const rem = await api("/api/admin/reminders", { jar: A });
  ok(rem.json.mailQueued >= 1, "admin sees the queue waiting", rem.json);
  await api("/api/admin/notify-test/set-sent", { method: "POST", jar: A, body: { sent: 0 } });
  await sleep(2600);
  ok((await mailTo(Z.email)).some((m) => /NTF Quota/.test(m.subject)), "queued mail goes out once there is room again");
  await api("/api/admin/notify-test/age-notifications", { method: "POST", jar: A, body: { ms: 0 } });

  section("Reminders");
  const evR = await mkEvent("NTF Remind", {});
  await editEvent(evR.json.id, "NTF Remind", { date: cairoDay(1) }); // tomorrow
  const evFar = await mkEvent("NTF Far", {}); // 5 days away: no reminder
  const RR = await newMember("Rem", `rem.${stamp.toLowerCase()}@example.com`);
  await register(RR, evR.json.id);
  await register(RR, evFar.json.id);
  let run = await api("/api/admin/notify-test/run-reminders", { method: "POST", jar: A });
  ok(run.status === 200 && run.json.reminded >= 1, "reminder job ran", run.json);
  await sleep(2600);
  const remBox = (await inbox(RR)).items;
  ok(remBox.some((n) => n.type === "reminder" && /NTF Remind/.test(n.titleEn) && /tomorrow/.test(n.titleEn) && /غدًا/.test(n.titleAr)), "reminder says 'tomorrow' in both languages", remBox.map((n) => n.titleEn));
  ok(!remBox.some((n) => n.type === "reminder" && /NTF Far/.test(n.titleEn)), "no reminder for an event 5 days away");
  ok((await mailTo(RR.email)).some((m) => /Reminder/.test(m.subject) && /NTF Remind/.test(m.subject)), "reminder emailed");
  run = await api("/api/admin/notify-test/run-reminders", { method: "POST", jar: A });
  ok(run.json.reminded === 0 || !(await inbox(RR)).items.filter((n) => n.type === "reminder").length > 1, "a second run does not remind again");
  ok((await inbox(RR)).items.filter((n) => n.type === "reminder" && /NTF Remind/.test(n.titleEn)).length === 1, "exactly one reminder");

  section("Committee reminders (bell)");
  const bell = await api("/api/admin/reminders", { jar: A });
  ok(bell.status === 200 && bell.json.events.some((e) => e.nameEn.startsWith("NTF Remind") && e.days === 1 && e.confirmed >= 1) && !bell.json.events.some((e) => e.nameEn.startsWith("NTF Far")), "upcoming events listed, far ones not", bell.json.events.map((e) => e.nameEn));
  ok(typeof bell.json.passwordRequests === "number" && typeof bell.json.emailOn === "boolean", "admin extras present", bell.json);
  ok((await api("/api/admin/reminders", { jar: RR.jar })).status === 401, "members cannot read committee reminders");

  section("No leaks / no crashes");
  const all = JSON.stringify(await outbox());
  ok(!all.includes("passwordHash") && !all.includes("abc12345") && !all.includes("BrandNew#77"), "no password in any email");
  ok(serverErrors.length === 0, "no 5xx from the server", serverErrors);
  console.log(`\nPASSED ${pass}  FAILED ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("CRASH", e); process.exit(2); });
