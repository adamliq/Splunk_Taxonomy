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

/** The top-level commands of a query: pipes inside quotes and subsearches do not split it. */
function commands(spl) {
  const parts = [""];
  let inQuote = false;
  let depth = 0;
  for (let i = 0; i < spl.length; i++) {
    const c = spl[i];
    if (inQuote) {
      if (c === "\\") { parts[parts.length - 1] += c + (spl[++i] ?? ""); continue; }
      if (c === '"') inQuote = false;
    } else if (c === '"') inQuote = true;
    else if (c === "[") depth++;
    else if (c === "]") depth--;
    else if (c === "|" && depth === 0) { parts.push(""); continue; }
    parts[parts.length - 1] += c;
  }
  return parts.map(part => part.trim());
}

/**
 * How a query still returns a row when it finds no data, or "" when nothing in it guarantees one.
 * A stats without BY returns a row for certain only when it counts; a stats with BY returns nothing.
 */
function rowWhenNoData(spl) {
  if (/\| appendpipe \[ stats count \| where count=0\b/.test(spl)) return "appends a row when there are none";
  const parts = commands(spl);
  if (parts[0] === "" && /^(inputlookup|rest)\b/.test(parts[1] ?? "")) return "starts from an inventory";
  const last = parts.filter(part => /^(stats|tstats)\b/.test(part)).pop();
  if (last && !/\bby\b/i.test(last) && /^t?stats (.* )?count( as \w+)?( |$)/.test(last)) return "counts without BY";
  return "";
}

/**
 * Whether a base search can only match events of logs it names: every alternative has a source or a sourcetype.
 * OR binds tighter than the implied AND, so "a b OR c" is a AND (b OR c).
 */
function namesItsLog(search) {
  const tokens = [];
  let token = "";
  let inQuote = false;
  let depth = 0;
  for (const c of search + " ") {
    if (inQuote) inQuote = c !== '"';
    else if (c === '"') inQuote = true;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === " " && depth === 0) { if (token) tokens.push(token); token = ""; continue; }
    token += c;
  }
  const names = (term, i) => tokens[i - 1] !== "NOT" && (term.startsWith("(") ? namesItsLog(term.slice(1, -1)) : /^(source|sourcetype)=/.test(term));
  const alternatives = [];
  tokens.forEach((term, i) => {
    if (term === "OR" || term === "AND" || term === "NOT") return;
    if (tokens[i - 1] === "OR") alternatives[alternatives.length - 1].push(names(term, i));
    else alternatives.push([names(term, i)]);
  });
  return alternatives.some(group => group.every(Boolean));
}

/** The HTTP status codes a regular expression names, with classes such as 40[13] spelled out. */
function statusCodesNamed(pattern) {
  const codes = new Set();
  for (const [, first, second, third] of pattern.matchAll(/(?<![\d\]])([45])(\d|\[\d+\])(\d|\[\d+\])(?![\d\]])/g)) {
    const digits = part => part.replace(/[[\]]/g, "").split("");
    for (const b of digits(second)) for (const c of digits(third)) codes.add(first + b + c);
  }
  return [...codes];
}

// Add-on log lines carry numbers that are not status codes: milliseconds, a process ID, a line number, a count.
// The layout is the one Splunk's own documentation shows for a Python add-on log.
const healthyLogLines = code => [
  `2020-06-03 18:36:12,${code}+0000 INFO pid=6580 tid=MainThread file=threatlist.py:download_taxii:361 | status=200 done`,
  `2020-06-03 18:36:12,461+0000 INFO pid=${code} tid=MainThread file=threatlist.py:download_taxii:${code} | Collected ${code} events`,
];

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

test("a template that says no evidence also fails returns a row when it finds no data", () => {
  assert.equal(rowWhenNoData('index=a | stats count as events max(_time) as last | where events=0'), "counts without BY");
  assert.equal(rowWhenNoData("| tstats count where index=a | where count=0"), "counts without BY");
  assert.equal(rowWhenNoData("index=a | stats max(_time) as last | where isnull(last)"), "", "a stats that does not count may return no row");
  assert.equal(rowWhenNoData("index=a | stats count by host | where count=0"), "", "a stats with BY returns nothing");
  assert.equal(rowWhenNoData('index=a | stats sum(eval(if(x=1,count,0))) as n | where isnull(n)'), "", "a count field inside eval is not a count");
  assert.equal(rowWhenNoData('index=a | stats count by host | appendpipe [ stats count | where count=0 | eval host="none" ] | where count=0'), "appends a row when there are none");
  assert.equal(rowWhenNoData("| inputlookup hosts | join type=left host [ search index=a | stats count by host ] | where isnull(count)"), "starts from an inventory");
  const claims = generated.filter(fields => /\balso fails\b/.test(fields["Definition: SPL Basis"]));
  assert.ok(claims.length >= 40, "templates whose basis says that no evidence also fails");
  assert.deepEqual(ids(claims.filter(fields => !rowWhenNoData(fields[library.SPL]))), [], "templates that would return nothing, and so pass, when there is no data");
});

test("a template counts a status code only where it is one", () => {
  assert.deepEqual(statusCodesNamed(String.raw`timed? ?out|\b50[234]\b|AADSTS\d+|0x80070005`), ["502", "503", "504"]);
  assert.deepEqual(statusCodesNamed(String.raw`(?:status|code)\W{1,4}40[13]\b|\b429\W{1,4}client error`), ["401", "403", "429"]);
  let patterns = 0;
  for (const fields of generated) {
    for (const [, source] of fields[library.SPL].matchAll(/match\(_raw,"((?:[^"\\]|\\.)*)"\)/g)) {
      const codes = statusCodesNamed(source);
      if (!codes.length) continue;
      patterns++;
      const pattern = new RegExp(source.replace(/^\(\?i\)/, ""), "i");
      for (const code of codes) {
        const counted = healthyLogLines(code).filter(line => pattern.test(line));
        assert.deepEqual(counted, [], `${fields["Test ID"]}: counts a healthy log line as a ${code} error`);
        assert.ok(pattern.test(`2020-06-03 18:36:12,461+0000 ERROR pid=6580 tid=MainThread file=client.py:request:88 | status_code=${code}`), `${fields["Test ID"]}: finds status_code=${code}`);
      }
    }
  }
  assert.ok(patterns >= 20, "templates that look for a status code in a log line");
});

test("an error pattern does not count a healthy log line", () => {
  // What an add-on or a Windows collector writes when all is well, in words that also turn up in errors.
  const healthy = [
    String.raw`User CORP\svc_wec authenticated successfully using Kerberos authentication`,
    "2020-06-03 18:36:12,461+0000 INFO pid=6580 tid=MainThread file=client.py:get:88 | Successfully obtained access token, expires_in=3600",
    "2020-06-03 18:36:12,461+0000 INFO pid=6580 tid=MainThread file=client.py:get:88 | Request url=https://api.example.com/v1/items timeout=120 verify=True",
    "2020-06-03 18:36:12,461+0000 INFO pid=6580 tid=MainThread file=input.py:run:60 | Collected 250 events, throttled=0",
    "2020-06-03 18:36:12,461+0000 INFO pid=6580 tid=MainThread file=client.py:get:90 | X-RateLimit-Remaining: 4990, X-RateLimit-Limit: 5000",
  ];
  let patterns = 0;
  let timeouts = 0;
  for (const fields of generated) {
    for (const [, source] of fields[library.SPL].matchAll(/match\(_raw,"((?:[^"\\]|\\.)*)"\)/g)) {
      patterns++;
      const pattern = new RegExp(source.replace(/^\(\?i\)/, ""), "i");
      assert.deepEqual(healthy.filter(line => pattern.test(line)), [], `${fields["Test ID"]}: counts a healthy line as an error`);
      if (!source.includes("time-?out")) continue;
      timeouts++;
      assert.match("HTTPSConnectionPool(host='api.example.com', port=443): Read timed out. (read timeout=30)", pattern, `${fields["Test ID"]}: finds a read that timed out`);
      assert.match("requests.exceptions.ConnectTimeout: HTTPSConnectionPool(host='api.example.com', port=443)", pattern, `${fields["Test ID"]}: finds a time-out named as an exception`);
    }
  }
  assert.ok(patterns >= 30, "error patterns in the generated templates");
  assert.ok(timeouts >= 6, "patterns that look for a time-out");
});

test("a baseline template compares the last hour with the same hour on earlier days", () => {
  const baselines = generated.filter(fields => /\bbaseline=/.test(fields[library.SPL]));
  assert.ok(baselines.length >= 5, "templates that compare a volume with a baseline");
  for (const fields of baselines) {
    const id = fields["Test ID"];
    const spl = fields[library.SPL];
    assert.ok(spl.includes("| where hours_back%24=1 |"), `${id}: keeps only the same hour of the day`);
    // Whole hours back from the time of the search. A window snapped to the user's local hour (@h) does not line up
    // with the hourly bins in a time zone that is offset by half an hour, and the last hour then holds 30 minutes.
    assert.ok(spl.includes("| eval hours_back=floor((now()-_time)/3600) |"), `${id}: counts the hours back from the time of the search`);
    assert.doesNotMatch(spl, /@h\b/, `${id}: does not snap its window to the local hour`);
    assert.ok(spl.includes("baseline=prior/prior_days"), `${id}: averages over the days that have events, not a fixed number of hours`);
    assert.match(fields["Definition: SPL Basis"], /same hour of the day/, `${id}: the basis says what it compares with`);
  }
});

test("a template that fails on nothing found returns a row when the search finds no events", () => {
  const last = (spl, command) => commands(spl).filter(part => command.test(part)).pop() ?? "";
  // The last aggregation has no BY and the query fails on a zero or a missing value: only a plain count makes that row certain.
  const looksForNothing = generated.filter(fields => {
    const aggregation = last(fields[library.SPL], /^(stats|tstats)\b/);
    return aggregation && !/\bby\b/i.test(aggregation) && /\b\w+=0\b|isnull\(/.test(last(fields[library.SPL], /^where\b/));
  });
  assert.ok(looksForNothing.length >= 40, "templates that fail when an aggregation without BY finds nothing");
  assert.deepEqual(ids(looksForNothing.filter(fields => !rowWhenNoData(fields[library.SPL]))), [], "templates whose aggregation may return no row at all");
});

test("a template fails at a strict limit, not only past it", () => {
  // "Lag < 15 min" passes below 15, so 15 itself fails: the query must compare with >=. "Parse rate > 99%" fails at 99.
  const UNMEASURED = ["TC-EP-003"]; // states a rate, but can only count error lines against a number you set
  let limits = 0;
  for (const fields of generated) {
    const id = fields["Test ID"];
    const stated = String(fields["Pass Criteria"]).match(/([<>]) ?(\d+(?:\.\d+)?)/) ?? String(fields["Test Description"]).match(/([<>]) ?(\d+(?:\.\d+)?) ?min\b/);
    if (!stated || UNMEASURED.includes(id)) continue;
    limits++;
    const failsAt = (stated[1] === "<" ? ">=" : "<=") + stated[2];
    assert.ok(commands(fields[library.SPL]).some(part => /^where\b/.test(part) && part.replace(/\s/g, "").includes(failsAt)), `${id}: "${stated[0]}" needs a where with ${failsAt}`);
  }
  assert.ok(limits >= 15, "templates whose pass criterion or description states a strict limit");
  // A limit in days must not be rounded to whole days first: that moves it by up to half a day.
  assert.deepEqual(ids(generated.filter(fields => /\/86400,\s*0\)/.test(fields[library.SPL]))), [], "templates that round days before they compare");
});

test("a template that counts intervals lines them up with its search window", () => {
  // Left on the quarter hour, an hour that starts between two of them covers five intervals, not four.
  const binned = generated.filter(fields => /\| bin _time\b/.test(fields[library.SPL]));
  assert.ok(binned.length >= 2, "templates that count intervals");
  for (const fields of binned) assert.match(fields[library.SPL], /\| bin _time span=\d+m aligntime=earliest \|/, `${fields["Test ID"]}: the intervals start where the window starts`);
});

test("a search of Splunk's own logs names the log it reads", () => {
  assert.equal(namesItsLog("index=_internal sourcetype=splunkd component=TcpInputProc (ssl OR tls) earliest=-1h"), true);
  assert.equal(namesItsLog('index=_internal ((source=*metrics.log group=tcpin_connections) OR (sourcetype=splunkd_access "/phonehome/")) earliest=-24h'), true);
  assert.equal(namesItsLog("index=_internal host=h (sourcetype=dbx* OR (sourcetype=splunkd component=ExecProcessor db_connect))"), true);
  assert.equal(namesItsLog('index=_internal (source="*identity_manager*" OR identity_manager) earliest=-1h'), false, "one alternative is a bare term");
  assert.equal(namesItsLog("index=_internal identity_manager earliest=-1h"), false, "no source at all");
  assert.equal(namesItsLog("index=_internal NOT sourcetype=splunkd traceback"), false, "an excluded sourcetype names nothing");
  // A bare term in _internal also finds the text of the search itself, which the indexers write to remote_searches.log.
  const internal = generated.filter(fields => /^index=_internal\b/.test(fields[library.SPL]));
  assert.ok(internal.length >= 30, "templates that search _internal");
  assert.deepEqual(ids(internal.filter(fields => !namesItsLog(commands(fields[library.SPL])[0]))), [], "templates that could match their own search text");
});

test("a stub that was given a template says so in its notes", () => {
  const nodes = library.healthChecks(html).filter(node => library.provenance(node.fields || {}) === library.GENERATED);
  const stubs = nodes.filter(node => /^Stub entry\b/.test(node.notes || ""));
  assert.ok(stubs.length > 0, "the catalogue holds stub entries with a generated template");
  assert.deepEqual(stubs.filter(node => !/A generated SPL template and a lookback window were added later/.test(node.notes)).map(node => node.fields["Test ID"]), [],
    "stub notes that still say only the name, input type, category and description are populated");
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

test("the search finds checks by where their query came from", async () => {
  const { context, page, errors } = await openHealthChecks();
  const visible = async text => {
    await page.fill("#healthTableSearch", text);
    await page.waitForTimeout(400);
    return Number(await page.locator("#healthVisibleCount").innerText());
  };
  assert.equal(await visible("generated template"), generated.length, "searching for generated template lists the templates");
  assert.equal(await visible("import limit"), atLimit.length, "searching for import limit lists the queries that may be cut short");
  assert.match(await page.locator("#healthGeneratedSplCount").locator("xpath=..").innerText(), /search .generated template. to list them/);
  assert.deepEqual(errors, []);
  await context.close();
});

test("showing the SPL column gives the query room without squeezing the other columns", async () => {
  const { context, page, errors } = await openHealthChecks();
  const widths = () => page.evaluate(() => {
    const table = document.querySelector("#healthChecksPage .health-table");
    const shell = table.closest(".pattern-table-shell");
    const columns = {};
    for (const th of table.querySelectorAll("thead th")) if (th.offsetParent) columns[th.textContent.trim()] = Math.round(th.getBoundingClientRect().width);
    return { columns, sideways: shell.scrollWidth - shell.clientWidth, pageSideways: document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth };
  });
  const showSpl = async () => {
    await page.click("#healthColumnPicker > summary");
    await page.locator('#healthColumnPicker input[value="SPL Query / Definition"]').check();
    await page.keyboard.press("Escape");
  };
  // The narrowest desktop layout: the default columns still fit without scrolling.
  await page.setViewportSize({ width: 901, height: 800 });
  assert.equal((await widths()).sideways, 0, "the default columns do not scroll sideways at 901px");
  await page.setViewportSize({ width: 1024, height: 768 });
  await showSpl();
  const narrow = await widths();
  const { "SPL query / definition": splNarrow, "Test ID": idNarrow, ...othersNarrow } = narrow.columns;
  assert.ok(splNarrow >= 300, `the SPL column is ${splNarrow}px wide at 1024px`);
  assert.ok(Math.min(...Object.values(othersNarrow)) >= 88, `no other column is under 88px at 1024px: ${JSON.stringify(othersNarrow)}`);
  assert.ok(narrow.sideways > 0, "the table scrolls sideways rather than squeeze its columns");
  assert.equal(narrow.pageSideways, 0, "the page itself does not scroll sideways");
  await page.setViewportSize({ width: 1440, height: 900 });
  const wide = await widths();
  assert.equal(wide.sideways, 0, "seven columns fit at 1440px");
  assert.ok(wide.columns["SPL query / definition"] >= 3 * wide.columns["Priority"], "the query gets about three times the room of another column");
  // All columns: the full-width table takes over and the floor is dropped.
  await page.click("#healthColumnPicker > summary");
  await page.click("#healthColumnPicker .column-picker-all");
  assert.equal(await page.evaluate(() => document.querySelector("#healthChecksPage .health-table").style.minWidth), "");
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
