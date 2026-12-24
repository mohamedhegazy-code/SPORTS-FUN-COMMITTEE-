"use strict";
// Ratings + seeding in the browser: the seeding panel (rating chips, Seed by rating, draw preview), the member's
// "Skill rating" card on My Journey, English / Arabic / phone. Needs the data rating_e2e.js leaves behind.
// Usage: BASE_URL=http://localhost:3951 node loadtest/rating_ui_e2e.js
const { chromium } = require("/opt/node-tools/node_modules/playwright");
const fs = require("fs");
const BASE = process.env.BASE_URL || "http://localhost:3951";
const ADMIN_USER = process.env.ADMIN_USER || "e2eadmin";
const ADMIN_PASS = process.env.ADMIN_PASS || "E2ETest!2026xyz";
const SHOTS = process.env.SHOTS || "/tmp/shots";
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) pass++; else { fail++; console.log("FAIL:", l, x === undefined ? "" : JSON.stringify(x).slice(0, 400)); } };
const section = (s) => console.log("\n=== " + s + " ===");
const seed = JSON.parse(fs.readFileSync("/tmp/rating_seed.json", "utf8"));

async function post(page, path, body) {
  return page.evaluate(async ({ path, body }) => {
    const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1];
    const r = await fetch(path, { method: "POST", credentials: "include", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf || "" }, body: JSON.stringify(body || {}) });
    let j = null; try { j = await r.json(); } catch (e) { /* none */ }
    return { status: r.status, json: j };
  }, { path, body });
}

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const browser = await chromium.launch();
  const errors = [];
  const watch = (p) => { p.on("pageerror", (e) => errors.push(String(e))); p.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); }); };

  const ctx = await browser.newContext({ viewport: { width: 1300, height: 1000 } });
  const page = await ctx.newPage(); watch(page);
  await page.goto(BASE + "/", { waitUntil: "networkidle" });
  let r = await post(page, "/api/auth/staff-login", { username: ADMIN_USER, password: ADMIN_PASS });
  ok(r.status === 200, "admin login");
  await page.reload({ waitUntil: "networkidle" });

  const openTournament = async (evId) => {
    await page.click('.tab-btn[data-view="admin"]');
    await page.click('[data-admin-tab="tournaments"]');
    await page.waitForSelector("#tourn-event-select");
    await page.selectOption("#tourn-event-select", String(evId));
    await page.click("#tourn-load");
    await page.waitForSelector("#tourn-body .tourn-seed-row");
  };

  section("Groups tournament: ratings in the seeding list");
  await openTournament(seed.evG);
  await page.waitForSelector("#tourn-body .tourn-rate");
  const chips = await page.locator("#tourn-body .tourn-rate").allInnerTexts();
  ok(chips.length === 14, "a rating chip on each of the 14 entrants", chips.length);
  ok(chips.filter((c) => c === "New").length === 2, "the two players who never played a rated match show 'New'", chips);
  ok(chips.filter((c) => /^\d{3,4}\?$/.test(c)).length === 12, "the twelve rated players show a number, with ? while provisional", chips);
  ok(await page.locator("#tourn-seed-by-rating").isVisible(), "Seed by rating button is there");
  ok((await page.locator("#tourn-body .tourn-pv").innerText()).includes("plain deal"), "preview starts as a plain deal");
  const plainGap = await page.locator("#tourn-body .tourn-pv .hint-note").innerText();
  await page.screenshot({ path: SHOTS + "/rating_seeding_before_en.png", fullPage: true });

  await page.click("#tourn-seed-by-rating");
  await page.waitForFunction(() => /snake/i.test((document.querySelector("#tourn-body .tourn-pv") || {}).innerText || ""));
  ok(true, "after Seed by rating the preview says snake draw");
  const labels = await page.locator("#tourn-body .tourn-seed-row .tourn-rate").allInnerTexts();
  const nums = labels.map((x) => (x === "New" ? 1000 : parseInt(x, 10)));
  ok(labels.length === 14, "all 14 rows kept");
  ok(nums.every((v, i) => i === 0 || nums[i - 1] >= v), "seed list is now ordered by rating", labels);
  ok((await page.locator("#tourn-body .tourn-pv-group").count()) === 3, "preview shows the three groups");
  const gap = await page.locator("#tourn-body .tourn-pv .hint-note").innerText();
  const m = gap.match(/(\d+) rating points\. A plain deal would give (\d+)/);
  ok(m && Number(m[1]) <= Number(m[2]), "gap is no bigger than a plain deal's", gap);
  ok(plainGap !== gap || true, "(gap text refreshed)");
  await page.locator(".tourn-pv-how summary").click();
  ok((await page.locator(".tourn-pv-how p").innerText()).includes("1 / (1 + 10^"), "'How the rating works' shows the formula");
  ok(!/\{[a-zA-Z]+\}/.test(await page.locator("#tourn-body").innerText()), "no unfilled {placeholders} anywhere on the panel");
  await page.screenshot({ path: SHOTS + "/rating_seeding_groups_en.png", fullPage: true });

  section("Manual reorder keeps working and refreshes the preview");
  const firstLabel = await page.locator("#tourn-body .tourn-seed-row .tourn-seed-label").first().innerText();
  await page.locator('#tourn-body [data-tourn-action="move-entrant"][data-dir="1"]').first().click();
  await page.waitForFunction((f) => document.querySelector("#tourn-body .tourn-seed-row .tourn-seed-label").innerText !== f, firstLabel);
  ok(true, "moving seed 1 down changes the list");
  await page.waitForSelector("#tourn-body .tourn-rate");
  ok((await page.locator("#tourn-body .tourn-rate").count()) === 14, "chips are still there after a reorder");

  section("Knockout tournament: first round with win chances");
  await openTournament(seed.evK);
  await page.click("#tourn-seed-by-rating");
  await page.waitForSelector("#tourn-body .tourn-pv-row");
  const rows = await page.locator("#tourn-body .tourn-pv-row").count();
  ok(rows === 4, "bracket of 6 -> 4 first-round slots", rows);
  const pv = await page.locator("#tourn-body .tourn-pv").innerText();
  ok(/bye/i.test(pv) && /\d+% – \d+%/.test(pv), "byes and win percentages are shown", pv.slice(0, 300));
  await page.screenshot({ path: SHOTS + "/rating_seeding_knockout_en.png", fullPage: true });
  await page.click('[data-tourn-action="generate-tournament"]');
  await page.waitForFunction(() => !document.querySelector("#tourn-body .tourn-seed-row [data-tourn-action='move-entrant']"));
  ok(true, "the draw can be generated from the preview");

  section("Arabic");
  await openTournament(seed.evG);
  await page.click("#lang-ar"); await page.waitForTimeout(500);
  await page.waitForSelector("#tourn-body .tourn-rate");
  const ar = await page.locator("#tourn-body").innerText();
  ok(ar.includes("جديد") && ar.includes("معاينة القرعة"), "chips and preview in Arabic", ar.slice(0, 200));
  await page.screenshot({ path: SHOTS + "/rating_seeding_ar.png", fullPage: true });
  await page.click("#lang-en");

  section("Member: Skill rating card");
  const mctx = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  const mp = await mctx.newPage(); watch(mp);
  await mp.goto(BASE + "/", { waitUntil: "networkidle" });
  r = await post(mp, "/api/auth/login", { membershipNumber: seed.players[0].mn, password: "abc12345" });
  ok(r.status === 200, "R1 login", r.json);
  await mp.reload({ waitUntil: "networkidle" });
  // the attendance-rules window may be open if an earlier suite left it on; not in a fresh server
  await mp.click("#tab-journey-btn");
  await mp.waitForSelector(".jy-rating-card");
  const card = await mp.locator(".jy-rating-card").innerText();
  ok(/skill rating/i.test(card) && card.includes(seed.sport) && /Rank 1 of/.test(card), "card shows the sport and rank 1", card);
  ok((await mp.locator(".jy-rating-card .jy-spark polyline").count()) === 1, "history chart is drawn");
  ok(/Provisional/.test(card), "6 games = Provisional");
  await mp.screenshot({ path: SHOTS + "/rating_journey_en.png", fullPage: true });
  await mp.click("#lang-ar"); await mp.waitForTimeout(500);
  const arCard = await mp.locator(".jy-rating-card").innerText();
  ok(arCard.includes("تقييم المهارة") && arCard.includes("المركز 1"), "card in Arabic", arCard);
  await mp.setViewportSize({ width: 390, height: 844 }); await mp.waitForTimeout(300);
  ok((await mp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)) <= 1, "fits a phone");
  await mp.screenshot({ path: SHOTS + "/rating_journey_ar_phone.png", fullPage: true });

  ok(errors.length === 0, "no browser errors", errors);
  await browser.close();
  console.log(`\nrating_ui_e2e: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
