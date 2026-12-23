// Browser test: phone-width layouts never scroll sideways. The From / To date row on
// Sessions and Reports used to push the page wider than the screen between ~421 and
// ~590 px (two date boxes, each with its formatted date beside it), and the backup
// file pickers did below ~370 px.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { serve } from "../../scripts/serve.js";

const PORT = 8769;
let server, browser;

function chromiumPath() {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  const base = process.env.PLAYWRIGHT_BROWSERS_PATH || "/opt/pw-browsers";
  const dir = existsSync(base) && readdirSync(base).find((d) => /^chromium-\d+$/.test(d));
  return dir ? join(base, dir, "chrome-linux", "chrome") : undefined;
}

before(async () => {
  server = await serve(PORT);
  browser = await chromium.launch({ executablePath: chromiumPath() });
});
after(async () => {
  await browser?.close();
  server?.close();
});

test("Sessions, Reports and Backup fit every phone width with no sideways scroll", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 860 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`http://localhost:${PORT}/`);
  await page.evaluate(() => localStorage.setItem("dt_mode", "demo"));
  await page.reload();
  await page.waitForSelector("#main");
  const problems = [];
  for (const [screen, ready] of [["sessions", ".date-wrap"], ["reports", ".date-wrap"], ["backup", "input[type=file]"]]) {
    await page.evaluate((s) => (location.hash = "#" + s), screen);
    await page.waitForSelector(ready);
    for (let w = 320; w <= 760; w += 10) {
      await page.setViewportSize({ width: w, height: 860 });
      const r = await page.evaluate(() => {
        const sideways = document.documentElement.scrollWidth - window.innerWidth;
        // Every date box and its formatted date stay inside their card.
        const outside = [...document.querySelectorAll(".date-wrap input, .date-wrap .dmy")].filter((el) => el.getBoundingClientRect().right > el.closest(".card").getBoundingClientRect().right + 0.5).length;
        return { sideways, outside };
      });
      if (r.sideways > 0 || r.outside) problems.push(`${screen} @${w}px: ${r.sideways}px sideways, ${r.outside} outside the card`);
    }
  }
  assert.deepEqual(problems, []);
  assert.deepEqual(errors, []);
  await page.close();
});
