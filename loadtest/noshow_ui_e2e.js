"use strict";
// Attendance rules in a real browser: the sign-in "accept the rules" window, the confirm / blocked banner, the
// attendance card on My Journey, the registration notice, and the admin Attendance tab with waive / restore.
// Needs the data noshow_e2e.js leaves behind: run that first, on the same server.
// Usage: BASE_URL=http://localhost:3951 node loadtest/noshow_ui_e2e.js
const { chromium } = require("/opt/node-tools/node_modules/playwright");
const fs = require("fs");
const BASE = process.env.BASE_URL || "http://localhost:3951";
const ADMIN_USER = process.env.ADMIN_USER || "e2eadmin";
const ADMIN_PASS = process.env.ADMIN_PASS || "E2ETest!2026xyz";
const SHOTS = process.env.SHOTS || "/tmp/shots";
let pass = 0, fail = 0;
const ok = (c, l, x) => { if (c) pass++; else { fail++; console.log("FAIL:", l, x === undefined ? "" : JSON.stringify(x).slice(0, 400)); } };
const section = (s) => console.log("\n=== " + s + " ===");
const seed = JSON.parse(fs.readFileSync("/tmp/noshow_seed.json", "utf8"));
const dayOffset = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const LONG = "Whole season waived after the gate scanner failures were confirmed in the logs.";

async function pageApi(page, path, method, body) {
  return page.evaluate(async ({ path, method, body }) => {
    const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1];
    const r = await fetch(path, { method, credentials: "include", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf || "" }, body: body ? JSON.stringify(body) : undefined });
    let j = null; try { j = await r.json(); } catch (e) { /* none */ }
    return { status: r.status, json: j };
  }, { path, method, body });
}

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const browser = await chromium.launch();
  const errors = [];
  const watch = (p) => { p.on("pageerror", (e) => errors.push(String(e))); p.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); }); };

  // ---- admin: make a confirm-able event for A, using the admin session in its own context ----
  const actx = await browser.newContext({ viewport: { width: 1300, height: 1000 } });
  const ap = await actx.newPage(); watch(ap);
  await ap.goto(BASE + "/", { waitUntil: "networkidle" });
  let r = await pageApi(ap, "/api/auth/staff-login", "POST", { username: ADMIN_USER, password: ADMIN_PASS });
  ok(r.status === 200, "admin login");
  const f = await ap.evaluate(async ({ stamp, date }) => {
    const fd = new FormData(); fd.set("nameEn", "UI Tomorrow " + stamp); fd.set("nameAr", "فعالية الغد"); fd.set("sport", "Padel"); fd.set("date", date);
    const csrf = (document.cookie.match(/csrfToken=([^;]+)/) || [])[1];
    const r = await fetch("/api/events", { method: "POST", credentials: "include", headers: { "X-CSRF-Token": csrf }, body: fd });
    return (await r.json()).id;
  }, { stamp: seed.stamp, date: dayOffset(1) });
  ok(!!f, "tomorrow event created for the confirm banner");

  // ---- member A ----
  const mctx = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const page = await mctx.newPage(); watch(page);
  await page.goto(BASE + "/", { waitUntil: "networkidle" });
  r = await pageApi(page, "/api/auth/login", "POST", { membershipNumber: seed.A, password: "abc12345" });
  ok(r.status === 200, "member A login", r.json);
  r = await pageApi(page, "/api/me/accept-attendance-rules", "POST");
  // accepted at version 2 earlier? the rules are at 3 now, so reset to force the gate: accept nothing, just reload
  await page.reload({ waitUntil: "networkidle" });

  section("Sign-in window");
  const gate = page.locator("#rules-modal");
  // A accepted v3 through the call above - to see the gate, change the rules once as admin
  const pre = await pageApi(ap, "/api/admin/no-show-settings", "PUT", { enabled: true, startDate: dayOffset(-40), onlyLimited: true, deduct1: 60, deductNext: 100, pendingCap: 100, block2: 1, block3: 2, resetAttended: 3, resetMonths: 6 });
  ok(pre.status === 200, "rules unchanged by admin (still v3)", pre.json && pre.json.settings);
  const bump = await pageApi(ap, "/api/admin/no-show-settings", "PUT", { enabled: true, startDate: dayOffset(-40), onlyLimited: true, deduct1: 70, deductNext: 100, pendingCap: 100, block2: 1, block3: 2, resetAttended: 3, resetMonths: 6 });
  ok(bump.status === 200 && bump.json.settings.version === pre.json.settings.version + 1, "admin changes a number: new version", bump.json.settings.version);
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector("#rules-modal:not(.hidden)");
  ok(await gate.isVisible(), "the rules window opens at sign-in");
  ok(await page.locator("#rules-modal-close").isHidden(), "no close button on the sign-in window");
  const body = await page.locator("#rules-modal-body").innerText();
  ok(body.includes("deducted") && body.includes("real emergencies"), "English rules shown, with the purpose line", body.slice(0, 200));
  ok(body.includes("70") && body.includes("100") && body.includes("3 events in a row") && body.includes("limited seats"), "numbers come from the settings (70 / 100 / 3 in a row / limited seats)");
  ok(body.includes("الغياب") || body.includes("المرة الأولى"), "Arabic text is shown too");
  await page.screenshot({ path: SHOTS + "/noshow_gate_en.png" });
  await page.keyboard.press("Escape");
  await page.mouse.click(5, 5);
  ok(await gate.isVisible(), "Escape / clicking outside does not close it");
  const regTry = await pageApi(page, "/api/register", "POST", { eventId: seed.F3 });
  ok(regTry.status === 403 && regTry.json.code === "rules_not_accepted", "server refuses registration until accepted", regTry.json);
  await page.click("#rules-agree-btn");
  await page.waitForFunction(() => document.getElementById("rules-modal").classList.contains("hidden"));
  ok(true, "I agree closes the window");
  await page.reload({ waitUntil: "networkidle" });
  ok(await gate.isHidden(), "after accepting, it does not come back");

  section("Banner, registration note, attendance card");
  r = await pageApi(page, "/api/register", "POST", { eventId: f });
  ok(r.status === 201, "A registers for tomorrow's event", r.json);
  await page.click('.tab-btn[data-view="register"]');
  await page.waitForSelector("#view-register .ns-confirm");
  const reg = await page.locator("#view-register .ns-banner-slot").innerText();
  ok(reg.includes("UI Tomorrow") || reg.includes("فعالية الغد"), "confirm banner lists tomorrow's event", reg);
  ok((await page.locator("#view-register .ns-blocked").count()) === 1, "blocked banner shown (3 no-shows)");
  ok(reg.includes("Pad F1") && reg.includes("Pad F2") && !reg.includes("Pad F3"), "banner names F1 and F2 only", reg);
  await page.screenshot({ path: SHOTS + "/noshow_banner_en.png" });
  await page.click('#view-register [data-ns-confirm]');
  await page.waitForFunction(() => /Confirmed/.test(document.querySelector("#view-register .ns-confirm").innerText));
  ok(true, "Confirm button turns into 'Confirmed'");
  // registration notice in the sign-up window
  const note = await page.evaluate((id) => { document.getElementById("reg-event").value = String(id); updateRegEventSummary(); return document.getElementById("reg-event-summary").innerText; }, seed.F3);
  ok(note.includes("Attendance rules"), "the registration window carries the rules notice", note);
  await page.click('.tab-btn[data-view="mypoints"]');
  await page.waitForSelector("#mp-registrations-list .my-reg-item");
  const mp = await page.locator("#mp-registrations-list").innerText();
  ok(mp.includes("I will attend") || mp.includes("Confirmed"), "Member Profile list has the confirm control");
  await page.click("#tab-journey-btn");
  await page.waitForSelector(".ns-card");
  const card = await page.locator(".ns-card").innerText();
  ok(/registration blocked/i.test(card) && card.includes("3") && /Pad E3/.test(card), "attendance card: blocked, 3 no-shows, list", card.slice(0, 300));
  await page.screenshot({ path: SHOTS + "/noshow_journey_card_en.png", fullPage: true });
  await page.click(".ns-card [data-ns-read]");
  ok(await gate.isVisible() && await page.locator("#rules-modal-close").isVisible() && await page.locator("#rules-agree-btn").isHidden(), "'Read the rules' opens a closeable view");
  await page.click("#rules-modal-close");

  section("Admin Attendance tab");
  await ap.reload({ waitUntil: "networkidle" });
  await ap.click('.tab-btn[data-view="admin"]');
  await ap.click('.admin-tab[data-admin-tab="noshow"]');
  await ap.waitForSelector("#nsa-list table");
  ok((await ap.inputValue("#nsa-deduct1")) === "70" && await ap.isChecked("#nsa-enabled"), "settings form shows the saved numbers");
  ok((await ap.locator("#nsa-blocked table").count()) === 1 && (await ap.locator("#nsa-blocked").innerText()).includes("NoShow A"), "blocked members list has A");
  const rowsBefore = await ap.locator("#nsa-list tbody tr").count();
  ok(rowsBefore >= 4, "no-show list shows A's and B's misses", rowsBefore);
  await ap.locator('#nsa-list [data-nsa-act="waive"]').first().click();
  ok(await ap.locator("#nsa-modal").isVisible() && await ap.locator("#nsa-modal-ok").isDisabled(), "waive window opens, Confirm disabled with no reason");
  await ap.fill("#nsa-reason", "too short");
  ok(await ap.locator("#nsa-modal-ok").isDisabled(), "a short reason keeps Confirm disabled");
  await ap.fill("#nsa-reason", LONG);
  ok(await ap.locator("#nsa-modal-ok").isEnabled(), "a detailed reason enables Confirm");
  await ap.screenshot({ path: SHOTS + "/noshow_admin_waive_en.png" });
  await ap.click("#nsa-modal-ok");
  await ap.waitForFunction(() => document.getElementById("nsa-modal").classList.contains("hidden"));
  ok((await ap.locator('#nsa-list .st-attended').count()) >= 1, "row now shows Waived");
  ok((await ap.locator("#nsa-log").innerText()).includes(LONG.slice(0, 30)), "the reason is in the record of decisions");
  await ap.locator('#nsa-list [data-nsa-act="restore"]').first().click();
  await ap.fill("#nsa-reason", "Restoring: the reason given did not match what the gate log showed.");
  await ap.click("#nsa-modal-ok");
  await ap.waitForFunction(() => document.getElementById("nsa-modal").classList.contains("hidden"));
  ok((await ap.locator("#nsa-log tbody tr").count()) >= 2, "restore recorded as well");
  await ap.screenshot({ path: SHOTS + "/noshow_admin_en.png", fullPage: true });

  section("Arabic");
  await ap.click("#lang-ar"); await ap.waitForTimeout(400);
  const arAdmin = await ap.locator('[data-admin-panel="noshow"]').innerText();
  ok(arAdmin.includes("قواعد الحضور") && arAdmin.includes("سجلّ القرارات"), "admin tab in Arabic");
  await ap.screenshot({ path: SHOTS + "/noshow_admin_ar.png", fullPage: true });
  await page.click("#lang-ar"); await page.waitForTimeout(400);
  const arCard = await page.locator("#view-journey").innerText();
  ok(arCard.includes("سجلّ الحضور"), "attendance card in Arabic");
  await pageApi(ap, "/api/admin/no-show-settings", "PUT", { enabled: true, startDate: dayOffset(-40), onlyLimited: true, deduct1: 71, deductNext: 100, pendingCap: 100, block2: 1, block3: 2, resetAttended: 3, resetMonths: 6 });
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector("#rules-modal:not(.hidden)");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  ok((await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)) <= 1, "rules window fits a phone");
  await page.screenshot({ path: SHOTS + "/noshow_gate_ar_phone.png" });

  ok(errors.length === 0, "no browser errors", errors);
  await browser.close();
  console.log(`\nnoshow_ui_e2e: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
