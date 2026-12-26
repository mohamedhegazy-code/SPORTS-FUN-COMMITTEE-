"use strict";
// Committee page: the new "supreme" section sits above everyone else; labels are editable. Server side.
// Usage: BASE_URL=http://localhost:3951 node loadtest/committee_tier_e2e.js
const BASE = process.env.BASE_URL || "http://localhost:3951";
const ADMIN_USER = process.env.ADMIN_USER || "e2eadmin", ADMIN_PASS = process.env.ADMIN_PASS || "E2ETest!2026xyz";
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) pass++; else { fail++; console.log("FAIL:", l, x === undefined ? "" : JSON.stringify(x).slice(0, 400)); } };
const jar = {};
async function api(p, { method = "GET", body, form } = {}) {
  const h = {}; if (Object.keys(jar).length) h.Cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
  if (method !== "GET" && jar.csrfToken) h["X-CSRF-Token"] = jar.csrfToken;
  let b; if (form) b = form; else if (body) { h["Content-Type"] = "application/json"; b = JSON.stringify(body); }
  const r = await fetch(BASE + p, { method, headers: h, body: b, redirect: "manual" });
  for (const raw of (r.headers.getSetCookie ? r.headers.getSetCookie() : [])) { const [pp] = raw.split(";"); const i = pp.indexOf("="); jar[pp.slice(0, i)] = pp.slice(i + 1); }
  let j = null; try { j = await r.json(); } catch (e) { /* none */ } return { status: r.status, json: j };
}
const add = (nameEn, tier, titleEn) => { const f = new FormData(); f.set("nameEn", nameEn); f.set("nameAr", "ع " + nameEn); f.set("titleEn", titleEn); f.set("titleAr", "ع"); f.set("tier", tier); return api("/api/admin/committee", { method: "POST", form: f }); };
(async () => {
  await api("/");
  ok((await api("/api/auth/staff-login", { method: "POST", body: { username: ADMIN_USER, password: ADMIN_PASS } })).status === 200, "admin login");
  const s = (await api("/api/settings")).json;
  ok(s.committeeTierLabels.supreme && s.committeeTierLabels.supreme.nameEn === "Supreme Committee for Committees" && s.committeeTierLabels.supreme.nameAr === "اللجنة العليا للجان", "supreme section has a default title (EN + AR)", s.committeeTierLabels);
  const stamp = Date.now().toString(36);
  const pres = await add("President " + stamp, "top", "Committee President");
  ok(pres.status === 201, "add a member in the top section", pres.json);
  const head = await add("Head " + stamp, "supreme", "Head of the Supreme Committee for Committees");
  ok(head.status === 201 && head.json.tier === "supreme", "add a member in the supreme section", head.json);
  ok((await add("Bad " + stamp, "nope", "x")).status === 400, "unknown section rejected");
  const list = (await api("/api/committee")).json;
  const iHead = list.findIndex((m) => m.id === head.json.id), iPres = list.findIndex((m) => m.id === pres.json.id);
  ok(iHead >= 0 && iPres >= 0 && iHead < iPres, "supreme member is listed before the president", [iHead, iPres]);
  // an existing member can be moved up
  const f = new FormData(); f.set("nameEn", "President " + stamp); f.set("nameAr", "ع"); f.set("titleEn", "Committee President"); f.set("titleAr", "ع"); f.set("tier", "supreme");
  const up = await api("/api/admin/committee/" + pres.json.id, { method: "PUT", form: f });
  ok(up.status === 200 && up.json.tier === "supreme", "edit moves a member into the supreme section", up.json);
  // the title is editable
  const lab = await api("/api/admin/committee/tier-labels", { method: "PUT", body: { labels: { supreme: { nameEn: "Supreme " + stamp, nameAr: "عليا " + stamp }, top: { nameEn: "Top", nameAr: "أعلى" }, higher: { nameEn: "Higher", nameAr: "أعلى 2" }, committee: { nameEn: "C", nameAr: "ل" } } } });
  ok(lab.status === 200 && lab.json.committeeTierLabels.supreme.nameEn === "Supreme " + stamp, "supreme title can be renamed", lab.json);
  // photo framing (centre the face inside the round photo)
  ok(head.json.photoX === 50 && head.json.photoY === 25 && head.json.photoZoom === 100, "new member's photo is framed on the head by default", head.json);
  const f2 = new FormData(); f2.set("nameEn", "Head " + stamp); f2.set("nameAr", "ع"); f2.set("titleEn", "x"); f2.set("titleAr", "ع"); f2.set("tier", "supreme"); f2.set("photoX", "35"); f2.set("photoY", "20"); f2.set("photoZoom", "160");
  const fr = await api("/api/admin/committee/" + head.json.id, { method: "PUT", form: f2 });
  ok(fr.status === 200 && fr.json.photoX === 35 && fr.json.photoY === 20 && fr.json.photoZoom === 160, "photo position and zoom can be saved", fr.json);
  const f3 = new FormData(); f3.set("nameEn", "Head " + stamp); f3.set("nameAr", "ع"); f3.set("titleEn", "x"); f3.set("titleAr", "ع"); f3.set("tier", "supreme");
  const keep = await api("/api/admin/committee/" + head.json.id, { method: "PUT", form: f3 });
  ok(keep.json.photoX === 35 && keep.json.photoZoom === 160, "editing other fields keeps the saved photo framing", keep.json);
  const f4 = new FormData(); f4.set("nameEn", "Head " + stamp); f4.set("nameAr", "ع"); f4.set("titleEn", "x"); f4.set("titleAr", "ع"); f4.set("tier", "supreme"); f4.set("photoX", "999"); f4.set("photoZoom", "5"); f4.set("photoY", "abc");
  const cl = await api("/api/admin/committee/" + head.json.id, { method: "PUT", form: f4 });
  ok(cl.json.photoX === 100 && cl.json.photoZoom === 100 && cl.json.photoY === 20, "out-of-range framing is clamped, junk ignored", cl.json);
  const f5 = new FormData(); f5.set("nameEn", "Head " + stamp); f5.set("nameAr", "ع"); f5.set("titleEn", "x"); f5.set("titleAr", "ع"); f5.set("tier", "supreme"); f5.set("photoFit", "true");
  const fit = await api("/api/admin/committee/" + head.json.id, { method: "PUT", form: f5 });
  ok(fit.json.photoFit === true, "'show the whole photo' can be switched on", fit.json);
  const fit2 = await api("/api/admin/committee/" + head.json.id, { method: "PUT", form: f3 });
  ok(fit2.json.photoFit === true, "an edit that doesn't mention it keeps it on", fit2.json);
  const f6 = new FormData(); f6.set("nameEn", "Head " + stamp); f6.set("nameAr", "ع"); f6.set("titleEn", "x"); f6.set("titleAr", "ع"); f6.set("tier", "supreme"); f6.set("photoFit", "false");
  ok((await api("/api/admin/committee/" + head.json.id, { method: "PUT", form: f6 })).json.photoFit === false, "and it can be switched off again");
  const pubM = (await api("/api/committee")).json.find((m) => m.id === head.json.id);
  ok(pubM && pubM.photoX === 100, "public list carries the framing", pubM);
  for (const id of [head.json.id, pres.json.id]) await api("/api/admin/committee/" + id, { method: "DELETE" });
  console.log(`\ncommittee_tier_e2e: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
