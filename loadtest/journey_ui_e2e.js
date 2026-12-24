"use strict";
// My Journey + Champions in a real browser (English and Arabic, phone and desktop widths).
// Needs the data journey_e2e.js leaves behind: run that first, on the same server.
// Usage: BASE_URL=http://localhost:3951 node loadtest/journey_ui_e2e.js
const { chromium } = require("/opt/node-tools/node_modules/playwright");
const fs = require("fs");
const BASE = process.env.BASE_URL || "http://localhost:3951";
const SHOTS = process.env.SHOTS || "/tmp/shots";
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) pass++; else { fail++; console.log("FAIL:", l, x === undefined ? "" : JSON.stringify(x).slice(0, 400)); } };
const section = (s) => console.log("\n=== " + s + " ===");
(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const seed = JSON.parse(fs.readFileSync("/tmp/journey_seed.json", "utf8"));
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  await page.goto(BASE + "/", { waitUntil: "networkidle" });

  section("Signed out");
  ok(await page.locator("#tab-journey-btn").isHidden(), "My Journey tab hidden while signed out");
  ok(await page.locator('.tab-btn[data-view="champions"]').isVisible(), "Champions tab is public");
  await page.click('.tab-btn[data-view="champions"]');
  await page.waitForSelector(".chm-sport");
  const cards = await page.locator(".chm-sport").count();
  ok(cards >= 4, "one card per sport on the Champions page", cards);
  const chessCard = page.locator(".chm-sport", { hasText: "Chess" }).first();
  ok((await chessCard.innerText()).includes(seed.nick), "champion nickname shown in the Chess card");
  ok((await chessCard.locator(".chm-medal").count()) === 3, "three medals in the Chess top 3");
  ok(!(await page.locator("#view-champions").innerText()).includes(seed.m1), "no membership number on the page");
  await page.screenshot({ path: SHOTS + "/journey_champions_en.png", fullPage: true });

  section("Sign in");
  const login = await page.evaluate(async ({ mem }) => {
    const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1];
    const r = await fetch("/api/auth/login", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf || "" }, body: JSON.stringify({ membershipNumber: mem, password: "abc12345" }) });
    return r.status;
  }, { mem: seed.m1 });
  ok(login === 200, "member login", login);
  await page.reload({ waitUntil: "networkidle" });
  ok(await page.locator("#tab-journey-btn").isVisible(), "My Journey tab appears for a member");
  await page.click("#tab-journey-btn");
  await page.waitForSelector(".jy-sport");
  const txt = await page.locator("#jy-body").innerText();
  ok(page.url().length > 0 && (await page.locator("#view-journey.active").count()) === 1, "journey view is active");
  const tiles = await page.locator("#jy-body .jy-stat .n").allInnerTexts();
  ok(tiles[0] === "6" && tiles[1] === "1" && tiles[2] === "86%" && tiles[3] === "1" && tiles[4] === "2,100", "stat tiles: 6 attended, 1 missed, 86%, 1 upcoming, 2,100 pts", tiles);
  ok(txt.includes("Silver") && txt.includes("Bronze") && txt.includes("Rookie"), "levels shown");
  ok(txt.includes("Rank 1 of 4"), "rank line shown");
  ok(txt.includes("500 pts to Silver"), "points to the next level shown");
  ok((await page.locator(".jy-badge.on").count()) === 8 && (await page.locator(".jy-badge.off").count()) === 9, "8 badges earned, 9 locked", [await page.locator(".jy-badge.on").count(), await page.locator(".jy-badge.off").count()]);
  ok((await page.locator(".jy-badge.next").count()) === 1, "closest badge is highlighted");
  const rows = await page.locator("#jy-body .jy-st").allInnerTexts();
  ok(rows.includes("Missed") && rows.includes("Upcoming") && rows.filter((x) => x === "Attended").length === 6, "history lists attended, missed and upcoming", rows);
  ok(txt.includes("Finished 1") && txt.includes("Finished 3"), "tournament finishes shown");
  ok(txt.includes("2W 1L") === false && txt.includes("Wins"), "tournament record tiles shown");
  await page.screenshot({ path: SHOTS + "/journey_dashboard_en.png", fullPage: true });

  section("Privacy switch");
  const box = page.locator("#jy-champ-show");
  ok(await box.isChecked(), "visible on the Champions page by default");
  await box.uncheck();
  await page.waitForFunction(() => document.getElementById("jy-privacy-msg").textContent.length > 0);
  await page.click('.tab-btn[data-view="champions"]');
  await page.waitForTimeout(800);
  ok(!(await page.locator("#view-champions").innerText()).includes(seed.nick), "after switching off, the nickname is gone from the Champions page");
  await page.click("#tab-journey-btn");
  await page.waitForSelector(".jy-sport");
  ok(!(await page.locator("#jy-champ-show").isChecked()), "switch stays off after reopening");
  await page.locator("#jy-champ-show").check();
  await page.waitForTimeout(500);

  section("Arabic + phone");
  await page.click("#lang-ar");
  await page.waitForTimeout(400);
  const ar = await page.locator("#jy-body").innerText();
  ok(ar.includes("فضي") && ar.includes("المركز 1 من 4") && ar.includes("الأوسمة"), "Arabic labels on the dashboard");
  ok((await page.evaluate(() => document.documentElement.dir)) === "rtl", "page is right-to-left");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  ok(overflow <= 1, "no sideways scrolling on a phone", overflow);
  await page.screenshot({ path: SHOTS + "/journey_dashboard_ar_phone.png", fullPage: true });
  await page.click('.tab-btn[data-view="champions"]');
  await page.waitForTimeout(600);
  const overflow2 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  ok(overflow2 <= 1, "no sideways scrolling on the Champions page (phone)", overflow2);
  await page.screenshot({ path: SHOTS + "/journey_champions_ar_phone.png", fullPage: true });

  section("Sign out");
  await page.evaluate(async () => {
    const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1];
    await fetch("/api/auth/logout", { method: "POST", credentials: "include", headers: { "X-CSRF-Token": csrf || "" } });
  });
  await page.reload({ waitUntil: "networkidle" });
  ok(await page.locator("#tab-journey-btn").isHidden(), "My Journey tab hidden again after signing out");
  ok(errors.length === 0, "no browser errors", errors);
  await browser.close();
  console.log(`\njourney_ui_e2e: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
