"use strict";
// Public Videos page: seeding, visibility (public / members / staff / hidden), upload, streaming with Range,
// raw-URL blocking, edit, move, delete, validation, permissions. Server side.
// Usage: BASE_URL=http://localhost:3951 node loadtest/videos_e2e.js
const fs = require("fs");
const path = require("path");
const BASE = process.env.BASE_URL || "http://localhost:3951";
const ADMIN_USER = process.env.ADMIN_USER || "e2eadmin";
const ADMIN_PASS = process.env.ADMIN_PASS || "E2ETest!2026xyz";
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) pass++; else { fail++; console.log("FAIL:", l, x === undefined ? "" : JSON.stringify(x).slice(0, 500)); } };
const section = (s) => console.log("\n=== " + s + " ===");
const serverErrors = [];
function applySetCookies(jar, res) {
  const sc = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const raw of sc) { const [pair] = raw.split(";"); const i = pair.indexOf("="); if (i > 0) jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim(); }
}
async function api(p, { method = "GET", body, form, jar = {}, headers: extra = {} } = {}) {
  const headers = { ...extra };
  const ck = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
  if (ck) headers.Cookie = ck;
  if (method !== "GET" && jar.csrfToken) headers["X-CSRF-Token"] = jar.csrfToken;
  let b;
  if (form) b = form;
  else if (body !== undefined) { headers["Content-Type"] = "application/json"; b = JSON.stringify(body); }
  const res = await fetch(BASE + p, { method, headers, body: b, redirect: "manual" });
  applySetCookies(jar, res);
  if (res.status >= 500) serverErrors.push(`${method} ${p} -> ${res.status}`);
  const ct = res.headers.get("content-type") || "";
  let json = null, buf = null;
  if (ct.includes("json")) { try { json = await res.json(); } catch (e) { /* none */ } } else { buf = Buffer.from(await res.arrayBuffer()); }
  return { status: res.status, json, buf, headers: res.headers };
}
const prime = async (jar) => { await api("/", { jar }); return jar; };
const SAMPLE = fs.readFileSync(path.join(__dirname, "..", "public", "videos", "how-to-add-family-ar.mp4"));
const videoForm = (fields, { file = SAMPLE, name = "clip.mp4", type = "video/mp4", poster } = {}) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  if (file) f.append("video", new Blob([file], { type }), name);
  if (poster) f.append("poster", new Blob([poster], { type: "image/png" }), "p.png");
  return f;
};

(async () => {
  const stamp = Date.now().toString(36).toUpperCase();
  const tail = String(Date.now()).slice(-6);
  const A = await prime({});
  ok((await api("/api/auth/staff-login", { method: "POST", jar: A, body: { username: ADMIN_USER, password: ADMIN_PASS } })).status === 200, "admin login");
  const anon = await prime({});

  section("Seeded list, no login");
  let r = await api("/api/videos", { jar: anon });
  ok(r.status === 200 && Array.isArray(r.json) && r.json.length === 5, "5 built-in videos visible to a visitor", r.json && r.json.length);
  ok(r.json.every((v) => v.visibility === "public" && v.url.startsWith("/videos/")), "built-ins are public static files");
  ok(!r.json.some((v) => /birthday/i.test(v.url)), "the birthday surprise video is not listed");
  const staticRes = await fetch(BASE + r.json[0].url);
  ok(staticRes.status === 200 && (staticRes.headers.get("content-type") || "").includes("video"), "built-in file is served", staticRes.status);

  section("Permissions");
  ok((await api("/api/admin/videos", { jar: anon })).status === 401, "anonymous cannot list admin videos");
  ok((await api("/api/admin/videos", { method: "POST", jar: anon, form: videoForm({ titleEn: "x" }) })).status === 401, "anonymous cannot upload");
  const tailM = `0109${tail}`.slice(0, 11);
  const M = await prime({});
  const su = await api("/api/auth/signup", { method: "POST", jar: M, body: { membershipNumber: `VID${stamp}`, name: "Video Test Member", phone: tailM, password: "abc12345", agreeTerms: true, recoveryPin: "Secret#1x", memberType: "main", birthDate: "1985-03-10" } });
  ok([200, 201].includes(su.status), "member signup", su);
  ok((await api("/api/admin/videos", { jar: M })).status === 401, "a member cannot open admin videos");
  ok((await api("/api/admin/videos", { method: "POST", jar: M, form: videoForm({ titleEn: "x" }) })).status === 401, "a member cannot upload");

  section("Validation");
  r = await api("/api/admin/videos", { method: "POST", jar: A, form: videoForm({ titleEn: "", category: "start", visibility: "public" }) });
  ok(r.status === 400, "title required", r.json);
  r = await api("/api/admin/videos", { method: "POST", jar: A, form: videoForm({ titleEn: "No file", category: "start", visibility: "public" }, { file: null }) });
  ok(r.status === 400, "file required", r.json);
  r = await api("/api/admin/videos", { method: "POST", jar: A, form: videoForm({ titleEn: "Bad cat", category: "nope", visibility: "public" }) });
  ok(r.status === 400, "bad category rejected", r.json);
  r = await api("/api/admin/videos", { method: "POST", jar: A, form: videoForm({ titleEn: "Bad vis", category: "start", visibility: "everyone" }) });
  ok(r.status === 400, "bad visibility rejected", r.json);
  r = await api("/api/admin/videos", { method: "POST", jar: A, form: videoForm({ titleEn: "Not video", category: "start", visibility: "public" }, { file: Buffer.from("hello"), name: "a.txt", type: "text/plain" }) });
  ok(r.status >= 400 && r.status < 500, "non-video file rejected", r.status);
  const files0 = fs.existsSync(path.join(__dirname, "..", "data", "uploads", "videos")) ? fs.readdirSync(path.join(__dirname, "..", "data", "uploads", "videos")).length : 0;

  section("Upload with each visibility");
  const make = async (titleEn, visibility, extra = {}) => {
    const x = await api("/api/admin/videos", { method: "POST", jar: A, form: videoForm({ titleEn, titleAr: "عنوان " + titleEn, descEn: "d", category: "security", visibility, ...extra }) });
    ok(x.status === 201 && x.json.id, `create ${visibility}`, x);
    return x.json;
  };
  const vPub = await make("Pub " + stamp, "public");
  const vMem = await make("Mem " + stamp, "members");
  const vStaff = await make("Staff " + stamp, "staff");
  const vHid = await make("Hid " + stamp, "hidden");
  ok(vPub.url === `/api/videos/${vPub.id}/file`, "uploaded video streams through the API", vPub.url);
  ok(vPub.sizeBytes === SAMPLE.length, "size recorded");

  const ids = (j) => j.map((v) => v.id);
  r = await api("/api/videos", { jar: anon });
  ok(ids(r.json).includes(vPub.id) && !ids(r.json).includes(vMem.id) && !ids(r.json).includes(vStaff.id) && !ids(r.json).includes(vHid.id), "visitor sees only public", ids(r.json));
  r = await api("/api/videos", { jar: M });
  ok(ids(r.json).includes(vPub.id) && ids(r.json).includes(vMem.id) && !ids(r.json).includes(vStaff.id) && !ids(r.json).includes(vHid.id), "member sees public + members", ids(r.json));
  r = await api("/api/videos", { jar: A });
  ok(ids(r.json).includes(vPub.id) && ids(r.json).includes(vMem.id) && ids(r.json).includes(vStaff.id) && !ids(r.json).includes(vHid.id), "staff sees all but hidden", ids(r.json));
  r = await api("/api/admin/videos", { jar: A });
  ok(ids(r.json).includes(vHid.id), "admin list includes hidden");

  section("Streaming");
  r = await api(vPub.url, { jar: anon });
  ok(r.status === 200 && r.buf && r.buf.length === SAMPLE.length && r.buf.equals(SAMPLE), "visitor downloads the public video byte for byte", r.status);
  r = await api(vPub.url, { jar: anon, headers: { Range: "bytes=0-99" } });
  ok(r.status === 206 && r.buf.length === 100 && /bytes 0-99\//.test(r.headers.get("content-range") || ""), "Range request answered with 206", r.status);
  r = await api(vMem.url, { jar: anon });
  ok(r.status === 401, "members-only video: visitor gets 401", r.status);
  r = await api(vMem.url, { jar: M });
  ok(r.status === 200, "members-only video: member can watch", r.status);
  r = await api(vStaff.url, { jar: M });
  ok(r.status === 403, "staff-only video: member gets 403", r.status);
  r = await api(vStaff.url, { jar: A });
  ok(r.status === 200, "staff-only video: staff can watch", r.status);
  r = await api(vHid.url, { jar: A });
  ok(r.status === 403, "hidden video: even staff cannot stream it from the public route", r.status);
  r = await api("/api/videos/99999/file", { jar: anon });
  ok(r.status === 404, "unknown id 404");
  const raw = await api("/uploads/videos/anything.mp4", { jar: A });
  ok(raw.status === 404, "raw /uploads/videos path is blocked even for admin", raw.status);

  section("Edit, poster, move");
  let e = await api(`/api/admin/videos/${vMem.id}`, { method: "PUT", jar: A, form: videoForm({ titleEn: "Mem edited " + stamp, titleAr: "", category: "start", visibility: "public" }, { file: null, poster: Buffer.from("89504e470d0a1a0a", "hex") }) });
  ok(e.status === 200 && e.json.titleEn.startsWith("Mem edited") && e.json.visibility === "public" && e.json.category === "start" && /^\/uploads\/events\/vposter-/.test(e.json.poster), "edit title/visibility/poster without re-uploading the video", e);
  r = await api(vMem.url, { jar: anon });
  ok(r.status === 200, "after switching to public the visitor can watch it");
  const oldFile = fs.readdirSync(path.join(__dirname, "..", "data", "uploads", "videos"));
  e = await api(`/api/admin/videos/${vMem.id}`, { method: "PUT", jar: A, form: videoForm({ titleEn: "Mem edited " + stamp, category: "start", visibility: "public" }, { file: Buffer.concat([SAMPLE, Buffer.from("x")]) }) });
  ok(e.status === 200 && e.json.sizeBytes === SAMPLE.length + 1, "replace the video file");
  ok(fs.readdirSync(path.join(__dirname, "..", "data", "uploads", "videos")).length === oldFile.length, "old file removed on replace");
  e = await api(`/api/admin/videos/${vMem.id}`, { method: "PUT", jar: A, form: videoForm({ titleEn: "", titleAr: "", category: "start", visibility: "public" }, { file: null }) });
  ok(e.status === 400, "edit without any title rejected");

  let list = (await api("/api/admin/videos", { jar: A })).json;
  const first = list[0].id, second = list[1].id;
  await api(`/api/admin/videos/${second}/move`, { method: "PUT", jar: A, body: { direction: "up" } });
  list = (await api("/api/admin/videos", { jar: A })).json;
  ok(list[0].id === second && list[1].id === first, "move up swaps order", [first, second, list[0].id]);
  ok((await api(`/api/admin/videos/${second}/move`, { method: "PUT", jar: A, body: { direction: "sideways" } })).status === 400, "bad direction rejected");

  section("Show / hide");
  r = await api(`/api/admin/videos/${vStaff.id}/hidden`, { method: "PUT", jar: A, body: { hidden: true } });
  ok(r.status === 200 && r.json.visibility === "hidden", "hide a staff-only video", r);
  ok(!ids((await api("/api/videos", { jar: A })).json).includes(vStaff.id), "hidden: staff no longer sees it on the page");
  r = await api(`/api/admin/videos/${vStaff.id}/hidden`, { method: "PUT", jar: A, body: { hidden: true } });
  ok(r.status === 200 && r.json.visibility === "hidden", "hiding twice keeps it hidden");
  r = await api(`/api/admin/videos/${vStaff.id}/hidden`, { method: "PUT", jar: A, body: { hidden: false } });
  ok(r.status === 200 && r.json.visibility === "staff", "show restores the earlier visibility (staff)", r.json);
  ok(ids((await api("/api/videos", { jar: A })).json).includes(vStaff.id), "shown again for staff");
  const hidPub = (await api(`/api/admin/videos/${vHid.id}/hidden`, { method: "PUT", jar: A, body: { hidden: false } })).json;
  ok(hidPub.visibility === "public", "a video created hidden shows as public", hidPub);
  ok((await api(`/api/admin/videos/${vStaff.id}/hidden`, { method: "PUT", jar: A, body: { hidden: "yes" } })).status === 400, "bad value rejected");
  ok((await api(`/api/admin/videos/${vStaff.id}/hidden`, { method: "PUT", jar: M, body: { hidden: true } })).status === 401, "a member cannot hide videos");
  ok((await api(`/api/admin/videos/99999/hidden`, { method: "PUT", jar: A, body: { hidden: true } })).status === 404, "unknown id 404");

  section("Delete");
  const before = fs.readdirSync(path.join(__dirname, "..", "data", "uploads", "videos")).length;
  r = await api(`/api/admin/videos/${vPub.id}`, { method: "DELETE", jar: A });
  ok(r.status === 200, "delete uploaded video");
  await new Promise((x) => setTimeout(x, 300));
  ok(fs.readdirSync(path.join(__dirname, "..", "data", "uploads", "videos")).length === before - 1, "its file is removed from disk");
  ok((await api(vPub.url, { jar: anon })).status === 404, "deleted video no longer streams");
  const builtIn = (await api("/api/videos", { jar: anon })).json.find((v) => v.url.startsWith("/videos/"));
  r = await api(`/api/admin/videos/${builtIn.id}`, { method: "DELETE", jar: A });
  ok(r.status === 200 && fs.existsSync(path.join(__dirname, "..", "public", "videos", path.basename(builtIn.url))), "deleting a built-in card never deletes the shipped file");
  ok((await api(`/api/admin/videos/99999`, { method: "DELETE", jar: A })).status === 404, "delete unknown 404");

  section("Activity log");
  r = await api("/api/admin/activity-log", { jar: A });
  if (r.status === 200 && r.json) ok(JSON.stringify(r.json).includes("video_added"), "video_added appears in the activity log");

  // video date (new / old) shown to admin
  let dr = (await api("/api/admin/videos", { jar: A })).json;
  ok(dr.every((v) => /^\d{4}-\d{2}-\d{2}$/.test(v.videoDate) && v.createdAt), "every video carries a video date and an added date");
  r = await api("/api/admin/videos", { method: "POST", jar: A, form: videoForm({ titleEn: "Old one", category: "start", visibility: "public", videoDate: "2025-03-09" }) });
  ok(r.status === 201 && r.json.videoDate === "2025-03-09", "a video date in the past can be set on upload", r.json);
  const vOld = r.json;
  r = await api(`/api/admin/videos/${vOld.id}`, { method: "PUT", jar: A, form: videoForm({ titleEn: "Old one", category: "start", visibility: "public", videoDate: "2026-12-31" }, { file: null }) });
  ok(r.status === 200 && r.json.videoDate === "2026-12-31" && r.json.updatedAt, "video date can be edited, updatedAt is stamped", r.json);
  r = await api(`/api/admin/videos/${vOld.id}`, { method: "PUT", jar: A, form: videoForm({ titleEn: "Old one", category: "start", visibility: "public" }, { file: null }) });
  ok(r.status === 200 && r.json.videoDate === "2026-12-31", "an edit without a date keeps the saved one", r.json);
  r = await api(`/api/admin/videos/${vOld.id}`, { method: "PUT", jar: A, form: videoForm({ titleEn: "Old one", category: "start", visibility: "public", videoDate: "2026-02-31" }, { file: null }) });
  ok(r.status === 400, "an impossible date is rejected", r.status);
  await api(`/api/admin/videos/${vOld.id}`, { method: "DELETE", jar: A });

  // clean up the rest
  for (const v of [vMem, vStaff, vHid]) await api(`/api/admin/videos/${v.id}`, { method: "DELETE", jar: A });
  ok(serverErrors.length === 0, "no 5xx responses", serverErrors);
  console.log(`\nvideos_e2e: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
