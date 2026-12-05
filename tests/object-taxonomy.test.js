// Regression tests for the Splunk object taxonomy (SOT): the data rules its views rely on,
// and the Exposure Analytics components and Asset and Risk Intelligence entry.
//
// Run from the repository root:   node --test tests/object-taxonomy.test.js
// Needs Node 18+ and the `playwright` package with Chromium (npm i -D playwright && npx playwright install chromium).
// The app is the standalone index.html, loaded straight from disk. To test a deployed copy instead:
//   LATCH_URL=https://adamliq.github.io/Splunk_Taxonomy/index.html node --test tests/object-taxonomy.test.js
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");

const APP = process.env.LATCH_URL || pathToFileURL(path.resolve(__dirname, "..", "index.html")).href;
const objectLink = (name, extra = "") => `#object-taxonomy?object=${encodeURIComponent(name)}${extra}`;
let browser;

before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

async function openApp(hash = "", viewport = { width: 1440, height: 900 }) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(APP + hash);
  await page.waitForFunction(() => typeof setActivePage === "function" && typeof SOT_OBJECTS !== "undefined" && document.querySelector("#sotTreeShell .tree-row"));
  return { context, page, errors };
}

const detailRow = (page, label) => page.locator("#sotTreeDetailPanel .sot-detail-row", { hasText: label });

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
