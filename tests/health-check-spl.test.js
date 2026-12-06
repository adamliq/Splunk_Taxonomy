// Regression tests for the health checks' SPL: every check has a query, a query written as a template says so
// (in the data, the table, the details panel and the CSV export), and the SPL library file matches the app.
//
// Run from the repository root:   node --test tests/health-check-spl.test.js
// Needs Node 18+ and the `playwright` package with Chromium (npm i -D playwright && npx playwright install chromium).
// The app is the standalone index.html, loaded straight from disk. To test another copy on disk instead:
//   LATCH_URL=file:///path/to/copy.html node --test tests/health-check-spl.test.js
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL, fileURLToPath } = require("node:url");
const { chromium } = require("playwright");
const library = require("../tools/build-spl-library.js");

const LOCAL_APP = path.resolve(__dirname, "..", "index.html");
const APP = process.env.LATCH_URL || pathToFileURL(LOCAL_APP).href;
// The data tests read the same copy the browser loads when that copy is a file; a deployed copy is checked in the browser only.
const APP_FILE = APP.startsWith("file:") ? fileURLToPath(APP) : LOCAL_APP;
const html = fs.readFileSync(APP_FILE, "utf8");
const checks = library.healthChecks(html).map(node => node.fields || {});
const generated = checks.filter(fields => library.provenance(fields) === library.GENERATED);
const atLimit = checks.filter(fields => library.provenance(fields) === library.AT_LIMIT);
const ids = list => list.map(fields => fields["Test ID"]);

// 144 checks had no SPL and were given a template. Lower this when a template is replaced by a tested query
// (and the check's "Definition: SPL Provenance" and "Definition: SPL Basis" fields are removed with it).
const GENERATED_TEMPLATES = 144;

let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

async function openHealthChecks() {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(APP + "#health-checks");
  await page.waitForFunction(() => typeof setActivePage === "function" && document.querySelector("#healthTableBody .row-view-spl"));
  return { context, page, errors };
}

async function openPanel(page, testId) {
  await page.fill("#healthTableSearch", testId);
  await page.locator(`#healthTableBody [data-health-panel="${testId}"]`).click();
  await page.waitForFunction(() => document.getElementById("healthCheckPanel").open);
}

/** What is wrong with a query's syntax, as far as that can be told without running it. */
function syntaxProblems(spl) {
  const problems = [];
  if (/[\r\n\t]/.test(spl)) problems.push("is not on one line");
  if (spl !== spl.trim() || / {2}/.test(spl)) problems.push("has stray spaces");
  if (/undefined|\[object |NaN/.test(spl)) problems.push("holds a templating slip");
  let inQuote = false;
  let round = 0;
  let square = 0;
  for (let i = 0; i < spl.length; i++) {
    const c = spl[i];
    if (inQuote) {
      if (c === "\\") i++;
      else if (c === '"') inQuote = false;
    } else if (c === '"') inQuote = true;
    else if (c === "(") round++;
    else if (c === ")") round--;
    else if (c === "[") square++;
    else if (c === "]") square--;
    if (round < 0 || square < 0) { problems.push("closes a bracket it did not open"); break; }
  }
  if (inQuote) problems.push("has an unclosed quote");
  if (round > 0) problems.push("has an unclosed (");
  if (square > 0) problems.push("has an unclosed [");
  const unquoted = spl.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  if (/\|\s*(\||\]|$)/.test(unquoted)) problems.push("has an empty command");
  if (/\[\s*(?![\s|]|search\b|stats\b)/.test(unquoted)) problems.push("has a subsearch that does not start with a command");
  return problems;
}

test("every health check has an SPL query, stored on one line", () => {
  assert.ok(checks.length > 0, "index.html holds health checks");
  assert.deepEqual(ids(checks.filter(fields => !String(fields[library.SPL] ?? "").trim())), [], "checks without SPL");
  assert.deepEqual(ids(checks.filter(fields => /[\r\n]/.test(String(fields[library.SPL])))), [], "queries that span lines");
  assert.equal(new Set(ids(checks)).size, checks.length, "Test IDs are unique");
});

test("a generated template says so, says what it measures and is well formed", () => {
  assert.equal(generated.length, GENERATED_TEMPLATES, "checks marked as generated templates");
  const values = new Set(checks.map(fields => fields["Definition: SPL Provenance"]).filter(Boolean));
  assert.deepEqual([...values], ["Generated template"], "the only provenance recorded in the data");
  for (const fields of generated) {
    const id = fields["Test ID"];
    const basis = String(fields["Definition: SPL Basis"] ?? "");
    assert.ok(basis.length >= 30 && basis.endsWith("."), `${id}: the basis is a sentence`);
    assert.ok(String(fields["Definition: Lookback Window"] ?? "").trim(), `${id}: has a lookback window`);
    assert.deepEqual(syntaxProblems(fields[library.SPL]), [], `${id}: ${fields[library.SPL]}`);
  }
  const strayBasis = checks.filter(fields => fields["Definition: SPL Basis"] && library.provenance(fields) !== library.GENERATED);
  assert.deepEqual(ids(strayBasis), [], "only generated templates carry a basis");
});

test("the syntax check catches the slips it is there for", () => {
  assert.deepEqual(syntaxProblems('index=<index> | stats count by host | where count>0'), []);
  assert.deepEqual(syntaxProblems('| tstats count where index=a by host | join type=left host [ | inputlookup x | fields host ] | where isnull(count)'), []);
  assert.deepEqual(syntaxProblems(String.raw`index=a | rex "reply=(?<reply>\d+)" | stats count(eval(match(_raw,"(?i)unauthori[sz]ed|\b401\b"))) as n`), []);
  assert.ok(syntaxProblems('index=a | stats count(eval(x="a)) as n').length > 0, "unclosed quote");
  assert.ok(syntaxProblems("index=a | stats count(eval(x=1) as n").length > 0, "unclosed bracket");
  assert.ok(syntaxProblems("index=a | join host [ inputlookup x ]").length > 0, "subsearch without a command");
  assert.ok(syntaxProblems("index=a | | stats count").length > 0, "empty command");
  assert.ok(syntaxProblems("index=a | stats count |").length > 0, "trailing pipe");
});

test("the table and the details panel say which queries are generated templates", async () => {
  const { context, page, errors } = await openHealthChecks();
  const shown = await page.evaluate(() => ({
    stat: document.getElementById("healthGeneratedSplCount").textContent,
    badges: [...document.querySelectorAll("#healthTableBody .health-spl-generated")].map(badge => badge.closest("tr").querySelector("[data-health-panel]").dataset.healthPanel),
    marked: healthCheckTableData.filter(row => row["SPL Provenance"] === "Generated template").map(row => row["Test ID"]),
  }));
  assert.equal(shown.stat, String(generated.length), "the count above the table");
  assert.deepEqual(shown.marked.sort(), ids(generated).sort(), "rows the app treats as generated");
  assert.deepEqual(shown.badges.sort(), ids(generated).sort(), "rows with a Generated template badge");

  const sample = generated[0];
  await openPanel(page, sample["Test ID"]);
  const note = await page.locator('#healthPanelBody [data-spl-note="generated"]').innerText();
  assert.match(note, /^Generated template\./);
  assert.ok(note.includes(sample["Definition: SPL Basis"]), "the note gives the basis");
  assert.match(note, /has not been run on a Splunk deployment/);
  assert.equal(await page.locator("#healthPanelBody .side-panel-code-block").innerText(), sample[library.SPL], "the panel shows the query");
  assert.match(await page.locator("#healthPanelBody").innerText(), new RegExp(`Lookback window\\s+${sample["Definition: Lookback Window"]}`, "i"));
  await page.keyboard.press("Escape");

  // A query that came with the catalogue and is not at the import limit carries no note.
  const plain = checks.find(fields => library.provenance(fields) === library.SUPPLIED);
  await openPanel(page, plain["Test ID"]);
  assert.equal(await page.locator("#healthPanelBody [data-spl-note]").count(), 0, `${plain["Test ID"]} has no provenance note`);
  assert.deepEqual(errors, []);
  await context.close();
});

test("a query stored at the 300-character import limit is flagged as possibly cut short", async () => {
  const { context, page, errors } = await openHealthChecks();
  const flagged = await page.evaluate(() => healthCheckTableData.filter(row => row["_splAtImportLimit"]).map(row => row["Test ID"]));
  assert.ok(atLimit.length > 0, "the catalogue holds queries at the limit");
  assert.deepEqual(flagged.sort(), ids(atLimit).sort(), "the app and the library builder flag the same checks");
  await openPanel(page, atLimit[0]["Test ID"]);
  assert.match(await page.locator('#healthPanelBody [data-spl-note="import-limit"]').innerText(), /300-character limit.*may be missing/);
  assert.equal(await page.locator('#healthPanelBody [data-spl-note="generated"]').count(), 0);
  assert.deepEqual(errors, []);
  await context.close();
});

test("the CSV export says where each query came from", async () => {
  const { context, page, errors } = await openHealthChecks();
  const [download] = await Promise.all([page.waitForEvent("download"), page.click("#exportHealthTable")]);
  const csv = fs.readFileSync(await download.path(), "utf8").replace(/^﻿/, "");
  assert.match(csv.split("\r\n")[0], /,SPL Provenance,SPL Basis$/, "the header ends with the provenance columns");
  assert.equal(csv.split("Generated template").length - 1, generated.length, "one provenance value for each generated template");
  assert.equal(csv.split("Stored at the 300-character import limit").length - 1, atLimit.length, "one provenance value for each query at the limit");
  assert.deepEqual(errors, []);
  await context.close();
});

test("the SPL library file is in step with the app", () => {
  const built = library.build(html);
  const onDisk = fs.readFileSync(library.LIBRARY, "utf8");
  assert.ok(onDisk === built, "LATCH_Splunk_Health_Check_SPL_Library.txt is out of date: run node tools/build-spl-library.js");
  const listed = [...built.matchAll(/^TEST ID: (.+)$/gm)].map(match => match[1]);
  assert.deepEqual(listed.slice().sort(), ids(checks).sort(), "every check is listed once");
  assert.match(built, new RegExp(`^Health checks: ${checks.length}$`, "m"));
  assert.match(built, new RegExp(`^Generated SPL templates: ${generated.length}$`, "m"));
  assert.match(built, new RegExp(`^  of which stored at the 300-character import limit: ${atLimit.length}$`, "m"));
  assert.equal(built.split("\nSPL PROVENANCE: GENERATED-TEMPLATE\nBASIS: ").length - 1, generated.length, "each generated template is followed by its basis");
});

test("the library lays a generated template out one command per line", () => {
  const spl = '| tstats count where index=a by host | join type=left host [ search index=b | stats count by host ] | eval note="a | b" | where isnull(count)';
  assert.equal(library.onePerLine(spl), [
    "| tstats count where index=a by host",
    "| join type=left host [ search index=b | stats count by host ]",
    '| eval note="a | b"',
    "| where isnull(count)",
  ].join("\n"));
  assert.equal(library.onePerLine('index=a | eval x="unclosed | y'), 'index=a | eval x="unclosed | y', "an unbalanced query is left as it is");
  for (const fields of generated) {
    assert.equal(library.onePerLine(fields[library.SPL]).replace(/\n\|/g, " |"), fields[library.SPL], `${fields["Test ID"]}: the layout changes line breaks only`);
  }
});
