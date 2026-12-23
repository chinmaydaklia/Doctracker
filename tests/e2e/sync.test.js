// Browser test: two phones share one Google Sheet. Requests to script.google.com are
// answered by the script the app shows for copying, running against an in-memory Sheet.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { serve } from "../../scripts/serve.js";
import { URL as WEB_APP, deploy, sheetRows } from "../fake-gas.js";

const PORT = 8768;
const APP = `http://localhost:${PORT}/`;
let server;
const contexts = [];

function chromiumPath() {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  const base = process.env.PLAYWRIGHT_BROWSERS_PATH || "/opt/pw-browsers";
  const dir = existsSync(base) && readdirSync(base).find((d) => /^chromium-\d+$/.test(d));
  return dir ? join(base, dir, "chrome-linux", "chrome") : undefined;
}

before(async () => {
  server = await serve(PORT);
});
after(async () => {
  for (const c of contexts) await c.close();
  server?.close();
});

let sheet = null; // the deployed fake, once phone A has copied its script

async function newPhone(errors) {
  const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "doctracker-sync-")), { executablePath: chromiumPath(), viewport: { width: 400, height: 860 } });
  contexts.push(ctx);
  await ctx.route("https://script.google.com/**", async (route) => {
    const req = route.request();
    if (!sheet || req.url() !== WEB_APP) return route.fulfill({ status: 404, body: "not found" });
    const res = await sheet.post(req.url(), JSON.parse(req.postData()));
    await route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(res) });
  });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.goto(APP);
  return page;
}

async function quickSession(page, place, count) {
  await page.click("#nav button[data-tab=home]");
  await page.click(".quick >> text=Quick session summary");
  await page.click(`button.pill:has-text('${place}')`);
  const plus = page.locator(".stepper .step[aria-label=plus]");
  for (let i = 0; i < count; i++) await plus.nth(0).click();
  await page.click("text=All cash");
  await page.click(".actions >> text=Save");
  await page.waitForSelector(`text=${place}`);
}

test("phone A sets up a Sheet, phone B joins with the connect code, entries flow both ways automatically", async () => {
  const errors = [];
  // Phone A: first phone, sets up the Sheet.
  const a = await newPhone(errors);
  await a.waitForSelector("text=Welcome to Doctracker");
  await a.click("text=Start with example locations");
  await a.waitForSelector("#status:has-text('Local only')");
  await a.click("#nav button[data-tab=more]");
  await a.click("text=Backup & restore");
  await a.click("text=Show the script");
  const script = await a.inputValue("textarea.mono");
  assert.match(script, /var KEY = '[0-9a-f]{36}';/, "the copied script carries this phone's key");
  sheet = deploy(script); // what the doctor pastes into Apps Script
  await a.fill(".field:has-text('Web app link') input", WEB_APP);
  await a.click("button:has-text('Connect')");
  await a.waitForSelector("h3:has-text('Google Sheet') .badge:has-text('on')");
  await a.waitForSelector("#status:has-text('Synced')");
  assert.equal(sheetRows(sheet, "locations").length > 0, true, "existing records were sent");

  // An entry on A reaches the Sheet by itself, with no tap.
  await quickSession(a, "Village OPD 1", 3);
  await a.waitForFunction(() => document.querySelector("#status").textContent.includes("Synced"));
  await a.waitForTimeout(3500);
  assert.equal(sheetRows(sheet, "sessions").length, 1);

  // Phone B joins with the connect code and gets everything.
  await a.click("#nav button[data-tab=more]");
  await a.click("text=Backup & restore");
  await a.click("button:has-text('Connect code')");
  const code = await a.inputValue("textarea.mono");
  assert.match(code, /^DT1:/);

  const b = await newPhone(errors);
  await b.waitForSelector("text=Welcome to Doctracker");
  await b.evaluate(() => (location.hash = "#backup"));
  await b.waitForSelector("h1:has-text('Backup & restore')");
  await b.fill(".field:has-text('Connect code') textarea", code);
  await b.click("button:has-text('Join')");
  await b.waitForSelector("h3:has-text('Google Sheet') .badge:has-text('on')");
  assert.match(await b.textContent("main"), /1 sessions/);

  // An entry on B reaches A.
  await quickSession(b, "Village OPD 2", 2);
  await b.waitForTimeout(3500);
  assert.equal(sheetRows(sheet, "sessions").length, 2);
  await a.click("#nav button[data-tab=more]");
  await a.click("text=Backup & restore");
  await a.click("button:has-text('Sync now')");
  await a.waitForSelector("main:has-text('2 sessions')");

  assert.deepEqual(errors, []);
});
