import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { baselineFixtures, collectImportTimings, collectReaderTimings, measure, parseOptions, summarize, verifyCommonFixtureBytes } from "../scripts/measure-g4-performance.mjs";

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const arguments_ = ["--output", "/tmp/g4-new-run", "--artifact", "/tmp/g4-candidate/main.js"];

test("performance aggregation keeps raw samples and computes odd/even median and worst without inventing a budget", () => {
  const raw = [100, 2, 7];
  assert.deepEqual(summarize(raw), { count: 3, median: 7, worst: 100, raw });
  assert.deepEqual(raw, [100, 2, 7]);
  assert.equal(summarize([10, 4]).median, 7);
  for (const invalid of [[], [NaN], [Infinity], [-1], ["3"]]) assert.throws(() => summarize(invalid), /finite and nonnegative/);
});

test("measurement CLI selects fixed profiles and bounds sample counts rather than defining latency limits", () => {
  assert.deepEqual(parseOptions(arguments_), { output: "/tmp/g4-new-run", artifact: "/tmp/g4-candidate/main.js", samples: 3, cycles: 3, profiles: ["ordinary", "large"] });
  assert.deepEqual(parseOptions([...arguments_, "--profiles", "ordinary", "--samples", "1", "--cycles", "2"]).profiles, ["ordinary"]);
  for (const extra of [["--samples", "0"], ["--samples", "11"], ["--samples", "1.5"], ["--cycles", "1"],
    ["--profiles", "ordinary,ordinary"], ["--profiles", "user-vault"], ["--unknown", "value"], ["--samples"]]) {
    assert.throws(() => parseOptions([...arguments_, ...extra]));
  }
  assert.equal(parseOptions([...arguments_, "--baseline", "/tmp/original/report.json"]).baseline, "/tmp/original/report.json");
  for (const baseline of ["", "relative/report.json", "/tmp/../tmp/report.json"]) {
    assert.throws(() => parseOptions([...arguments_, "--baseline", baseline]), /absolute canonical/);
  }
  assert.throws(() => parseOptions([...arguments_, "--baseline"]), /usage/);
  assert.throws(() => parseOptions([...arguments_, "--output", "/tmp/another"]), /duplicate/);
  assert.throws(() => parseOptions(["--output", "relative", "--artifact", "/tmp/main.js"]), /absolute canonical/);
});

test("startup scale selects a bounded book-count gradient without changing the default reader benchmark", () => {
  const startup = parseOptions([...arguments_, "--scenario", "startup"]);
  assert.deepEqual(startup.profiles, ["ordinary"]);
  assert.deepEqual(startup.bookCounts, [2, 20, 100]);
  assert.equal(startup.scenario, "startup");
  assert.deepEqual(parseOptions([...arguments_, "--scenario", "startup", "--book-counts", "2,5", "--profiles", "large"]).bookCounts, [2, 5]);
  assert.equal(parseOptions([...arguments_, "--scenario", "reader"]).scenario, undefined);
  for (const counts of ["", "1", "101", "2,2", "2.5", "2,,20", "NaN"]) {
    assert.throws(() => parseOptions([...arguments_, "--scenario", "startup", "--book-counts", counts]), /book-counts/);
  }
  assert.throws(() => parseOptions([...arguments_, "--book-counts", "2,20"]), /requires the startup/);
  assert.throws(() => parseOptions([...arguments_, "--scenario", "native"]), /scenario/);
});

test("lifecycle sampling is opt-in and reuses fixed profiles without inventing a memory budget", () => {
  const options = parseOptions([...arguments_, "--scenario", "lifecycle", "--cycles", "6"]);
  assert.equal(options.scenario, "lifecycle"); assert.equal(options.cycles, 6);
  assert.deepEqual(options.profiles, ["ordinary", "large"]); assert.equal(options.bookCounts, undefined);
  assert.throws(() => parseOptions([...arguments_, "--scenario", "lifecycle", "--book-counts", "2,20"]), /requires the startup/);
});

test("import timing is opt-in, preserves fixed content profiles and does not enable heap sampling", () => {
  const options = parseOptions([...arguments_, "--scenario", "import"]);
  assert.deepEqual(options, { output: "/tmp/g4-new-run", artifact: "/tmp/g4-candidate/main.js", samples: 3, cycles: 3,
    profiles: ["ordinary", "large"], scenario: "import" });
  assert.equal(parseOptions([...arguments_, "--scenario", "import", "--profiles", "ordinary"]).scenario, "import");
  assert.throws(() => parseOptions([...arguments_, "--scenario", "import", "--book-counts", "2,20"]), /requires the startup/);
  assert.deepEqual(parseOptions(arguments_).profiles, ["ordinary", "large"]);
  assert.equal(parseOptions(arguments_).scenario, undefined);
});

test("import aggregation separates timing and throughput units without requiring or emitting heap samples", () => {
  const report = { scenario: "import", profile: "ordinary", mobile: false,
    metrics: { singleTotalMs: [10, 30], batchTotalMs: [40, 20] }, throughput: { singleFilesPerSecond: [100, 50] } };
  const summary = collectImportTimings([report])["ordinary/desktop-container"];
  assert.deepEqual(summary.timingsMs.singleTotalMs, { count: 2, median: 20, worst: 30, raw: [10, 30] });
  assert.deepEqual(summary.throughput.singleFilesPerSecond, { count: 2, median: 75, lowest: 50, highest: 100, raw: [100, 50] });
  assert.deepEqual(Object.keys(summary).sort(), ["throughput", "timingsMs"]);
  assert.deepEqual(Object.keys(collectImportTimings([{ ...report, mobile: true }])), ["ordinary/mobile-container"]);
  assert.throws(() => collectImportTimings([]), /nonempty import/);
  assert.throws(() => collectImportTimings([{ ...report, scenario: "reader" }]), /nonempty import/);
  assert.throws(() => collectImportTimings([{ ...report, metrics: { singleTotalMs: [NaN] } }]), /finite and nonnegative/);
});

test("reader timing-only explicitly selects the existing flow without resuming memory sampling", () => {
  assert.equal(parseOptions([...arguments_, "--scenario", "reader-timing"]).scenario, "reader-timing");
  assert.deepEqual(parseOptions([...arguments_, "--scenario", "reader-timing"]).profiles, ["ordinary", "large"]);
  assert.equal(parseOptions([...arguments_, "--scenario", "reader"]).scenario, undefined);
  assert.throws(() => parseOptions([...arguments_, "--scenario", "reader-timing", "--book-counts", "2,20"]), /requires the startup/);
});

test("reader timing-only aggregation retains raw durations without accepting or emitting memory fields", () => {
  const report = { scenario: "reader-timing", profile: "large", mobile: true, metrics: { firstReaderReadyMs: 7, reopenedReaderReadyMs: [3, 5] } };
  const result = collectReaderTimings([report])["large/mobile-container"];
  assert.deepEqual(Object.keys(result), ["timingsMs"]);
  assert.deepEqual(result.timingsMs.reopenedReaderReadyMs, { count: 2, median: 4, worst: 5, raw: [3, 5] });
  assert.throws(() => collectReaderTimings([]), /nonempty reader timing/);
  assert.throws(() => collectReaderTimings([{ ...report, scenario: "import" }]), /nonempty reader timing/);
  assert.throws(() => collectReaderTimings([{ ...report, baselineHeap: {} }]), /memory fields/);
});

const sha256 = (raw) => createHash("sha256").update(raw).digest("hex");

test("scale comparison refuses changed UUID paths or common bytes rather than silently comparing new fixtures", () => {
  const first = { path: "ob-ebook/workspace/books/first.json", bytes: 5, sha256: "a".repeat(64) };
  const second = { path: "ob-ebook/workspace/books/second.json", bytes: 7, sha256: "b".repeat(64) };
  const fixtures = { small: { members: [first] }, large: { members: [first, second] } };
  assert.doesNotThrow(() => verifyCommonFixtureBytes(fixtures, ["small", "large"]));
  for (const changed of [{ ...first, path: "ob-ebook/workspace/books/new-id.json" }, { ...first, bytes: 6 }, { ...first, sha256: "c".repeat(64) }]) {
    assert.throws(() => verifyCommonFixtureBytes({ ...fixtures, small: { members: [changed] } }, ["small", "large"]), /byte-for-byte/);
  }
  assert.throws(() => verifyCommonFixtureBytes(fixtures, ["missing"]), /missing/);
});

// Metadata-only integrity fixtures: these are never loaded as an EPUB or executed.
async function metadataBaseline(changeFixture = () => {}, changeReport = () => {}) {
  const root = await mkdtemp(path.join(tmpdir(), "ob-ebook-g4-baseline-"));
  await mkdir(path.join(root, "fixtures"));
  const raw = Buffer.from("isolated metadata fixture\n");
  const member = { path: "ob-ebook/notes/book.md", bytes: raw.length, sha256: sha256(raw), base64: raw.toString("base64") };
  const fingerprint = sha256(JSON.stringify([{ path: member.path, bytes: member.bytes, sha256: member.sha256 }]));
  const fixture = { kind: "g4-performance-fixture", profile: "ordinary", fingerprint, spec: { paragraphs: 24 }, stats: { totalBytes: raw.length }, files: [member] };
  changeFixture(fixture);
  const file = path.join(root, "fixtures", "ordinary.json"), reportPath = path.join(root, "report.json");
  const descriptor = JSON.stringify(fixture);
  await writeFile(file, descriptor);
  const report = { schemaVersion: 1, status: "MEASURED", options: { output: root }, fixtures: {
    ordinary: { path: file, sha256: sha256(descriptor), fingerprint, unexpected: "must not propagate" }
  } };
  changeReport(report);
  await writeFile(reportPath, JSON.stringify(report));
  return { root, file, reportPath, report, fixture };
}

test("baseline reuse validates immutable bytes and returns only bound fixture metadata", async () => {
  const { file, reportPath, report, fixture } = await metadataBaseline();
  const before = await Promise.all([readFile(file), readFile(reportPath)]);
  const reused = baselineFixtures(reportPath, ["ordinary"]);
  assert.deepEqual(reused.ordinary, { path: file, sha256: report.fixtures.ordinary.sha256, fingerprint: fixture.fingerprint,
    spec: fixture.spec, stats: fixture.stats, members: fixture.files.map(({ base64, ...member }) => member),
    reusedFrom: reportPath, baselineReportSha256: sha256(before[1]) });
  assert.deepEqual(await Promise.all([readFile(file), readFile(reportPath)]), before);
  assert.throws(() => baselineFixtures(reportPath, ["large"]), /path or hash mismatch/);
});

test("baseline reuse rejects damaged hashes, identity and unsafe member paths", async () => {
  for (const [changeFixture, changeReport, expected] of [
    [() => {}, (r) => { r.status = "FAILED"; }, /completed owned/],
    [() => {}, (r) => { r.fixtures.ordinary.sha256 = "0".repeat(64); }, /path or hash/],
    [(f) => { f.profile = "large"; }, () => {}, /identity/],
    [(f) => { f.files[0].sha256 = "0".repeat(64); }, () => {}, /member hash/],
    [(f) => { f.files[0].bytes += 1; }, () => {}, /member hash/],
    [(f) => { f.files[0].path = "ob-ebook/notes/other.md"; }, () => {}, /fingerprint/],
    [(f) => { f.files.push({ ...f.files[0] }); }, () => {}, /unsafe/],
    ...["../outside", "ob-ebook/../outside", "ob-ebook//notes/book.md", "ob-ebook/notes\\book.md", "ob-ebook/notes/\u0000.md"].map((unsafe) => [
      (f) => { f.files[0].path = unsafe; }, () => {}, /unsafe/
    ])
  ]) {
    const { reportPath } = await metadataBaseline(changeFixture, changeReport);
    assert.throws(() => baselineFixtures(reportPath, ["ordinary"]), expected);
  }
});

test("baseline reuse refuses symlink reports and descriptors", async () => {
  const { root, reportPath } = await metadataBaseline();
  const linkedReport = path.join(root, "alias.json");
  await symlink(reportPath, linkedReport);
  assert.throws(() => baselineFixtures(linkedReport, ["ordinary"]), /non-symlink/);
  const target = await metadataBaseline(), owner = await metadataBaseline(() => {}, (r) => {
    r.fixtures.ordinary.path = path.join(root, "outside.json");
  });
  assert.throws(() => baselineFixtures(owner.reportPath, ["ordinary"]), /path or hash/);
  // A new owned directory with a linked descriptor must not be mistaken for its target.
  const linkedRoot = await mkdtemp(path.join(tmpdir(), "ob-ebook-g4-baseline-link-"));
  await mkdir(path.join(linkedRoot, "fixtures"));
  const linkedFile = path.join(linkedRoot, "fixtures", "ordinary.json");
  await symlink(target.file, linkedFile);
  const linked = { ...target.report, options: { output: linkedRoot }, fixtures: {
    ordinary: { ...target.report.fixtures.ordinary, path: linkedFile }
  } };
  const linkedPath = path.join(linkedRoot, "report.json");
  await writeFile(linkedPath, JSON.stringify(linked));
  assert.throws(() => baselineFixtures(linkedPath, ["ordinary"]), /path or hash/);
});

test("measurement refuses to reuse an existing directory before fixture generation or execution", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ob-ebook-g4-performance-cli-"));
  const output = path.join(root, "existing"), artifact = path.join(root, "main.js");
  await mkdir(output); await writeFile(path.join(output, "keep.txt"), "Existing evidence must survive.");
  await writeFile(artifact, "// metadata-only fixture; never executed\n");
  await assert.rejects(measure({ output, artifact, samples: 1, cycles: 2, profiles: ["ordinary"] }), /EEXIST/);
  assert.equal(await readFile(path.join(output, "keep.txt"), "utf8"), "Existing evidence must survive.");
  assert.equal(existsSync(path.join(output, "preparation")), false);
});

test("measurement rejects symlink artifact/output parents without touching the target", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ob-ebook-g4-performance-links-"));
  const artifact = path.join(root, "main.js"), linkedArtifact = path.join(root, "linked.js"), linkedParent = path.join(root, "alias");
  await writeFile(artifact, "// metadata-only fixture; never executed\n");
  await symlink(artifact, linkedArtifact); await symlink(root, linkedParent, "dir");
  const output = path.join(root, "new-run");
  await assert.rejects(measure({ output, artifact: linkedArtifact, samples: 1, cycles: 2, profiles: ["ordinary"] }), /non-symlink/);
  assert.equal(existsSync(output), false);
  await assert.rejects(measure({ output: path.join(linkedParent, "new-run"), artifact, samples: 1, cycles: 2, profiles: ["ordinary"] }), /symlinks/);
  assert.equal(existsSync(output), false);
});

test("invalid CLI input exits nonzero and does not create an evidence directory", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ob-ebook-g4-performance-invalid-")), output = path.join(root, "not-created");
  const child = spawnSync(process.execPath, [path.join(project, "scripts/measure-g4-performance.mjs"), "--output", output,
    "--artifact", path.join(root, "not-an-artifact.js"), "--samples", "0"], { cwd: project, encoding: "utf8", timeout: 15000 });
  assert.equal(child.error, undefined); assert.equal(child.status, 1); assert.match(child.stderr, /samples must be/);
  assert.equal(existsSync(output), false);
});
