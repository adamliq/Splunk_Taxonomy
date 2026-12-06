#!/usr/bin/env node
// Builds LATCH_Splunk_Health_Check_SPL_Library.txt from the health checks embedded in index.html.
//
//   node tools/build-spl-library.js           write the library file
//   node tools/build-spl-library.js --check   exit 1 if the file is out of date (writes nothing)
//
// The app is the source. Every query, lookback window and provenance note comes from the health-check
// records on the `const nodes = [...]` line of index.html, so run this after the health checks change.
// tests/health-check-spl.test.js fails when the file and the app disagree.
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const APP = path.join(ROOT, "index.html");
const LIBRARY = path.join(ROOT, "LATCH_Splunk_Health_Check_SPL_Library.txt");

const HEALTH_PARENT = "CUR::TAX-04.10.01";
const SPL = "Definition: SPL Query (truncated)";
// The original catalogue import cut queries at this length. Keep in step with HEALTH_SPL_IMPORT_LIMIT in index.html.
const IMPORT_LIMIT = 300;
const RULE = "-".repeat(72);
const BANNER = "#".repeat(72);

const GENERATED = "GENERATED-TEMPLATE";
const SUPPLIED = "SOURCE-SUPPLIED";
const AT_LIMIT = "SOURCE-SUPPLIED (300-CHARACTER LIMIT)";
const NO_SPL = "NONE";

/** The health-check records, in the order the app lists them. */
function healthChecks(html) {
  const line = html.split("\n").find(l => l.startsWith("const nodes = ["));
  if (!line) throw new Error("index.html has no `const nodes = [` line");
  const nodes = JSON.parse(line.slice("const nodes = ".length).replace(/;\s*$/, ""));
  return nodes.filter(node => node.nodeType === "instance" && node.parentCode === HEALTH_PARENT);
}

const oneLine = value => String(value ?? "").replace(/\s+/g, " ").trim();

function provenance(fields) {
  const spl = String(fields[SPL] ?? "");
  if (!spl.trim()) return NO_SPL;
  if (fields["Definition: SPL Provenance"] === "Generated template") return GENERATED;
  return spl.length === IMPORT_LIMIT ? AT_LIMIT : SUPPLIED;
}

// Same wording as the Thresholds column of the app's health checks table.
function thresholds(fields) {
  const unit = fields["Definition: Unit"] ? ` ${fields["Definition: Unit"]}` : "";
  const has = key => fields[key] !== undefined && fields[key] !== "";
  const parts = [];
  if (fields["Definition: Threshold Type"]) parts.push(`Type: ${fields["Definition: Threshold Type"]}`);
  if (has("Definition: Warning Threshold")) parts.push(`Warning: ${fields["Definition: Warning Threshold"]}${unit}`);
  if (has("Definition: Critical Threshold")) parts.push(`Critical: ${fields["Definition: Critical Threshold"]}${unit}`);
  return parts.join("; ");
}

/**
 * One command per line: breaks at each pipe that is outside "quotes" and outside a [subsearch].
 * Returns the query unchanged if its quotes or brackets do not balance.
 */
function onePerLine(spl) {
  let out = "";
  let inQuote = false;
  let depth = 0;
  for (let i = 0; i < spl.length; i++) {
    const c = spl[i];
    if (inQuote) {
      out += c;
      if (c === "\\" && i + 1 < spl.length) out += spl[++i];
      else if (c === '"') inQuote = false;
      continue;
    }
    if (c === '"') inQuote = true;
    else if (c === "[") depth++;
    else if (c === "]") depth--;
    if (c === "|" && depth === 0 && out.endsWith(" ")) out = out.slice(0, -1) + "\n|";
    else out += c;
  }
  return inQuote || depth !== 0 ? spl : out;
}

function entry(fields) {
  const kind = provenance(fields);
  const lines = [
    `TEST ID: ${oneLine(fields["Test ID"])}`,
    `TEST NAME: ${oneLine(fields["Test Name"])}`,
    `CATEGORY: ${oneLine(fields["Category"])}`,
    `SUBCATEGORY: ${oneLine(fields["Test Category"])}`,
    `PRIORITY: ${oneLine(fields["Priority"])}`,
    `DESCRIPTION: ${oneLine(fields["Test Description"])}`,
    `PASS CRITERIA: ${oneLine(fields["Pass Criteria"])}`,
    `FAILURE ACTION: ${oneLine(fields["Failure Action"])}`,
    `AUTOMATION: ${oneLine(fields["Automation"])}`,
    `FREQUENCY: ${oneLine(fields["Frequency"])}`,
    `LOOKBACK WINDOW: ${oneLine(fields["Definition: Lookback Window"]) || "<set to match frequency and expected arrival interval>"}`,
    `THRESHOLDS: ${oneLine(thresholds(fields)) || "<derive from pass criteria and operational baseline>"}`,
    `OWNER: ${oneLine(fields["Definition: Owner"]) || "<assign owner>"}`,
  ];
  const reference = oneLine(fields["Definition: SPL Library Reference"]);
  const link = oneLine(fields["Definition: SPL Library Link"]);
  if (reference) lines.push(`SPL LIBRARY: ${reference}${link ? ` — ${link}` : ""}`);
  const notes = oneLine(fields["Definition: Personal SPL Notes Match"]);
  if (notes) lines.push(`PERSONAL SPL NOTES: ${notes}`);
  lines.push(`SPL PROVENANCE: ${kind}`);
  const basis = oneLine(fields["Definition: SPL Basis"]);
  if (basis) lines.push(`BASIS: ${basis}`);
  const spl = String(fields[SPL] ?? "").trim();
  const body = kind === NO_SPL ? "<no SPL recorded for this check>" : kind === GENERATED ? onePerLine(spl) : spl;
  return [...lines, "", body, "", RULE, ""].join("\n");
}

/** The whole library file as text, built from the app's HTML. */
function build(html) {
  const checks = healthChecks(html).map(node => node.fields || {});
  const count = kind => checks.filter(fields => provenance(fields) === kind).length;
  const atLimit = count(AT_LIMIT);
  const none = count(NO_SPL);
  const head = [
    "LATCH — SPLUNK HEALTH CHECK SPL LIBRARY",
    "=".repeat(72),
    "",
    "Source: Health Checks table embedded in index.html",
    `Health checks: ${checks.length}`,
    `Source-supplied SPL definitions: ${count(SUPPLIED) + atLimit}`,
    `  of which stored at the 300-character import limit: ${atLimit}`,
    `Generated SPL templates: ${count(GENERATED)}`,
    ...(none ? [`Checks with no SPL recorded: ${none}`] : []),
    "Rebuild: node tools/build-spl-library.js",
    "",
    "USAGE NOTES",
    RULE,
    "1. Replace placeholders such as <index>, <sourcetype>, <lookback> and the",
    "   other names in angle brackets, and check the field names. A name inside",
    "   (?<name>...) is a regular-expression capture group, not a placeholder.",
    "2. Queries marked SOURCE-SUPPLIED reproduce the SPL definition stored in",
    "   LATCH, on one line as stored.",
    "3. Queries marked SOURCE-SUPPLIED (300-CHARACTER LIMIT) are exactly 300",
    "   characters long in LATCH. The original catalogue import cut queries at",
    "   that length, so the end of the query may be missing: complete it from",
    "   its original before use.",
    "4. Queries marked GENERATED-TEMPLATE were written for checks that had no",
    "   SPL, from each check's description and pass criteria. They return the",
    "   failing rows only, so no result means the check passes. They have not",
    "   been run on a Splunk deployment. The BASIS line says what the query",
    "   measures and what it assumes.",
    "5. Validate index access, field names, thresholds, schedules, and alert",
    "   actions before production use.",
    "",
  ];
  const inputTypes = [...new Set(checks.map(fields => oneLine(fields["Input Type"])))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const sections = inputTypes.map(inputType => [
    "",
    BANNER,
    `# INPUT TYPE: ${inputType}`,
    BANNER,
    "",
    ...checks.filter(fields => oneLine(fields["Input Type"]) === inputType).map(entry),
  ].join("\n"));
  return [...head, ...sections].join("\n");
}

module.exports = { build, healthChecks, provenance, onePerLine, GENERATED, SUPPLIED, AT_LIMIT, NO_SPL, IMPORT_LIMIT, SPL, APP, LIBRARY };

if (require.main === module) {
  const text = build(fs.readFileSync(APP, "utf8"));
  const name = path.basename(LIBRARY);
  if (process.argv.includes("--check")) {
    const current = fs.existsSync(LIBRARY) ? fs.readFileSync(LIBRARY, "utf8") : "";
    if (current !== text) {
      console.error(`${name} is out of date: run node tools/build-spl-library.js`);
      process.exit(1);
    }
    console.log(`${name} matches index.html`);
  } else {
    fs.writeFileSync(LIBRARY, text);
    console.log(`Wrote ${name}: ${text.split("\n").length - 1} lines`);
  }
}
