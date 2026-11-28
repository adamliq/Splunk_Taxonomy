// UI regression tests for LATCH's menus, buttons and other controls.
//
// Run from the repository root:   node --test tests/ui-controls.test.js
// Needs Node 18+ and the `playwright` package with Chromium (npm i -D playwright && npx playwright install chromium).
// The app is the standalone index.html, loaded straight from disk. To test a deployed copy instead:
//   LATCH_URL=https://adamliq.github.io/Splunk_Taxonomy/index.html node --test tests/ui-controls.test.js
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");

const APP = process.env.LATCH_URL || pathToFileURL(path.resolve(__dirname, "..", "index.html")).href;
let browser;

before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

async function openApp(hash = "", viewport = { width: 1440, height: 900 }) {
  const context = await browser.newContext({ viewport, acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(APP + hash);
  await page.waitForFunction(() => typeof setActivePage === "function" && document.querySelector(".app-sidebar .page-tab"));
  return { context, page, errors };
}

const breadcrumb = page => page.locator("#appBreadcrumb").innerText().then(t => t.replace(/\s+/g, " ").trim());

test("export buttons restore their label and export once on a double-click", async () => {
  const { context, page, errors } = await openApp("#health-checks");
  const label = await page.textContent("#exportHealthTable");
  let downloads = 0;
  page.on("download", () => { downloads += 1; });
  await page.dblclick("#exportHealthTable");
  await page.waitForTimeout(200);
  assert.equal(await page.textContent("#exportHealthTable"), "Exported");
  assert.equal(downloads, 1, "a double-click must export once");
  await page.waitForTimeout(1500);
  assert.equal(await page.textContent("#exportHealthTable"), label, "label is restored after the confirmation");
  assert.deepEqual(errors, []);
  await context.close();
});

test("Copy SPL reports a blocked clipboard and selects the query", async () => {
  const { context, page } = await openApp("#health-checks");
  await page.fill("#healthTableSearch", "TC-SYM-001");
  await page.evaluate(() => { navigator.clipboard.writeText = () => Promise.reject(new Error("denied")); });
  await page.locator("#healthTableBody .row-view-spl").first().click();
  await page.click("[data-copy-spl]");
  await page.waitForTimeout(150);
  assert.match(await page.textContent("[data-copy-spl]"), /Copy failed/);
  assert.ok((await page.evaluate(() => getSelection().toString().length)) > 0, "query text is selected for manual copy");
  await context.close();
});

test("double-clicking View SPL leaves the details panel open; rows without SPL say Details", async () => {
  const { context, page } = await openApp("#health-checks");
  const isOpen = () => page.evaluate(() => document.getElementById("healthCheckPanel").open);
  await page.locator("#healthTableBody .row-view-spl").first().dblclick();
  await page.waitForTimeout(500);
  assert.equal(await isOpen(), true);
  await page.keyboard.press("Escape");
  assert.equal(await isOpen(), false);
  const labels = await page.evaluate(() => [...document.querySelectorAll("#healthTableBody .row-view-spl")].map(button => {
    const row = healthCheckTableData.find(r => r["Test ID"] === button.dataset.healthPanel);
    return [button.textContent, String(row["SPL Query / Definition"] || "").trim() !== ""];
  }));
  for (const [text, hasSpl] of labels) assert.equal(text, hasSpl ? "View SPL" : "Details");
  await context.close();
});

test("Clear filters also clears a record link from the address", async () => {
  const { context, page } = await openApp("#health-checks?test=TC-SYM-001");
  await page.click("#resetHealthTable");
  assert.equal(await page.evaluate(() => location.hash), "#health-checks");
  await context.close();
});

test("menu items are links with real addresses and no label is clipped", async () => {
  const { context, page } = await openApp();
  const items = await page.evaluate(() => [...document.querySelectorAll(".app-sidebar .page-tab")].map(el => ({
    tag: el.tagName, href: el.getAttribute("href"), label: el.textContent.trim()
  })));
  assert.equal(items.length, 34);
  for (const item of items) {
    assert.equal(item.tag, "A", `${item.label} should be a link`);
    assert.match(item.href, /^#[a-z]/, `${item.label} needs a page address`);
  }
  for (const group of await page.locator(".side-group-trigger").all()) {
    await group.click();
    const clipped = await page.evaluate(() => [...document.querySelectorAll(".app-sidebar .page-tab")]
      .filter(el => el.offsetHeight && el.scrollWidth > el.clientWidth + 1).map(el => el.textContent.trim()));
    assert.deepEqual(clipped, []);
  }
  await context.close();
});

test("Ctrl+click on a menu link opens the page in a new tab and leaves this one", async () => {
  const { context, page } = await openApp();
  await page.locator(".side-group-trigger", { hasText: "Calculators" }).click();
  const [newPage] = await Promise.all([context.waitForEvent("page"), page.click("#showSizingPage", { modifiers: ["Control"] })]);
  await newPage.waitForFunction(() => document.getElementById("appBreadcrumb")?.textContent.includes("Index sizing"));
  assert.equal(await breadcrumb(page), "Home");
  await context.close();
});

test("Reference articles crumb returns from an article to the list", async () => {
  const { context, page } = await openApp("#reference");
  await page.evaluate(() => showReferenceDetail("eccs"));
  await page.click('#appBreadcrumb a[data-breadcrumb-go="reference"]');
  assert.equal(await breadcrumb(page), "Home › Framework & methods › Reference articles");
  await context.close();
});

test("deployment type is one Tab stop and switches with arrow keys", async () => {
  const { context, page } = await openApp("#sizing-calculator");
  const state = () => page.evaluate(() => ["sizingDeployOnPrem", "sizingDeployCloud"].map(id => {
    const el = document.getElementById(id);
    return `${el.getAttribute("aria-checked")}/${el.tabIndex}`;
  }).join(" "));
  assert.equal(await state(), "true/0 false/-1");
  await page.focus("#sizingDeployOnPrem");
  await page.keyboard.press("ArrowRight");
  assert.equal(await state(), "false/-1 true/0");
  assert.equal(await page.evaluate(() => document.activeElement.id), "sizingDeployCloud");
  await context.close();
});

test("header is sticky on normal screens and scrolls away on short ones", async () => {
  for (const [height, position, offset] of [[900, "sticky", "64px"], [420, "static", "0px"]]) {
    const { context, page } = await openApp("", { width: 800, height });
    const result = await page.evaluate(() => [getComputedStyle(document.querySelector("header.app-header")).position,
      getComputedStyle(document.documentElement).getPropertyValue("--app-header-h").trim()]);
    assert.deepEqual(result, [position, offset], `at ${height}px tall`);
    await context.close();
  }
});

test("every page opens without script errors", async () => {
  const { context, page, errors } = await openApp();
  const keys = await page.evaluate(() => GLOBAL_SEARCH_PAGES.map(p => p.key));
  for (const key of keys) {
    await page.evaluate(k => setActivePage(k), key);
    const shown = await page.evaluate(() => document.querySelectorAll(".page-view:not([hidden])").length);
    assert.equal(shown, 1, `${key} shows exactly one page`);
  }
  assert.deepEqual(errors, []);
  await context.close();
});

// A modal is open when its element is displayed and has size.
const modalShown = (page, id) => page.evaluate(id => {
  const el = document.getElementById(id);
  if (!el || el.hidden) return false;
  const style = getComputedStyle(el), box = el.getBoundingClientRect();
  return style.display !== "none" && style.visibility !== "hidden" && box.width > 0 && box.height > 0;
}, id);

test("modals stay open when their trigger is double-clicked", async () => {
  const cases = [
    { hash: "#metrics", trigger: "#metricsPage tr.metric-row", modal: "metricDetailModal" },
    { hash: "#splunk-api", trigger: "[data-endpoint]", modal: "apiRequestModal" },
    { hash: "#input-coverage", tabs: ["Amazon AWS based inputs", "Permissions"], trigger: "#awsPermissionsTableBody .perm-mark", modal: "awsPermissionDetailModal" },
    { hash: "#input-coverage", tabs: ["Microsoft cloud based inputs", "Schema"], trigger: "tr[data-name]", modal: "schemaFieldModal" }
  ];
  for (const c of cases) {
    const { context, page } = await openApp(c.hash);
    for (const tab of c.tabs || []) await page.locator(".page-view:not([hidden]) .page-subtab:visible", { hasText: tab }).first().click();
    const trigger = page.locator(c.trigger).locator("visible=true").first();
    await trigger.scrollIntoViewIfNeeded();
    await trigger.dblclick();
    await page.waitForTimeout(400);
    assert.equal(await modalShown(page, c.modal), true, `${c.modal} should stay open after a double-click`);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    assert.equal(await modalShown(page, c.modal), false, `${c.modal} closes with Escape`);
    await context.close();
  }
});

test("Copy recommendation confirms the copy and reports a failure", async () => {
  const { context, page, errors } = await openApp("#logging-pattern-advisor");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.click("#advisorForm button[type=submit]");
  const button = page.locator("#copyAdvisorSummary");
  await button.click();
  await page.waitForTimeout(200);
  assert.equal(await button.textContent(), "Copied");
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /^LP-/);
  await page.waitForTimeout(1600);
  await page.evaluate(() => {
    navigator.clipboard.writeText = () => new Promise((resolve, reject) => setTimeout(() => reject(new Error("denied")), 30));
    document.execCommand = () => false;
  });
  await button.click();
  await page.waitForTimeout(200);
  assert.equal(await button.textContent(), "Copy failed");
  assert.deepEqual(errors, []);
  await context.close();
});

test("REST API request Copy selects the request when copying fails", async () => {
  const { context, page } = await openApp("#splunk-api");
  await page.locator("[data-endpoint]").locator("visible=true").first().click();
  await page.evaluate(() => { navigator.clipboard.writeText = () => new Promise((resolve, reject) => setTimeout(() => reject(new Error("denied")), 30)); });
  await page.click("#apiReqCopy");
  await page.waitForTimeout(200);
  assert.match(await page.textContent("#apiReqCopy"), /Copy failed/);
  assert.equal(await page.evaluate(() => getSelection().toString()), await page.textContent("#apiReqCode"));
  await context.close();
});

test("input coverage names are not cut off", async () => {
  for (const width of [1440, 390]) {
    const { context, page } = await openApp("#input-coverage", { width, height: 900 });
    const clipped = await page.evaluate(() => [...document.querySelectorAll(".input-detail-trigger")]
      .filter(el => el.offsetParent && el.scrollWidth > el.clientWidth + 1).map(el => el.textContent.trim()));
    assert.deepEqual(clipped, [], `at ${width}px`);
    await context.close();
  }
});
