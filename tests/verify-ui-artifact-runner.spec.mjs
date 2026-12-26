import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { blankBuildTag, stampBuild } from "../scripts/package-identity.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const artifactPath = root => path.join(root, "bundle/test-artifact.js");

const readerLatencyTitles = [
  ...[false, true].flatMap((mobile) => [
    `G4 latency opens verified Note synchronously without another query and keeps Save fresh (mobile=${mobile})`,
    ...["hash", "selector", "deleted", "read-error"].map((change) =>
      `G4 latency rejects ${change} at Save without adopting a new baseline (mobile=${mobile})`),
    `G4 latency keeps the verified entry and projection paired across mutable UI refreshes (mobile=${mobile})`,
    ...["owner", "host", "session", "controls", "workspace"].map((change) =>
      `G4 latency refuses obsolete controls when ${change} changes before Note click (mobile=${mobile})`),
    `G4 latency records actual controls query and Note input readiness (mobile=${mobile})`,
    `G4 latest held paint retains loading after stale query and restore (mobile=${mobile})`,
    `G4 a superseded old paint cannot hold opening after the latest paint completes (mobile=${mobile})`,
  ]),
  "G4 concurrent note changes supersede only this Reader's projection queries and use the latest bytes",
];

function readerLatencyCaseName(title) {
  const group = title.startsWith("G4 latency ") ? "G4 existing Note latency" : "G4 opening projection completion";
  return `${group} ${title}`;
}

async function fixture(cases = [{ fullName: "U7 metadata contract probe — NOT UI evidence", status: "passed" }]) {
  const root = await mkdtemp(path.join(tmpdir(), "ob-ebook-ui-runner-contract-"));
  for (const folder of ["scripts", "src/data", "tests/helpers", "tests/fixtures", "node_modules/vitest", "bundle", "overrides"]) {
    await mkdir(path.join(root, folder), { recursive: true });
  }
  for (const script of ["verify-ui-artifact.mjs", "verify-ui-artifact.vitest.config.mjs", "package-identity.mjs", "verification-source.mjs"]) {
    await copyFile(path.join(repo, "scripts", script), path.join(root, "scripts", script));
  }
  const files = {
    "scripts/build-synthetic-epub-fixtures.mjs": `import { mkdirSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      mkdirSync(process.argv[2]);
      writeFileSync(join(process.argv[2], "album.epub"), "synthetic metadata fixture");`,
    "tests/fixtures/F1-MixedText.epub": "synthetic fixture bytes",
    "src/main.js": "// metadata contract fixture, not a Reader\n",
    "src/data/service.ts": "// original service bytes\n",
    "tests/helpers/artifact-browser-realm.ts": "// metadata-only helper\n",
    "tests/helpers/node-fs.d.ts": "// metadata-only declarations\n",
    "tests/g3-p0-plugin-flow.test.ts": "// metadata-only test placeholder\n",
    "manifest.json": '{"id":"root-decoy"}\n',
    "styles.css": "/* root decoy styles; artifact mode must not use these */\n",
    "package.json": '{"type":"module"}\n',
    "package-lock.json": '{"lockfileVersion":3}\n',
    "tsconfig.json": "{}\n",
    "esbuild.config.mjs": "// metadata-only build config\n",
    "cases.json": JSON.stringify(cases),
    "test-artifact.js": "// Metadata aggregator fixture only; not a production Reader.\n",
  };
  for (const [file, bytes] of Object.entries(files)) await writeFile(path.join(root, file), bytes, { flag: "wx" });
  const bundleManifest = Buffer.from('{"id":"sibling-bundle"}\n');
  const bundleStyles = Buffer.from("/* sibling artifact styles */\n");
  const bundleJs = stampBuild(`// metadata-only artifact fixture ${blankBuildTag}\n`, bundleManifest, bundleStyles);
  await writeFile(path.join(root, "bundle/manifest.json"), bundleManifest, { flag: "wx" });
  await writeFile(path.join(root, "bundle/styles.css"), bundleStyles, { flag: "wx" });
  await writeFile(artifactPath(root), bundleJs, { flag: "wx" });
  // Stub only Vitest's report protocol to test the aggregator. These results are never UI evidence.
  await writeFile(path.join(root, "node_modules/vitest/vitest.mjs"), `
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
if (process.env.OB_EBOOK_RUNNER_META_MUTATION === "source-boundary") writeFileSync(path.resolve(".git"), "invalid test metadata");
if (process.env.OB_EBOOK_RUNNER_META_MUTATION === "fixture") appendFileSync(path.resolve("tests/fixtures/F1-MixedText.epub"), "changed");
if (process.env.OB_EBOOK_RUNNER_META_MUTATION === "ambient" &&
  (process.env.OB_EBOOK_INTERNAL_SAMPLE_HISTORY_DIR || process.env.OB_EBOOK_COLD_OPEN ||
   process.env.OB_EBOOK_G4_PERF_CONFIG || process.env.OB_EBOOK_G4_HEAP_DIAG_CONFIG)) throw new Error("unbound fixture input");
if (process.env.OB_EBOOK_RUNNER_META_MUTATION === "service") appendFileSync(path.resolve("src/data/service.ts"), "// edited during the run\\n");
if (process.env.OB_EBOOK_RUNNER_META_MUTATION === "styles") appendFileSync(process.env.OB_EBOOK_G3_STYLES_PATH, "/* edited during the run */\\n");
if (process.env.OB_EBOOK_RUNNER_META_MUTATION === "manifest") appendFileSync(process.env.OB_EBOOK_G3_MANIFEST_PATH, "\\n{}");
if (process.env.OB_EBOOK_RUNNER_META_MUTATION === "field-book") {
  const album = path.resolve("evidence", "fixtures", "album.epub");
  if (process.env.OB_EBOOK_QA_ALBUM_BOOK !== album) throw new Error("unexpected test target");
  appendFileSync(album, "changed");
}
const output = process.argv[process.argv.indexOf("--outputFile.json") + 1];
const patternIndex = process.argv.indexOf("-t");
const pattern = patternIndex < 0 ? null : new RegExp(process.argv[patternIndex + 1]);
const cases = JSON.parse(readFileSync(path.resolve("cases.json"), "utf8")).map(test => ({ ...test,
  status: pattern && !pattern.test(test.matcherName ?? test.fullName) ? "skipped" : test.status }));
const reporterIndex = process.argv.indexOf("--reporter");
const ProgressReporter = (await import(pathToFileURL(process.argv[reporterIndex + 1]).href)).default;
const progressReporter = new ProgressReporter();
for (const test of cases) {
  const testCase = { fullName: test.fullName, result: () => ({ state: test.status, errors: test.errors }) };
  progressReporter.onTestCaseReady(testCase);
  progressReporter.onTestCaseResult(testCase);
}
const failed = cases.filter(test => test.status === "failed").length;
writeFileSync(output, JSON.stringify({ success: failed === 0, numTotalTests: cases.length,
  numPassedTests: cases.filter(test => test.status === "passed").length, numFailedTests: failed,
  numPendingTests: cases.filter(test => test.status === "skipped").length,
  testResults: [{ assertionResults: cases }] }));
if (process.env.OB_EBOOK_G3_ARTIFACT_PATH) {
  // Synthetic protocol metadata tests the aggregator only; never UI or realm evidence.
  const trace = path.join(process.env.OB_EBOOK_G3_P0_TRACE_DIR, "p0-traces-contract"); mkdirSync(trace);
  writeFileSync(path.join(trace, "artifact-inputs.json"), JSON.stringify({
    jsPath: process.env.OB_EBOOK_G3_ARTIFACT_PATH,
    manifestPath: process.env.OB_EBOOK_G3_MANIFEST_PATH,
    stylesPath: process.env.OB_EBOOK_G3_STYLES_PATH,
  }));
  writeFileSync(path.join(trace, "artifact-initialization.json"), JSON.stringify({ status: "PASS",
    sha256: createHash("sha256").update(readFileSync(process.env.OB_EBOOK_G3_ARTIFACT_PATH)).digest("hex"),
    bridgedExternals: ["obsidian"], rejectedExternals: [], limitations: ["METADATA ONLY; NOT UI EVIDENCE"] }));
}
`, { flag: "wx" });
  return root;
}

async function run(root, mutation, flags = ["--source", "--full"], envOverrides = {}) {
  const evidence = path.join(root, "evidence");
  const child = spawnSync(process.execPath, [path.join(root, "scripts/verify-ui-artifact.mjs"), ...flags, "--evidence", evidence], {
    cwd: root, encoding: "utf8", env: { ...process.env, OB_EBOOK_RUNNER_META_MUTATION: mutation || "", ...envOverrides }, timeout: 15000,
  });
  assert.equal(child.error, undefined, child.error?.message);
  const report = JSON.parse(await readFile(path.join(evidence, "run.json"), "utf8"));
  return { child, report, evidence };
}

test("UI runner binds service/adapter/helper/build/lock inputs, not just the entrypoint", async () => {
  const root = await fixture();
  const { child, report } = await run(root);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(report.status, "PASS");
  assert.equal(report.verification.inputsStable, true);
  assert.equal(report.inputBinding.gitHead, null);
  assert.match(report.inputBinding.sourceInputsSha256, /^[0-9a-f]{64}$/);
  const other = await run(await fixture());
  assert.equal(other.report.inputBinding.sourceInputsSha256, report.inputBinding.sourceInputsSha256);
  for (const input of ["scripts/verification-source.mjs", "src/data/service.ts", "tests/fixtures/F1-MixedText.epub", "tests/helpers/node-fs.d.ts", "package-lock.json", "esbuild.config.mjs"]) {
    assert.ok(report.inputBinding.files.some((file) => file.path === path.join(root, input)), `missing input: ${input}`);
  }
  assert.match(report.testScope, /not repository-wide/);
});

test("installed CSS and manifest control is selected with the Vitest suite separator", async () => {
  const suite = "manifest-backed product display name";
  const leaf = "installs the selected package manifest and injects its exact CSS bytes in the SDK model";
  const fullName = suite + " " + leaf;
  const root = await fixture([{ fullName, matcherName: suite + " > " + leaf, status: "passed" }]);
  const { report, child } = await run(root, undefined, ["--artifact", artifactPath(root)]);
  // Only this control exists in the stub. The other required controls must still block PASS.
  assert.equal(child.status, 1);
  assert.ok(report.inputBinding.requiredArtifactControls.includes(fullName));
  assert.ok(report.selection.missingControls.length);
  assert.equal(report.testReport.selectedPassed, 1);
  assert.ok(!report.selection.missingControls.some(control => control.title === fullName));
});

test("artifact verification requires the public reused-receipt cases and excludes the source-private probe", async () => {
  const suite = "P0 through the complete plugin module and registered host lifecycle";
  const desktop = "U2 registered Note keeps newer recovery for a reused annotation ID (mobile=false)";
  const mobile = "U2 registered Note keeps newer recovery for a reused annotation ID (mobile=true)";
  const privateCase = "U2 receipt-key preserves newer recovery at the actual reused annotation ID (mobile=false)";
  const root = await fixture([desktop, mobile, privateCase].map(title => ({
    fullName: `${suite} ${title}`,
    matcherName: `${suite} > ${title}`,
    status: title === mobile ? "skipped" : "passed",
  })));
  const { report, child } = await run(root, undefined, ["--artifact", artifactPath(root)]);
  assert.equal(child.status, 1);
  assert.ok(report.inputBinding.requiredArtifactControls.includes(desktop));
  assert.ok(report.inputBinding.requiredArtifactControls.includes(mobile));
  assert.equal(report.testReport.selected, 2);
  assert.equal(report.testReport.selectedPassed, 1);
  assert.ok(!report.selection.missingControls.some(control => control.title === desktop));
  const missingMobile = report.selection.missingControls.find(control => control.title === mobile);
  assert.deepEqual(missingMobile?.matchingCases.map(item => item.status), ["skipped"]);
  assert.ok(report.selection.notSelected.some(item => item.title.endsWith(privateCase) && /explicitly excluded/.test(item.reason)));
  assert.equal(report.verification.noPrivateSourceHelperCasesSelected, true);
});

test("source-full binds a synthetic field book and reports both installation-only checks separately", async () => {
  const installation = [
    "manifest-backed product display name installs the selected package manifest and injects its exact CSS bytes in the SDK model",
    "measures large EPUB card-to-ready and memory on the first open",
  ];
  const cases = [
    { fullName: "fixture source assertion", status: "passed" },
    ...installation.map(fullName => ({ fullName, status: "skipped" })),
  ];
  const flags = ["--source", "--full"], env = { OB_EBOOK_QA_ALBUM_BOOK: "" };
  const { report, child } = await run(await fixture(cases), undefined, flags, env);
  assert.equal(child.status, 0);
  assert.equal(report.inputBinding.album.kind, "synthetic");
  assert.equal(report.inputBinding.album.sha256, createHash("sha256").update("synthetic metadata fixture").digest("hex"));
  assert.deepEqual(report.selection.notSelected.map(test => test.title), installation);
  assert.ok(report.selection.notSelected.every(test => /installed/.test(test.reason)));
  assert.equal(report.testReport.selectedPassed, 1);
  const drift = await run(await fixture(cases), "field-book", flags, env);
  assert.equal(drift.child.status, 1);
  assert.equal(drift.report.verification.inputsStable, false);
  for (const change of ["skipped", "failed"]) {
    const invalid = [...cases, { fullName: "unrelated source assertion", status: change }];
    const result = await run(await fixture(invalid), undefined, flags, env);
    assert.equal(result.child.status, 1);
    assert.equal(result.report.selection.failedSelected[0].title, "unrelated source assertion");
  }
});

test("source-full fingerprints an explicitly supplied field book without changing it", async () => {
  const root = await fixture();
  const supplied = path.join(root, "supplied.epub");
  await writeFile(supplied, "authorized test copy");
  const { report, child } = await run(root, undefined, ["--source", "--full"], { OB_EBOOK_QA_ALBUM_BOOK: supplied });
  assert.equal(child.status, 0);
  assert.equal(report.inputBinding.album.kind, "supplied");
  assert.equal(report.inputBinding.album.sha256, createHash("sha256").update("authorized test copy").digest("hex"));
  assert.equal(await readFile(supplied, "utf8"), "authorized test copy");
  assert.equal(JSON.stringify(report.inputBinding).includes(supplied), false);
});

test("UI runner rejects unreadable checkout metadata appearing during an archive test", async () => {
  const root = await fixture();
  const { child, report } = await run(root, "source-boundary");
  assert.equal(report.inputBinding.gitHead, null);
  assert.equal(report.testReport.selectedPassed, 1);
  assert.equal(report.verification.inputsStable, false);
  assert.equal(report.status, "FAIL");
  assert.equal(child.status, 1);
});

test("UI runner rejects a changed EPUB even when every selected case passes", async () => {
  const { child, report } = await run(await fixture(), "fixture");
  assert.equal(report.verification.vitestPassed, true);
  assert.equal(report.verification.inputsStable, false);
  assert.equal(report.status, "FAIL");
  assert.equal(child.status, 1);
});

test("UI runner leaves historical and profiling inputs to their dedicated suites", async () => {
  const { child, report } = await run(await fixture(), "ambient", ["--source", "--full"], {
    OB_EBOOK_INTERNAL_SAMPLE_HISTORY_DIR: "unreviewed", OB_EBOOK_COLD_OPEN: "1",
    OB_EBOOK_G4_PERF_CONFIG: "ambient", OB_EBOOK_G4_HEAP_DIAG_CONFIG: "ambient",
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(report.status, "PASS");
});

test("UI runner refuses PASS when an uncommitted service changes even if every selected test passes", async () => {
  const root = await fixture();
  const { child, report } = await run(root, "service");
  assert.equal(report.verification.vitestPassed, true);
  assert.equal(report.testReport.selectedPassed, 1);
  assert.equal(report.verification.inputsStable, false);
  assert.equal(report.status, "FAIL");
  assert.equal(child.status, 1);
});

test("artifact mode binds and passes the verified sibling trio, not repository-root styles", async () => {
  const cases = readerLatencyTitles.map(title => ({ fullName: readerLatencyCaseName(title), status: "passed" }));
  const root = await fixture(cases);
  const { child, report, evidence } = await run(root, undefined,
    ["--artifact", artifactPath(root), "--focus", "reader-latency"]);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(report.status, "PASS");
  const bound = report.inputBinding.artifactTrio;
  assert.equal(bound.js.path, artifactPath(root));
  assert.equal(bound.manifest.path, path.join(root, "bundle/manifest.json"));
  assert.equal(bound.styles.path, path.join(root, "bundle/styles.css"));
  assert.notEqual(bound.styles.path, path.join(root, "styles.css"));
  assert.equal(report.inputBinding.artifact.path, artifactPath(root), "legacy JS-only binding remains available");
  assert.equal(report.artifactAfter.path, artifactPath(root), "legacy JS-only after-hash remains available");
  assert.equal(report.artifactTrioAfter.js.path, artifactPath(root));
  assert.equal(report.artifactTrioAfter.manifest.path, bound.manifest.path);
  assert.equal(report.artifactTrioAfter.styles.path, bound.styles.path);
  assert.equal(report.verification.artifactStable, true);
  const passedToVitest = JSON.parse(await readFile(path.join(evidence, "traces/p0-traces-contract/artifact-inputs.json"), "utf8"));
  assert.deepEqual(passedToVitest, { jsPath: bound.js.path, manifestPath: bound.manifest.path, stylesPath: bound.styles.path });
  const progress = (await readFile(report.progressLog, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(progress.map(({ event, fullName, status }) => ({ event, fullName, status })), cases.flatMap(({ fullName }) => [
    { event: "start", fullName, status: "running" }, { event: "end", fullName, status: "passed" },
  ]));
  assert.ok(progress.every(({ at }) => !Number.isNaN(Date.parse(at))), "progress entries are timestamped");
  for (const file of Object.values(bound)) {
    if (typeof file === "object" && file.path) assert.match(file.sha256, /^[a-f0-9]{64}$/);
  }
});

test("progress reporter limits failed diagnostics to the first error and omits nonfailed errors", async () => {
  const longMessage = `FIRST_ERROR_MARKER:${"x".repeat(1500)}`;
  const firstError = {
    name: "ContractAssertionError", message: longMessage,
    stacks: [{ method: "assertion", file: "/tmp/contract.test.mjs", line: 42, column: 9 }],
    diff: "unbounded diff must not be copied", actual: "local actual", expected: "local expected",
  };
  const root = await fixture([
    { fullName: "multiple errors keep the first only", status: "failed", errors: [firstError,
      { name: "SecondError", message: "SECOND_ERROR_MARKER" }] },
    { fullName: "passed result has no failure diagnostic", status: "passed", errors: [firstError] },
    { fullName: "skipped result has no failure diagnostic", status: "skipped", errors: [firstError] },
  ]);
  const { child, report } = await run(root);
  assert.equal(child.status, 1);
  assert.equal(report.status, "FAIL");
  const progress = (await readFile(report.progressLog, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const ended = new Map(progress.filter(entry => entry.event === "end").map(entry => [entry.fullName, entry]));
  const failed = ended.get("multiple errors keep the first only");
  assert.equal(failed.status, "failed");
  assert.equal(failed.error.type, "ContractAssertionError");
  assert.equal(failed.error.message.length, 1000);
  assert.ok(failed.error.message.startsWith("FIRST_ERROR_MARKER:"));
  assert.equal(failed.error.message.includes("SECOND_ERROR_MARKER"), false);
  assert.deepEqual(failed.error.firstFrame, {
    method: "assertion", file: "/tmp/contract.test.mjs", line: 42, column: 9,
  });
  assert.deepEqual(Object.keys(failed.error).sort(), ["firstFrame", "message", "type"]);
  for (const title of ["passed result has no failure diagnostic", "skipped result has no failure diagnostic"]) {
    assert.ok(ended.has(title), `missing progress result: ${title}`);
    assert.equal(Object.hasOwn(ended.get(title), "error"), false, `${title} must not have an error field`);
  }
});

test("progress reporter records only the first bounded failure from real Vitest and omits other states", async () => {
  const root = await fixture();
  const { child: fixtureRun, evidence } = await run(root);
  assert.equal(fixtureRun.status, 0, fixtureRun.stderr);

  const realRoot = await mkdtemp(path.join(tmpdir(), "ob-ebook-ui-real-progress-reporter-"));
  await symlink(path.join(repo, "node_modules"), path.join(realRoot, "node_modules"), "dir");
  const configPath = path.join(realRoot, "vitest.config.mjs");
  const testPath = path.join(realRoot, "reporter-proof.test.mjs");
  const progressPath = path.join(realRoot, "progress.jsonl");
  await writeFile(configPath, `export default { root: ${JSON.stringify(realRoot)}, test: {
    environment: "node", include: ["reporter-proof.test.mjs"], fileParallelism: false,
    maxWorkers: 1, testTimeout: 5000,
  } };\n`);
  await writeFile(testPath, `import { expect, test } from "vitest";

test("failure diagnostics retain only the first bounded error", () => {
  expect.soft("FIRST_FAILURE_MARKER:" + "x".repeat(3000)).toBe("expected-first:" + "y".repeat(3000));
  expect.soft("SECOND_FAILURE_MARKER").toBe("expected-second");
});

test("passing result has no failure diagnostic", () => {
  expect(true).toBe(true);
});

test("dynamically skipped result has no failure diagnostic", (context) => {
  context.skip("intentional reporter contract check");
});
`);
  const child = spawnSync(process.execPath, [path.join(repo, "node_modules/vitest/vitest.mjs"), "run",
    "--config", configPath, "--configLoader", "native", "--no-cache", "--no-fsModuleCache",
    "--reporter", path.join(evidence, "progress-reporter.mjs")], {
    cwd: realRoot, encoding: "utf8", timeout: 60000,
    env: { ...process.env, OB_EBOOK_G3_PROGRESS_PATH: progressPath },
  });
  assert.equal(child.error, undefined, child.error?.message);
  assert.equal(child.status, 1, child.stdout + child.stderr);

  const progress = (await readFile(progressPath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const ended = new Map(progress.filter(entry => entry.event === "end").map(entry => [entry.fullName, entry]));
  const failed = ended.get("failure diagnostics retain only the first bounded error");
  assert.equal(failed.status, "failed");
  assert.equal(failed.error.type, "AssertionError");
  assert.ok(failed.error.message.length <= 1000);
  assert.match(failed.error.message, /FIRST_FAILURE_MARKER/);
  assert.doesNotMatch(failed.error.message, /SECOND_FAILURE_MARKER/);
  assert.deepEqual(Object.keys(failed.error).sort(), ["firstFrame", "message", "type"]);
  assert.equal(path.basename(failed.error.firstFrame.file), path.basename(testPath));
  assert.ok(Number.isInteger(failed.error.firstFrame.line));
  assert.ok(Number.isInteger(failed.error.firstFrame.column));
  for (const title of ["passing result has no failure diagnostic", "dynamically skipped result has no failure diagnostic"]) {
    assert.ok(ended.has(title), `missing real Vitest result: ${title}`);
    assert.equal(Object.hasOwn(ended.get(title), "error"), false, `${title} must not have an error field`);
  }
});

test("artifact mode honors explicit manifest and stylesheet environment paths", async () => {
  const cases = readerLatencyTitles.map(title => ({ fullName: readerLatencyCaseName(title), status: "passed" }));
  const root = await fixture(cases);
  const manifestPath = path.join(root, "overrides/custom-manifest.json");
  const stylesPath = path.join(root, "overrides/custom-styles.css");
  const manifest = Buffer.from('{"id":"explicit-override"}\\n');
  const styles = Buffer.from("/* explicit override */\\n");
  await writeFile(manifestPath, manifest);
  await writeFile(stylesPath, styles);
  await writeFile(artifactPath(root), stampBuild(`// metadata-only override ${blankBuildTag}\\n`, manifest, styles));
  const { child, report, evidence } = await run(root, undefined,
    ["--artifact", artifactPath(root), "--focus", "reader-latency"], {
      OB_EBOOK_G3_MANIFEST_PATH: manifestPath,
      OB_EBOOK_G3_STYLES_PATH: stylesPath,
    });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(report.status, "PASS");
  assert.equal(report.inputBinding.artifactTrio.manifest.path, manifestPath);
  assert.equal(report.inputBinding.artifactTrio.styles.path, stylesPath);
  assert.deepEqual(JSON.parse(await readFile(path.join(evidence, "traces/p0-traces-contract/artifact-inputs.json"), "utf8")), {
    jsPath: artifactPath(root), manifestPath, stylesPath,
  });
});

test("artifact mode rejects a trio whose manifest or stylesheet does not match its build tag", async () => {
  const root = await fixture();
  await writeFile(path.join(root, "bundle/styles.css"), "/* mismatched stylesheet */\\n");
  const { child, report } = await run(root, undefined, ["--artifact", artifactPath(root), "--focus", "reader-latency"]);
  assert.equal(child.status, 1);
  assert.equal(report.status, "FAIL");
  assert.equal(report.process.exitCode, null, "invalid trio is rejected before Vitest starts");
  assert.match(report.testReport.error, /does not match the installable trio/);
});

test("artifact mode refuses a relative JavaScript path", async () => {
  const root = await fixture();
  const child = spawnSync(process.execPath, [path.join(root, "scripts/verify-ui-artifact.mjs"),
    "--artifact", "bundle/test-artifact.js", "--evidence", path.join(root, "invalid-evidence")], {
    cwd: root, encoding: "utf8", timeout: 15000,
  });
  assert.equal(child.status, 2);
  assert.match(child.stderr, /absolute JavaScript path/);
});

test("artifact mode refuses PASS when a verified trio component changes during Vitest", async () => {
  const cases = readerLatencyTitles.map(title => ({ fullName: readerLatencyCaseName(title), status: "passed" }));
  const root = await fixture(cases);
  const { child, report } = await run(root, "styles",
    ["--artifact", artifactPath(root), "--focus", "reader-latency"]);
  assert.equal(child.status, 1);
  assert.equal(report.verification.vitestPassed, true);
  assert.equal(report.verification.artifactStable, false);
  assert.equal(report.verification.inputsStable, true);
  assert.equal(report.artifactTrioAfter.styles.path, path.join(root, "bundle/styles.css"));
  assert.notEqual(report.artifactTrioAfter.styles.sha256, report.inputBinding.artifactTrio.styles.sha256);
  assert.match(report.artifactTrioAfter.tagVerificationError, /does not match the installable trio/);
});

test("UI runner refuses to replace an existing evidence directory", async () => {
  const root = await fixture();
  const first = await run(root);
  const before = await readFile(path.join(first.evidence, "run.json"));
  const child = spawnSync(process.execPath, [path.join(root, "scripts/verify-ui-artifact.mjs"), "--source", "--evidence", first.evidence], {
    cwd: root, encoding: "utf8", timeout: 15000,
  });
  assert.equal(child.status, 2);
  assert.match(child.stderr, /refusing to overwrite/);
  assert.deepEqual(await readFile(path.join(first.evidence, "run.json")), before);
});

test("default installed controls retain the live backup and Library ownership cases", async () => {
  const titles = [
    "G4 Library releases the old file chooser across rebuild and close (mobile=true)",
    "G5 historical ZIP rejects a changed manifest at the selected path before the first write (mobile=false)",
    "G5 rechecks the open removed-book backup card before handing off a prepared ZIP (source missing)",
    "G5 rechecks the open removed-book backup card before handing off a prepared ZIP (other source)",
    "S3B missing source locks the registered single-book backup before task dispatch (mobile=true)",
  ];
  const root = await fixture(titles.map(title => ({ fullName: "Backup UI " + title, status: "passed" })));
  const { report, child } = await run(root, undefined, ["--artifact", artifactPath(root)]);
  assert.equal(report.testReport.selectedPassed, titles.length);
  for (const title of titles) {
    assert.ok(report.inputBinding.requiredArtifactControls.includes(title));
    assert.equal(report.selection.requiredArtifactControls.find(control => control.title === title)?.status, "passed");
  }
  assert.equal(child.status, 1); // The other mandatory controls are absent from this fixture.
  assert.ok(report.selection.missingControls.length);
});

test("UI runner includes all 29 current reader-latency controls in the default source and artifact selections", async () => {
  assert.equal(readerLatencyTitles.length, 29);
  for (const mode of ["source", "artifact"]) {
    const root = await fixture(readerLatencyTitles.map(title => ({ fullName: readerLatencyCaseName(title), status: "passed" })));
    const flags = mode === "source" ? ["--source"] : ["--artifact", artifactPath(root)];
    const { report } = await run(root, undefined, flags);
    assert.equal(report.testReport.selected, 29);
    assert.equal(report.testReport.selectedPassed, 29);
    if (mode === "artifact") {
      for (const title of readerLatencyTitles) {
        assert.equal(report.selection.requiredArtifactControls.find(control => control.title === title)?.status, "passed", title);
      }
      assert.equal(report.status, "FAIL", "metadata fixture omits the older required controls; it must not pass the whole gate");
      assert.ok(report.selection.missingControls.length > 0);
    } else assert.equal(report.status, "PASS");
  }
});

for (const mode of ["source", "artifact"]) {
  const flags = root => mode === "source" ? ["--source"] : ["--artifact", artifactPath(root)];
  test(`UI runner validates all 29 ${mode} controls in an explicitly targeted scope`, async () => {
    const cases = readerLatencyTitles.map(title => ({ fullName: readerLatencyCaseName(title), status: "passed" }));
    cases.push({ fullName: "U2 receipt-key private closure — NOT production evidence", status: "passed" });
    const root = await fixture(cases);
    const { child, report } = await run(root, undefined, [...flags(root), "--focus", "reader-latency"]);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(report.status, "PASS");
    assert.equal(report.mode, mode === "source" ? "source-targeted" : "production-artifact-targeted");
    assert.equal(report.controlFocus, "reader-latency");
    assert.match(report.testScope, /not the full artifact gate/);
    assert.equal(report.testReport.selected, 29);
    assert.equal(report.testReport.selectedPassed, 29);
    assert.equal(report.selection.requiredArtifactControls.length, 29);
    assert.equal(new Set(report.selection.requiredArtifactControls.map(control => control.title)).size, 29);
    assert.deepEqual(report.selection.missingControls, []);
    assert.equal(report.verification.noPrivateSourceHelperCasesSelected, true);
    assert.equal(report.selection.notSelected.length, 1);
  });

  for (const change of ["missing", "skipped", "duplicate", "failed"]) {
    test(`UI runner rejects ${change} required controls in targeted ${mode} verification`, async () => {
      const cases = readerLatencyTitles.map(title => ({ fullName: readerLatencyCaseName(title), status: "passed" }));
      const target = readerLatencyTitles[0];
      if (change === "missing") cases.shift();
      if (change === "duplicate") cases.push({ ...cases[0] });
      if (change === "skipped" || change === "failed") cases[0].status = change;
      const root = await fixture(cases);
      const { child, report } = await run(root, undefined, [...flags(root), "--focus", "reader-latency"]);
      assert.equal(child.status, 1);
      assert.equal(report.status, "FAIL");
      const missing = report.selection.missingControls.find(control => control.title === target);
      assert.ok(missing, target);
      assert.equal(missing.matchingCases.length, change === "missing" ? 0 : change === "duplicate" ? 2 : 1);
      assert.equal(report.verification.inputsStable, true);
    });
  }
}

for (const flags of [
  ["--source", "--focus", "unknown"], ["--source", "--focus"],
  ["--source", "--full", "--focus", "reader-latency"],
  ["--source", "--focus", "reader-latency", "--focus", "reader-latency"],
]) {
  test(`UI runner rejects an invalid focus request: ${flags.join(" ")}`, async () => {
    const root = await fixture();
    const child = spawnSync(process.execPath, [path.join(root, "scripts/verify-ui-artifact.mjs"), ...flags,
      "--evidence", path.join(root, "invalid-evidence")], { cwd: root, encoding: "utf8", timeout: 15000 });
    assert.equal(child.status, 2);
    assert.match(child.stderr, /focus/);
  });
}
