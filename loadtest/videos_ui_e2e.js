"use strict";
// Videos page in a real browser: visitor view, categories, share link, deep link, Arabic, admin upload/edit/delete.
// Usage (fresh server): BASE_URL=http://localhost:3951 node loadtest/videos_ui_e2e.js
const { chromium } = require("/opt/node-tools/node_modules/playwright");
const fs = require("fs");
const path = require("path");
const BASE = process.env.BASE_URL || "http://localhost:3951";
const ADMIN_USER = process.env.ADMIN_USER || "e2eadmin";
const ADMIN_PASS = process.env.ADMIN_PASS || "E2ETest!2026xyz";
const SHOTS = process.env.SHOTS || "/tmp/shots";
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) pass++; else { fail++; console.log("FAIL:", l, x === undefined ? "" : JSON.stringify(x).slice(0, 400)); } };
const section = (s) => console.log("\n=== " + s + " ===");
async function pageApi(page, p, method, body) {
  return page.evaluate(async ({ p, method, body }) => {
    const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1];
    const r = await fetch(p, { method, credentials: "include", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf || "" }, body: body ? JSON.stringify(body) : undefined });
    let j = null; try { j = await r.json(); } catch (e) { /* none */ }
    return { status: r.status, json: j };
  }, { p, method, body });
}
(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const stamp = Date.now().toString(36).toUpperCase();
  const browser = await chromium.launch();
  const errors = [];
  const watch = (p) => { p.on("pageerror", (e) => errors.push(String(e))); p.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|favicon/.test(m.text())) errors.push(m.text()); }); };
  const mp4 = path.join(__dirname, "..", "public", "videos", "how-to-add-family-ar.mp4");

  section("Visitor, no account");
  const vctx = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const vp = await vctx.newPage(); watch(vp);
  await vp.goto(BASE + "/", { waitUntil: "networkidle" });
  const tab = vp.locator('.tab-btn[data-view="videos"]');
  ok(await tab.isVisible(), "Videos tab visible to a visitor");
  await tab.click();
  await vp.waitForSelector(".vid-card");
  ok((await vp.locator(".vid-card").count()) === 5, "5 cards", await vp.locator(".vid-card").count());
  ok((await vp.locator(".vid-chip").count()) >= 3, "category chips shown");
  const meta = await vp.evaluate(() => new Promise((res) => { const v = document.querySelector(".vid-card video"); if (v.readyState >= 1) return res(v.duration); v.addEventListener("loadedmetadata", () => res(v.duration)); v.addEventListener("error", () => res(-1)); setTimeout(() => res(-2), 8000); }));
  ok(meta > 1, "first video loads (duration known)", meta);
  await vp.screenshot({ path: SHOTS + "/videos_visitor_en.png", fullPage: true });
  await vp.locator('.vid-chip[data-cat="activities"]').click();
  ok((await vp.locator(".vid-card").count()) === 3, "filter to Activities shows 3", await vp.locator(".vid-card").count());
  await vp.locator('.vid-chip[data-cat="all"]').click();
  const href = await vp.locator(".vid-wa").first().getAttribute("href");
  ok(/^https:\/\/wa\.me\/\?text=/.test(href) && decodeURIComponent(href).includes("?video="), "WhatsApp link carries the video link", href);
  await vctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE }).catch(() => {});
  await vp.locator(".vid-copy").first().click();
  const clip = await vp.evaluate(() => navigator.clipboard.readText()).catch(() => "");
  ok(/\?video=\d+$/.test(clip), "copy link puts ?video=ID on the clipboard", clip);
  await vp.locator("#lang-ar").evaluate((el) => el.click());
  await vp.waitForTimeout(300);
  ok(/شروحات بالفيديو/.test(await tab.textContent()), "tab is Arabic");
  ok(/كيف تسجّل/.test(await vp.locator(".vid-card h3").first().textContent()), "titles switch to Arabic");
  await vp.screenshot({ path: SHOTS + "/videos_visitor_ar.png", fullPage: true });

  section("Shared link opens on that video");
  const dctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
  const dp = await dctx.newPage(); watch(dp);
  await dp.goto(BASE + "/?video=3", { waitUntil: "networkidle" });
  await dp.waitForSelector("#vid-card-3.vid-flash", { timeout: 8000 }).catch(() => {});
  ok(await dp.locator("#view-videos").evaluate((e) => e.classList.contains("active")), "Videos view is open");
  ok((await dp.locator("#vid-card-3.vid-flash").count()) === 1, "card 3 highlighted");
  await dp.screenshot({ path: SHOTS + "/videos_mobile.png" });
  ok(!(await dp.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2)), "no sideways scroll on a phone");

  section("Admin");
  const actx = await browser.newContext({ viewport: { width: 1200, height: 1000 } });
  const ap = await actx.newPage(); watch(ap);
  await ap.goto(BASE + "/", { waitUntil: "networkidle" });
  ok((await pageApi(ap, "/api/auth/staff-login", "POST", { username: ADMIN_USER, password: ADMIN_PASS })).status === 200, "admin login");
  await ap.reload({ waitUntil: "networkidle" });
  await ap.click('.tab-btn[data-view="admin"]');
  await ap.click('.admin-tab[data-admin-tab="content"]');
  await ap.waitForSelector("#vid-admin-list .content-admin-item");
  ok((await ap.locator("#vid-admin-list .content-admin-item").count()) === 5, "admin list shows 5");
  await ap.fill("#vid-title-en", "UI upload " + stamp);
  await ap.fill("#vid-title-ar", "رفع تجريبي " + stamp);
  await ap.selectOption("#vid-category", "security");
  await ap.selectOption("#vid-visibility", "public");
  await ap.click("#vid-submit");
  await ap.waitForFunction(() => /added|تمت/.test(document.getElementById("vid-msg").textContent), null, { timeout: 8000 }).catch(() => {});
  ok(/Choose a video file/.test(await ap.locator("#vid-msg").textContent()), "no file -> asks for one");
  await ap.setInputFiles("#vid-file", mp4);
  await ap.click("#vid-submit");
  await ap.waitForFunction(() => /Video added/.test(document.getElementById("vid-msg").textContent), null, { timeout: 15000 });
  ok((await ap.locator("#vid-admin-list .content-admin-item").count()) === 6, "list now 6");
  await ap.screenshot({ path: SHOTS + "/videos_admin.png", fullPage: false });
  await vp.evaluate(() => document.getElementById("lang-en").click());
  await vp.locator('.tab-btn[data-view="home"], .tab-btn[data-view="events"]').first().click().catch(() => {});
  await vp.locator('.tab-btn[data-view="videos"]').click();
  await vp.waitForFunction(() => document.querySelectorAll(".vid-card").length === 6);
  ok(true, "visitor sees the new video after reopening the tab");
  // edit: hide it
  await ap.locator("#vid-admin-list .content-admin-item", { hasText: "UI upload " + stamp }).locator(".vid-edit").click();
  ok((await ap.inputValue("#vid-title-en")) === "UI upload " + stamp, "edit fills the form");
  await ap.selectOption("#vid-visibility", "hidden");
  await ap.click("#vid-submit");
  await ap.waitForFunction(() => /Video saved/.test(document.getElementById("vid-msg").textContent), null, { timeout: 10000 });
  await vp.locator('.tab-btn[data-view="events"]').first().click().catch(() => {});
  await vp.locator('.tab-btn[data-view="videos"]').click();
  await vp.waitForFunction(() => document.querySelectorAll(".vid-card").length === 5);
  ok(true, "hidden video disappears for visitors");
  // one-click hide / show from the list (the video is hidden at this point, from the edit above)
  const row = () => ap.locator("#vid-admin-list .content-admin-item", { hasText: "UI upload " + stamp });
  ok(/Show/.test(await row().locator(".vid-toggle").textContent()), "hidden video offers Show");
  await row().locator(".vid-toggle").click();
  await ap.waitForFunction(() => !document.querySelector("#vid-admin-list .vid-is-hidden"), null, { timeout: 6000 });
  ok(/Hide/.test(await row().locator(".vid-toggle").textContent()), "after Show the button says Hide");
  await row().locator(".vid-toggle").click();
  await ap.waitForFunction(() => document.querySelector("#vid-admin-list .vid-is-hidden"), null, { timeout: 6000 });
  ok(/Show/.test(await row().locator(".vid-toggle").textContent()), "after Hide the button says Show");
  ap.once("dialog", (d) => d.accept());
  await ap.locator("#vid-admin-list .content-admin-item", { hasText: "UI upload " + stamp }).locator(".vid-delete").click();
  await ap.waitForFunction(() => document.querySelectorAll("#vid-admin-list .content-admin-item").length === 5, null, { timeout: 8000 });
  ok(true, "delete removes it from the admin list");

  ok(errors.length === 0, "no console / page errors", errors);
  await browser.close();
  console.log(`\nvideos_ui_e2e: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
