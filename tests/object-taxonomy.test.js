// Regression tests for the Splunk object taxonomy (SOT): the data rules its views rely on,
// the Exposure Analytics components and Asset and Risk Intelligence entry, and the Splunk version,
// version history and pointers (to other entries and to the LATCH taxonomy) that entries carry.
//
// Run from the repository root:   node --test tests/object-taxonomy.test.js
// Needs Node 18+ and the `playwright` package with Chromium (npm i -D playwright && npx playwright install chromium).
// The app is the standalone index.html, loaded straight from disk. To test a deployed copy instead:
//   LATCH_URL=https://adamliq.github.io/Splunk_Taxonomy/index.html node --test tests/object-taxonomy.test.js
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");

const APP = process.env.LATCH_URL || pathToFileURL(path.resolve(__dirname, "..", "index.html")).href;
const objectLink = (name, extra = "") => `#object-taxonomy?object=${encodeURIComponent(name)}${extra}`;
let browser;

before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

async function openApp(hash = "", viewport = { width: 1440, height: 900 }) {
  const context = await browser.newContext({ viewport, acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(APP + hash);
  await page.waitForFunction(() => typeof setActivePage === "function" && typeof SOT_OBJECTS !== "undefined" && document.querySelector("#sotTreeShell .tree-row"));
  return { context, page, errors };
}

const detailRow = (page, label) => page.locator("#sotTreeDetailPanel .sot-detail-row", { hasText: label });
// The row whose label is exactly this text ("Version history" is also part of a longer label).
const exactRow = (page, label) => page.locator("#sotTreeDetailPanel .sot-detail-row").filter({ has: page.locator(".label", { hasText: new RegExp(`^${label}$`) }) });
const attribute = (page, label) => page.locator("#sotTreeDetailPanel .attr-table tr").filter({ has: page.locator(".attr-label", { hasText: new RegExp(`^${label}$`) }) }).locator(".attr-value");
const heading = page => page.locator("#sotTreeDetailPanel h2").innerText();

test("object names and instance IDs are unique, and every object sits in the tree", async () => {
  const { context, page, errors } = await openApp("#object-taxonomy");
  const problems = await page.evaluate(() => {
    const repeated = values => [...new Set(values.filter((v, i) => values.indexOf(v) !== i))];
    const leaves = new Set(Object.values(SOT_TREE).flatMap(dom => Object.values(dom.classes).flatMap(cls => Object.keys(cls.subclasses))));
    return {
      repeatedNames: repeated(SOT_OBJECTS.map(o => o.name)),
      repeatedInstanceIds: repeated(SOT_OBJECTS.map(o => o.instanceId)),
      outsideTree: SOT_OBJECTS.filter(o => !leaves.has(sotLeafCode(o))).map(o => o.name),
    };
  });
  assert.deepEqual(problems, { repeatedNames: [], repeatedInstanceIds: [], outsideTree: [] });
  assert.deepEqual(errors, []);
  await context.close();
});

test("a component names an existing top-level parent and is coded under it", async () => {
  const { context, page } = await openApp("#object-taxonomy");
  const { count, ...problems } = await page.evaluate(() => {
    const components = SOT_OBJECTS.filter(o => o.parent);
    const codes = components.map(o => o.sotCode);
    return {
      count: components.length,
      unknownParent: components.filter(o => !SOT_OBJECTS.some(p => p.name === o.parent)).map(o => o.name),
      nested: components.filter(o => SOT_BY_NAME.get(o.parent)?.parent).map(o => o.name),
      codedElsewhere: components.filter(o => { const p = SOT_BY_NAME.get(o.parent); return p && !(o.sotCode.startsWith(`${p.sotCode}.`) && /^\.\d{2}$/.test(o.sotCode.slice(p.sotCode.length))); }).map(o => o.name),
      repeatedCodes: [...new Set(codes.filter((c, i) => codes.indexOf(c) !== i))],
    };
  });
  assert.ok(count > 0, "the taxonomy has components");
  assert.deepEqual(problems, { unknownParent: [], nested: [], codedElsewhere: [], repeatedCodes: [] });
  await context.close();
});

test("Exposure Analytics shows its components, and every link in the family resolves both ways", async () => {
  const { context, page, errors } = await openApp(objectLink("Exposure Analytics"));
  const family = await page.evaluate(() => {
    const parent = SOT_BY_NAME.get("Exposure Analytics");
    const members = [parent, ...sotChildren(parent)], inFamily = new Set(members);
    const oneSided = [];
    members.forEach(o => {
      o.feeds.forEach(n => { const t = sotResolve(n); if (inFamily.has(t) && !t.deps.some(d => sotResolve(d) === o)) oneSided.push(`${o.name} feeds ${t.name}`); });
      o.deps.forEach(n => { const t = sotResolve(n); if (inFamily.has(t) && !t.feeds.some(f => sotResolve(f) === o)) oneSided.push(`${t.name} feeds ${o.name}`); });
    });
    return {
      components: sotChildren(parent).map(o => o.name),
      unresolved: members.flatMap(o => [...o.deps, ...o.feeds].filter(n => !sotResolve(n)).map(n => `${o.name}: ${n}`)),
      oneSided,
    };
  });
  for (const name of ["Entity Discovery Source", "Entity Inventory", "Entity Posture Metric", "Entity Profile Rule", "Entity Action"]) {
    assert.ok(family.components.includes(name), `${name} is a component of Exposure Analytics`);
  }
  assert.deepEqual(family.unresolved, [], "every dependency and consumer is an object in the taxonomy");
  assert.deepEqual(family.oneSided, [], "a link between two members is recorded on both");

  assert.equal(await page.locator("#sotTreeDetailPanel h2").innerText(), "Exposure Analytics");
  assert.equal(await page.locator('#sotTreeShell ul[aria-label="Components of Exposure Analytics"] > li').count(), family.components.length, "the tree lists every component under the parent");
  assert.deepEqual(await detailRow(page, "Components").locator(".ref-pill").allInnerTexts(), family.components, "the detail panel lists every component");
  assert.equal(await page.locator("#sotTreeDetailPanel .ref-missing").count(), 0);
  assert.deepEqual(errors, []);
  await context.close();
});

test("a component opens with its code path and a link back to its parent", async () => {
  const { context, page } = await openApp(objectLink("Exposure Analytics"));
  await page.locator('#sotTreeShell .tree-row[data-name="Entity Posture Metric"]').click();
  assert.equal(await page.locator("#sotTreeDetailPanel h2").innerText(), "Entity Posture Metric");
  const code = await page.evaluate(() => SOT_BY_NAME.get("Entity Posture Metric").sotCode);
  assert.match((await page.locator("#sotTreeDetailPanel .breadcrumb").innerText()).replace(/\s+/g, " "), new RegExp(`SOT-10\\.01\\.31 › ${code.replace(/\./g, "\\.")}$`));
  assert.equal(await page.evaluate(() => decodeURIComponent(location.hash)), "#object-taxonomy?object=Entity Posture Metric");
  await detailRow(page, "Part of").locator(".ref-pill").click();
  assert.equal(await page.locator("#sotTreeDetailPanel h2").innerText(), "Exposure Analytics");
  await context.close();
});

test("a link saved under the former SARI name opens Asset and Risk Intelligence (ARI)", async () => {
  const former = "Asset and Risk Intelligence (SARI)", current = "Asset and Risk Intelligence (ARI)";
  const { context, page, errors } = await openApp(objectLink(former));
  assert.equal(await page.locator("#sotTreeDetailPanel h2").innerText(), current);
  assert.equal(await page.evaluate(() => decodeURIComponent(location.hash)), `#object-taxonomy?object=${current}`, "the address is rewritten to the current name");
  // It is an app on the customer's own search head, so it is not classed as an external platform.
  assert.equal(await page.evaluate(name => SOT_BY_NAME.get(name).type, current), "Hybrid (Knowledge + Platform)");
  assert.equal(await page.evaluate(name => SOT_OBJECTS.filter(o => o.name === name).length, former), 0, "the former name is an alias, not a second object");

  await page.goto("about:blank");
  await page.goto(APP + objectLink(former, "&view=relationships"));
  await page.waitForFunction(() => typeof relState !== "undefined" && relState && relState.selected);
  assert.equal(await page.evaluate(() => relState.selected.name), current, "the relationships view follows the former name too");
  assert.deepEqual(errors, []);
  await context.close();
});

test("searching the table for an object's name lists its components", async () => {
  const { context, page } = await openApp("#object-taxonomy");
  await page.click("#sotShowTableView");
  const parents = await page.evaluate(() => SOT_OBJECTS.filter(o => sotChildren(o).length).map(o => ({ name: o.name, components: sotChildren(o).map(c => c.name) })));
  assert.ok(parents.some(p => p.name === "Exposure Analytics"));
  for (const parent of parents) {
    await page.fill("#sotSearchBox", parent.name);
    const shown = await page.locator("#sotTableBody tr[data-id]").evaluateAll(rows => rows.map(r => r.dataset.id));
    assert.deepEqual(parent.components.filter(name => !shown.includes(name)), [], `components missing from a search for "${parent.name}"`);
  }
  await context.close();
});

test("component names stay inside the tree on a phone", async () => {
  const { context, page } = await openApp(objectLink("Exposure Analytics"), { width: 390, height: 844 });
  const shell = await page.evaluate(() => { const el = document.getElementById("sotTreeShell"); return { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }; });
  assert.ok(shell.scrollWidth <= shell.clientWidth, `the tree scrolls sideways: ${shell.scrollWidth}px of content in ${shell.clientWidth}px`);
  assert.ok((await page.evaluate(() => document.documentElement.scrollWidth)) <= 390, "the page does not scroll sideways");
  await context.close();
});

test("every entry carries a Splunk version, a version history is well formed, and every pointer names another entry", async () => {
  const { context, page } = await openApp("#object-taxonomy");
  const { withHistory, ...problems } = await page.evaluate(() => {
    const CHANGES = ["Added", "Renamed", "Replaced", "Removed", "Superseded", "Deprecated", "Defunct"];
    const plain = v => typeof v === "string" && v.trim() !== "" && !/["\t\n]/.test(v);
    const records = SOT_OBJECTS.flatMap(o => (o.history || []).map(h => ({ o, h })));
    return {
      withHistory: SOT_OBJECTS.filter(o => o.history !== undefined).length,
      // The release whose documentation the entry was checked against, or a statement that the documentation is
      // not versioned or does not describe it.
      badVersion: SOT_OBJECTS.filter(o => !plain(o.version)).map(o => o.name),
      emptyHistory: SOT_OBJECTS.filter(o => o.history !== undefined && !(Array.isArray(o.history) && o.history.length)).map(o => o.name),
      unknownChange: records.filter(({ h }) => !CHANGES.includes(h.change)).map(({ o, h }) => `${o.name}: ${h.change}`),
      noRelease: records.filter(({ h }) => !plain(h.version)).map(({ o }) => o.name),
      noNote: records.filter(({ h }) => !plain(h.note)).map(({ o }) => o.name),
      danglingPointer: records.flatMap(({ o, h }) => (Array.isArray(h.ref) ? h.ref : ["(no pointer list)"]).filter(r => r === o.name || !SOT_OBJECTS.some(x => x.name === r)).map(r => `${o.name} -> ${r}`)),
    };
  });
  assert.ok(withHistory > 0, "the taxonomy records version histories");
  assert.deepEqual(problems, { badVersion: [], emptyHistory: [], unknownChange: [], noRelease: [], noNote: [], danglingPointer: [] });
  await context.close();
});

test("every entry resolves every link, and an entry and the LATCH nodes it corresponds to point to each other", async () => {
  const { context, page } = await openApp("#object-taxonomy");
  const problems = await page.evaluate(() => {
    // A LATCH node points to a SOT code, which opens the first object with that code.
    const opens = code => SOT_OBJECTS.find(o => o.sotCode === code);
    return {
      unresolved: SOT_OBJECTS.flatMap(o => [...o.deps, ...o.feeds, ...(o.parent ? [o.parent] : [])].filter(n => !sotResolve(n)).map(n => `${o.name}: ${n}`)),
      unknownNode: SOT_OBJECTS.flatMap(o => (o.relatedTax || []).filter(c => !nodes.some(n => n.code === c)).map(c => `${o.name}: ${c}`)),
      notPointedBack: SOT_OBJECTS.filter(o => opens(o.sotCode) === o).flatMap(o => (o.relatedTax || []).filter(c => { const n = nodes.find(x => x.code === c); return n && !(n.relatedSot || []).includes(o.sotCode); }).map(c => `${c} -> ${o.name}`)),
      pointsNowhere: nodes.flatMap(n => (n.relatedSot || []).filter(c => !opens(c)).map(c => `${n.code} -> ${c}`)),
      notPointedTo: nodes.flatMap(n => (n.relatedSot || []).filter(c => opens(c) && !(opens(c).relatedTax || []).includes(n.code)).map(c => `${opens(c).name} -> ${n.code}`)),
    };
  });
  assert.deepEqual(problems, { unresolved: [], unknownNode: [], notPointedBack: [], pointsNowhere: [], notPointedTo: [] });
  await context.close();
});

test("a renamed entry shows the change, its release and a pointer that opens the counterpart", async () => {
  const { context, page, errors } = await openApp(objectLink("Finding Suppression Rule"));
  assert.equal(await heading(page), "Finding Suppression Rule");
  assert.equal(await attribute(page, "Splunk version").innerText(), "Splunk Enterprise Security 8.7");

  const records = exactRow(page, "Version history").locator(".sot-history > li");
  assert.equal(await records.count(), await page.evaluate(() => SOT_BY_NAME.get("Finding Suppression Rule").history.length));
  assert.equal(await records.first().locator(".sot-change").innerText(), "Renamed");
  assert.equal(await records.first().locator(".sot-history-head b").innerText(), "Splunk Enterprise Security 8.0.0");
  const pointer = records.first().locator('.ref-pill[data-ref="Notable Event Suppression"]');
  assert.equal(await pointer.locator(".ref-code").innerText(), await page.evaluate(() => SOT_BY_NAME.get("Notable Event Suppression").sotCode), "the pointer carries the SOT code of the entry it opens");

  await pointer.click();
  assert.equal(await heading(page), "Notable Event Suppression");
  assert.equal(await page.evaluate(() => decodeURIComponent(location.hash)), "#object-taxonomy?object=Notable Event Suppression");
  assert.equal(await exactRow(page, "Version history").locator('.sot-history > li .ref-pill[data-ref="Finding Suppression Rule"]').count(), 1, "the former name points to the current one");
  assert.ok((await exactRow(page, "Named in the version history of").locator(".ref-pill").allInnerTexts()).some(text => text.startsWith("Finding Suppression Rule")), "and lists the entries whose history names it");
  assert.equal(await page.locator("#sotTreeDetailPanel .ref-missing").count(), 0);
  assert.deepEqual(errors, []);
  await context.close();
});

test("a removed feature is kept as a legacy entry with the release of each change", async () => {
  const legacy = "Federated Search for Amazon S3 (Legacy)", current = "Federated Search for Amazon S3 (FS-S3)";
  const { context, page, errors } = await openApp(objectLink(legacy));
  assert.equal(await heading(page), legacy);
  assert.equal(await attribute(page, "Lifecycle").innerText(), "Superseded");
  const records = exactRow(page, "Version history").locator(".sot-history > li");
  assert.deepEqual(await records.locator(".sot-change").allInnerTexts(), ["Superseded", "Deprecated", "Removed"]);
  assert.deepEqual(await records.locator(".sot-history-head b").allInnerTexts(), ["Splunk Cloud Platform 10.4.2604", "Splunk Cloud Platform 10.4.2604", "Splunk Cloud Platform 10.6"]);
  assert.equal(await records.last().locator(".sot-change.sot-change-removed").count(), 1);

  await records.first().locator(`.ref-pill[data-ref="${current}"]`).click();
  assert.equal(await heading(page), current);
  assert.ok((await exactRow(page, "Named in the version history of").locator(".ref-pill").allInnerTexts()).some(text => text.startsWith(legacy)), "the current entry leads back to the one it replaced");

  // What the 10.6 release notes remove is recorded with that release, on a legacy entry or on the entry it concerns.
  // TLS 1.0 and 1.1 go in both Splunk Cloud Platform 10.6 and Splunk Enterprise 10.6, so both are recorded.
  const expected = {
    "Analytics Workspace": ["Splunk Cloud Platform 10.6"],
    "Federated Search for Amazon S3 (Legacy)": ["Splunk Cloud Platform 10.6"],
    "sdselect Command": ["Splunk Cloud Platform 10.6"],
    "TLS/SSL Certificate": ["Splunk Cloud Platform 10.6", "Splunk Enterprise 10.6"],
  };
  const removed = await page.evaluate(names => Object.fromEntries(names.map(name => {
    const o = SOT_BY_NAME.get(name);
    return [name, o ? (o.history || []).filter(h => h.change === "Removed").map(h => h.version) : null];
  })), Object.keys(expected));
  for (const [name, releases] of Object.entries(expected)) assert.deepEqual(removed[name], releases, `${name} records its removal in 10.6`);
  assert.deepEqual(errors, []);
  await context.close();
});

test("the Enterprise Security 7 names are marked Superseded and point to the entries that take their place", async () => {
  const names = ["Correlation Search", "Notable Event", "Notable Event Suppression", "Incident Review Settings", "Risk Object / Risk Rule"];
  const { context, page, errors } = await openApp(objectLink("Notable Event"));
  assert.equal(await heading(page), "Notable Event");
  assert.equal(await attribute(page, "Lifecycle").innerText(), "Superseded");
  const record = exactRow(page, "Version history").locator(".sot-history > li").first();
  assert.equal(await record.locator(".sot-history-head b").innerText(), "Splunk Enterprise Security 8.0.0");
  assert.equal(await record.locator('.ref-pill[data-ref="Finding"]').count(), 1, "the record points to the Enterprise Security 8 entry");

  const facts = await page.evaluate(list => list.map(name => {
    const o = SOT_BY_NAME.get(name);
    const change = (o?.history || []).find(h => h.version === "Splunk Enterprise Security 8.0.0");
    return { name, lifecycle: o?.lifecycle, change: change?.change, successors: (change?.ref || []).map(r => SOT_BY_NAME.get(r)?.lifecycle) };
  }), names);
  for (const f of facts) {
    assert.equal(f.lifecycle, "Superseded", `${f.name} is marked Superseded`);
    assert.ok(["Renamed", "Replaced", "Superseded"].includes(f.change), `${f.name} records what happened to it in 8.0.0`);
    assert.ok(f.successors.length > 0 && f.successors.every(l => l === "Active"), `${f.name} points to entries that are current`);
  }
  // The rules behind it. A superseded entry names a current entry that takes its place.
  assert.deepEqual(await page.evaluate(() => SOT_OBJECTS.filter(o => o.lifecycle === "Superseded"
    && !(o.history || []).some(h => (h.ref || []).some(r => SOT_BY_NAME.get(r)?.lifecycle === "Active"))).map(o => o.name)), []);
  // A current entry does not depend on or feed a superseded one: its links name the replacement.
  assert.deepEqual(await page.evaluate(() => SOT_OBJECTS.filter(o => o.lifecycle === "Active").flatMap(o => [...o.deps, ...o.feeds]
    .filter(n => sotResolve(n)?.lifecycle === "Superseded").map(n => `${o.name} -> ${n}`))), []);
  // An entry that is no longer current records what happened to it, unless the documentation does not describe it.
  assert.deepEqual(await page.evaluate(() => SOT_OBJECTS.filter(o => o.lifecycle !== "Active" && !(o.history || []).length
    && !o.version.startsWith("Not found in the Splunk documentation")).map(o => o.name)), []);

  // The lifecycle filter lists them with the other superseded entries, each marked in the tree and in the table.
  const expected = await page.evaluate(() => SOT_OBJECTS.filter(o => o.lifecycle === "Superseded").map(o => `${o.name}: Superseded`).sort());
  const listed = rows => rows.map(r => `${r.dataset.name || r.dataset.id}: ${r.querySelector(".sot-life")?.textContent || "no mark"}`).sort();
  await page.selectOption("#sotLifecycleFilter", "Superseded");
  assert.deepEqual(await page.locator("#sotTreeShell .tree-row[data-name]").evaluateAll(listed), expected, "the tree shows the superseded entries and nothing else");
  await page.click("#sotShowTableView");
  assert.deepEqual(await page.locator("#sotTableBody tr[data-id]").evaluateAll(listed), expected, "and so does the table");

  // A current entry carries no lifecycle mark.
  await page.selectOption("#sotLifecycleFilter", "");
  await page.fill("#sotSearchBox", "Finding Suppression Rule");
  assert.equal(await page.locator('#sotTableBody tr[data-id="Finding Suppression Rule"] .sot-life').count(), 0);
  assert.equal(await page.locator('#sotTableBody tr[data-id="Notable Event Suppression"] .sot-life').innerText(), "Superseded");
  assert.deepEqual(errors, []);
  await context.close();
});

test("an entry shows its Splunk version; one added without a version says so and shows no version history", async () => {
  const { context, page, errors } = await openApp(objectLink("Search Macro"));
  assert.equal(await heading(page), "Search Macro");
  assert.equal(await attribute(page, "Splunk version").innerText(), "Splunk Cloud Platform 10.6 and Splunk Enterprise 10.6");
  assert.doesNotMatch(await page.locator("#sotTreeDetailPanel .sot-not-recorded").innerText(), /Splunk version/);
  assert.equal(await exactRow(page, "Version history").count(), 0, "an entry with no recorded change shows no version history");

  // An entry the documentation does not describe says so in place of a release.
  await page.fill("#sotTreeSearch", "Splunk Storm");
  await page.locator('#sotTreeShell .tree-row[data-name="Splunk Storm (Historical)"]').click();
  assert.equal(await heading(page), "Splunk Storm (Historical)");
  assert.match(await attribute(page, "Splunk version").innerText(), /^Not found in the Splunk documentation \(searched on \d+ \w+ \d{4}\)$/);

  // An entry added later without a version: the version is listed as not yet recorded, with no empty row.
  await page.evaluate(() => { delete SOT_BY_NAME.get("Search Macro").version; });
  await page.fill("#sotTreeSearch", "Search Macro");
  await page.locator('#sotTreeShell .tree-row[data-name="Search Macro"]').click();
  assert.equal(await heading(page), "Search Macro");
  assert.equal(await attribute(page, "Splunk version").count(), 0);
  assert.match(await page.locator("#sotTreeDetailPanel .sot-not-recorded").innerText(), /Splunk version/);
  assert.equal(await exactRow(page, "Version history").count(), 0);
  assert.deepEqual(errors, []);
  await context.close();
});

test("an entry the documentation deprecates in favour of another is marked Superseded and opens its replacement", async () => {
  const { context, page, errors } = await openApp(objectLink("UI Text Literal"));
  assert.equal(await heading(page), "UI Text Literal");
  assert.equal(await attribute(page, "Lifecycle").innerText(), "Superseded");
  const record = exactRow(page, "Version history").locator(".sot-history > li").first();
  assert.equal(await record.locator(".sot-change").innerText(), "Deprecated");
  assert.equal(await record.locator(".sot-history-head b").innerText(), "Splunk Enterprise 7.2.2");
  await record.locator('.ref-pill[data-ref="Web Messages"]').click();
  assert.equal(await heading(page), "Web Messages");
  assert.equal(await page.evaluate(() => SOT_BY_NAME.get("Web Messages").lifecycle), "Active");
  assert.ok((await exactRow(page, "Named in the version history of").locator(".ref-pill").allInnerTexts()).some(text => text.startsWith("UI Text Literal")), "the replacement leads back to the entry it replaces");

  // A discontinued entry with no successor in the documentation is Deprecated, with the release or date it ended.
  const ended = await page.evaluate(() => ["Splunk TV", "App for Anomaly Detection", "Event Renderer"].map(name => {
    const o = SOT_BY_NAME.get(name);
    return { name, lifecycle: o?.lifecycle, changes: (o?.history || []).map(h => h.change), dated: (o?.history || []).every(h => h.version.trim() !== "") };
  }));
  for (const e of ended) {
    assert.equal(e.lifecycle, "Deprecated", `${e.name} is marked Deprecated`);
    assert.ok(e.changes.some(c => ["Defunct", "Deprecated", "Removed"].includes(c)) && e.dated, `${e.name} records when it ended`);
  }
  assert.deepEqual(errors, []);
  await context.close();
});

test("a former name opens the renamed entry, which records the rename", async () => {
  const { context, page, errors } = await openApp(objectLink("Threat Intelligence Framework"));
  assert.equal(await heading(page), "ES Native Threat Intelligence");
  assert.equal(await page.evaluate(() => decodeURIComponent(location.hash)), "#object-taxonomy?object=ES Native Threat Intelligence");
  const record = exactRow(page, "Version history").locator(".sot-history > li").first();
  assert.equal(await record.locator(".sot-change").innerText(), "Renamed");
  assert.match(await record.locator(".sot-history-note").innerText(), /Threat Intelligence Framework/);

  const aliases = await page.evaluate(() => Object.entries(SOT_FORMER_NAMES).map(([former, current]) => ({
    former, current,
    resolves: SOT_BY_NAME.get(former) === SOT_OBJECTS.find(o => o.name === current),
    duplicate: SOT_OBJECTS.some(o => o.name === former),
    recorded: (SOT_OBJECTS.find(o => o.name === current)?.history || []).some(h => h.change === "Renamed"),
  })));
  assert.ok(aliases.length >= 13);
  for (const a of aliases) {
    assert.ok(a.resolves, `${a.former} opens ${a.current}`);
    assert.ok(!a.duplicate, `${a.former} is an alias, not a second object`);
    assert.ok(a.recorded, `${a.current} records that it was renamed`);
  }
  // The tree follows a rename: no subclass keeps a former name as its label.
  assert.deepEqual(await page.evaluate(() => Object.values(SOT_TREE).flatMap(d => Object.values(d.classes).flatMap(c => Object.values(c.subclasses)))
    .filter(label => Object.keys(SOT_FORMER_NAMES).includes(label))), []);
  assert.deepEqual(errors, []);
  await context.close();
});

test("a release number finds the entries whose version history mentions it", async () => {
  const { context, page } = await openApp("#object-taxonomy");
  // 8.4.0 appears in the version history of Detection Studio and nowhere else in the entry.
  assert.equal(await page.evaluate(() => { const o = SOT_BY_NAME.get("Detection Studio"); return `${o.name} ${o.config} ${o.def} ${o.notes}`.includes("8.4.0"); }), false);
  await page.fill("#sotTreeSearch", "Enterprise Security 8.4.0");
  await page.waitForSelector('#sotTreeShell .tree-row[data-name="Detection Studio"]');
  await page.fill("#sotTreeSearch", "");

  await page.click("#sotShowTableView");
  await page.fill("#sotSearchBox", "Enterprise Security 8.4.0");
  const shown = await page.locator("#sotTableBody tr[data-id]").evaluateAll(rows => rows.map(r => r.dataset.id));
  assert.ok(shown.includes("Detection Studio"), "the table search reads the version history");
  assert.ok(shown.length < await page.evaluate(() => SOT_OBJECTS.length), "and still narrows the list");
  await context.close();
});

test("the CSV export carries the Splunk version and the version history", async () => {
  const { context, page } = await openApp("#object-taxonomy");
  await page.click("#sotShowTableView");
  await page.fill("#sotSearchBox", "Finding Suppression Rule");
  const [download] = await Promise.all([page.waitForEvent("download"), page.click("#sotExportBtn")]);
  const lines = fs.readFileSync(await download.path(), "utf8").split("\n");
  const header = lines[0].split(",");
  for (const column of ["version", "history", "relatedTax"]) assert.ok(header.includes(column), `the export has a ${column} column`);
  const row = lines.find(line => line.includes('"Finding Suppression Rule"'));
  assert.ok(row, "the entry is exported");
  assert.ok(row.includes('"Splunk Enterprise Security 8.7"'), "with its Splunk version");
  assert.match(row, /"Renamed, Splunk Enterprise Security 8\.0\.0: [^"]*\[Notable Event Suppression\]"/, "and its history, as change, release, note and pointers");

  // Several records share one cell, separated by " | ".
  await page.fill("#sotSearchBox", "Federated Search for Amazon S3 (Legacy)");
  const [second] = await Promise.all([page.waitForEvent("download"), page.click("#sotExportBtn")]);
  const legacy = fs.readFileSync(await second.path(), "utf8").split("\n").find(line => line.includes('"Federated Search for Amazon S3 (Legacy)"'));
  const history = legacy.match(/"(?:[^"]|"")*"/g)[header.indexOf("history")];
  assert.deepEqual(history.slice(1, -1).split(" | ").map(record => record.split(":")[0]),
    ["Superseded, Splunk Cloud Platform 10.4.2604", "Deprecated, Splunk Cloud Platform 10.4.2604", "Removed, Splunk Cloud Platform 10.6"]);
  await context.close();
});

test("an entry and the LATCH node it corresponds to open each other", async () => {
  const { context, page, errors } = await openApp(objectLink("Detection Studio"));
  const code = await page.evaluate(() => SOT_BY_NAME.get("Detection Studio").sotCode);
  await exactRow(page, "Related TAX-XX \\(LATCH taxonomy\\)").locator('.ref-pill[data-jump-tax="TAX-05.05.02"]').click();
  await page.waitForFunction(() => state.selectedCode === "TAX-05.05.02" && document.getElementById("detail").offsetParent !== null);
  assert.match(await page.locator("#detail").innerText(), /Detection Coverage/);
  await page.locator(`#detail .ref-pill[data-jump-sot="${code}"]`).click();
  await page.waitForFunction(() => document.querySelector("#sotTreeDetailPanel h2")?.offsetParent != null);
  assert.equal(await heading(page), "Detection Studio");
  assert.deepEqual(errors, []);
  await context.close();
});

test("the Splunk Cloud Platform 10.6 and Enterprise Security 8.7 components sit under their parents", async () => {
  const { context, page } = await openApp("#object-taxonomy");
  const expected = {
    "Admin Config Service (ACS)": ["ACS API", "ACS CLI"],
    "Splunk Sidecar": ["Sidecar Supervisor", "IPC Broker Sidecar"],
    "Machine Data Lake": ["Raw Table", "Analytics Table"],
    "Splunk Cloud Platform Subscription": ["Workload-based Subscription", "Activity-based Subscription (ABP)"],
    "Splunk Enterprise Security": ["Enterprise Security Essentials Edition", "Enterprise Security Premier Edition"],
    "Mission Control": ["Analyst Queue", "Team-based Queue"],
    "Threat Intelligence Management (Cloud)": ["Safelist Library", "Cisco Talos Enrichment"],
    "User and Entity Behavior Analytics (UEBA)": ["UEBA Detection", "Finding Exclusion Rule"],
  };
  const actual = await page.evaluate(parents => Object.fromEntries(parents.map(name => {
    const parent = SOT_BY_NAME.get(name);
    return [name, parent ? { version: parent.version, components: sotChildren(parent).map(o => o.name), unversioned: sotChildren(parent).filter(o => o.version === undefined).map(o => o.name) } : null];
  })), Object.keys(expected));
  for (const [parent, components] of Object.entries(expected)) {
    assert.ok(actual[parent], `${parent} is in the taxonomy`);
    assert.ok(actual[parent].version, `${parent} carries a Splunk version`);
    for (const name of components) assert.ok(actual[parent].components.includes(name), `${name} is a component of ${parent}`);
    assert.deepEqual(actual[parent].unversioned, [], `every component of ${parent} carries a Splunk version`);
  }
  await context.close();
});
