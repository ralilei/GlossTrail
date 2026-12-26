import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { checkoutHead, verificationDigest } from "./verification-source.mjs";
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { arch, cpus, platform, release, totalmem } from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readerCaseName = "G4 fixed fixture performance through original Reader";
const startupCaseName = "G4 startup scale through original workspace hooks";
const lifecycleCaseName = "G4 bounded task lifecycle through original Library and Reader";
const importCaseName = "G4 fixed fixture import timing through original Library";
const hash = (raw) => createHash("sha256").update(raw).digest("hex");
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
const fileInfo = (file) => { const raw = readFileSync(file); return { path: file, bytes: raw.length, sha256: hash(raw) }; };

export function summarize(values) {
  if (!values.length || values.some((value) => typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
    throw new Error("performance samples must be nonempty, finite and nonnegative");
  }
  const ordered = [...values].sort((a, b) => a - b), middle = Math.floor(ordered.length / 2);
  return { count: values.length, median: ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2,
    worst: ordered.at(-1), raw: values };
}

export function parseOptions(argv) {
  const options = { samples: 3, cycles: 3, profiles: ["ordinary", "large"] }, seen = new Set();
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index], value = argv[index + 1];
    if (!["--output", "--artifact", "--samples", "--cycles", "--profiles", "--baseline", "--scenario", "--book-counts"].includes(name) || value === undefined) {
      throw new Error("usage: measure-g4-performance.mjs --output <new absolute directory> --artifact <main.js> [--profiles ordinary,large] [--samples 3] [--cycles 3] [--baseline <previous report.json>] [--scenario startup --book-counts 2,20,100 | --scenario lifecycle | --scenario import | --scenario reader-timing]");
    }
    const key = name.slice(2);
    if (seen.has(name)) throw new Error(`duplicate option: ${name}`);
    seen.add(name);
    options[key] = key === "profiles" ? value.split(",") : ["samples", "cycles"].includes(key) ? Number(value) : value;
  }
  if (!options.output || !options.artifact || !path.isAbsolute(options.output) || path.resolve(options.output) !== options.output
    || !path.isAbsolute(options.artifact) || path.resolve(options.artifact) !== options.artifact) throw new Error("output/artifact must be absolute canonical paths");
  if (!Number.isInteger(options.samples) || options.samples < 1 || options.samples > 10
    || !Number.isInteger(options.cycles) || options.cycles < 2 || options.cycles > 10) throw new Error("samples must be 1..10 and cycles 2..10 (tool bounds, not performance budgets)");
  if (!options.profiles.length || new Set(options.profiles).size !== options.profiles.length
    || options.profiles.some((name) => !["ordinary", "large"].includes(name))) throw new Error("profiles must be unique ordinary/large names");
  if (seen.has("--baseline") && (!path.isAbsolute(options.baseline) || path.resolve(options.baseline) !== options.baseline)) throw new Error("baseline must be an absolute canonical report path");
  if (seen.has("--scenario") && !["reader", "startup", "lifecycle", "import", "reader-timing"].includes(options.scenario)) throw new Error("scenario must be reader, startup, lifecycle, import or reader-timing");
  if (seen.has("--book-counts") && options.scenario !== "startup") throw new Error("book-counts requires the startup scenario");
  const bookCounts = seen.has("--book-counts") ? options["book-counts"].split(",").map(Number) : [2, 20, 100];
  if (options.scenario === "startup" && (!bookCounts.length || new Set(bookCounts).size !== bookCounts.length
    || bookCounts.some((count) => !Number.isSafeInteger(count) || count < 2 || count > 100))) throw new Error("book-counts must be unique integers in 2..100 (synthetic tool bound)");
  // Startup scale holds per-book content fixed unless the caller explicitly selects another profile.
  if (options.scenario === "startup" && !seen.has("--profiles")) options.profiles = ["ordinary"];
  return { output: options.output, artifact: options.artifact, samples: options.samples, cycles: options.cycles, profiles: options.profiles,
    ...(options.baseline ? { baseline: options.baseline } : {}),
    ...(options.scenario === "startup" ? { scenario: "startup", bookCounts } : {}),
    ...(options.scenario === "lifecycle" ? { scenario: "lifecycle" } : {}),
    ...(options.scenario === "import" ? { scenario: "import" } : {}),
    ...(options.scenario === "reader-timing" ? { scenario: "reader-timing" } : {}) };
}

// Reuse the original run's owned descriptors read-only, including UUIDs and timestamps.
// A remeasurement report points back to that original run; it is not a new fixture owner.
export function baselineFixtures(reportPath, profiles) {
  if (realpathSync(reportPath) !== reportPath || !lstatSync(reportPath).isFile()) throw new Error("baseline report must be a regular non-symlink file");
  const baseline = json(reportPath), directory = path.dirname(reportPath);
  if (baseline.schemaVersion !== 1 || baseline.status !== "MEASURED" || baseline.options?.output !== directory) throw new Error("not a completed owned measurement report");
  return Object.fromEntries(profiles.map((profile) => {
    const previous = baseline.fixtures?.[profile], file = path.join(directory, "fixtures", `${profile}.json`);
    if (previous?.path !== file || realpathSync(file) !== file || !lstatSync(file).isFile() || hash(readFileSync(file)) !== previous.sha256) throw new Error("baseline fixture path or hash mismatch");
    const fixture = json(file);
    if (fixture.kind !== "g4-performance-fixture" || fixture.profile !== profile || fixture.fingerprint !== previous.fingerprint
      || !Array.isArray(fixture.files) || !fixture.files.length) throw new Error("baseline fixture identity mismatch");
    const seen = new Set();
    const members = fixture.files.map((member) => {
      if (typeof member.path !== "string" || !member.path.startsWith("ob-ebook/") || member.path.split("/").some((part) => !part || part === "." || part === "..")
        || Array.from(member.path).some(c => c === "\\" || c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) || seen.has(member.path) || typeof member.base64 !== "string") throw new Error("unsafe baseline fixture member");
      seen.add(member.path);
      const raw = Buffer.from(member.base64, "base64");
      if (raw.length !== member.bytes || hash(raw) !== member.sha256) throw new Error("baseline fixture member hash mismatch");
      return { path: member.path, bytes: member.bytes, sha256: member.sha256 };
    });
    if (hash(Buffer.from(JSON.stringify(members))) !== previous.fingerprint) throw new Error("baseline fixture fingerprint mismatch");
    return [profile, { path: file, sha256: previous.sha256, fingerprint: previous.fingerprint,
      spec: fixture.spec, stats: fixture.stats, members, reusedFrom: reportPath, baselineReportSha256: hash(readFileSync(reportPath)) }];
  }));
}

export function verifyCommonFixtureBytes(fixtures, keys) {
  const groups = keys.map((key) => fixtures[key]?.members);
  if (!groups.length || groups.some((members) => !Array.isArray(members) || !members.length)) throw new Error("missing scale fixture members");
  const largest = new Map([...groups].sort((a, b) => b.length - a.length)[0].map((member) => [member.path, member]));
  for (const members of groups) for (const member of members) {
    const common = largest.get(member.path);
    if (!common || common.bytes !== member.bytes || common.sha256 !== member.sha256) throw new Error("scale fixtures must preserve every common file byte-for-byte");
  }
}

function inputFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`measurement input cannot be a symlink: ${file}`);
    return entry.isDirectory() ? inputFiles(file) : [file];
  });
}
function inputs() {
  return [...new Set([...inputFiles(path.join(project, "src")),
    ...inputFiles(path.join(project, "tests/helpers")), ...["tests/g3-p0-plugin-flow.test.ts", "scripts/measure-g4-performance.mjs",
      "scripts/verification-source.mjs",
      "scripts/verify-ui-artifact.vitest.config.mjs", "package.json", "package-lock.json", "manifest.json", "styles.css", "tsconfig.json", "esbuild.config.mjs"]
      .map((file) => path.join(project, file))])].sort().map(fileInfo);
}
function stable(files) {
  return files.every((previous) => { const current = fileInfo(previous.path); return current.bytes === previous.bytes && current.sha256 === previous.sha256; });
}

async function fixtures(output, selections) {
  const preparation = path.join(output, "preparation"); mkdirSync(preparation);
  const bundle = path.join(preparation, "fixtures.cjs");
  await build({ entryPoints: [path.join(project, "tests/helpers/g4-performance-fixtures.ts")], outfile: bundle,
    bundle: true, platform: "node", mainFields: ["module", "main"], format: "cjs", target: "node24", logLevel: "silent" });
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const globals = ["window", "document", "DOMParser", "Node", "Element", "HTMLElement", "NodeFilter"];
  const descriptors = globals.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  for (const name of globals) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: name === "window" ? dom.window : dom.window[name] });
  try {
    const { G4_PERFORMANCE_PROFILES, createG4PerformanceFixture, selectG4PerformanceBooks } = createRequire(import.meta.url)(bundle);
    const directory = path.join(output, "fixtures"); mkdirSync(directory);
    const result = {}, corpora = new Map();
    for (const { key: profile, baseProfile, bookCount } of selections) {
      if (!corpora.has(baseProfile)) {
        const maximum = Math.max(...selections.filter((item) => item.baseProfile === baseProfile).map((item) => item.bookCount));
        corpora.set(baseProfile, await createG4PerformanceFixture(G4_PERFORMANCE_PROFILES[baseProfile], maximum));
      }
      const corpus = corpora.get(baseProfile), fixture = selectG4PerformanceBooks(corpus, bookCount);
      const members = fixture.files.map(({ path: member, bytes }) => ({ path: member, bytes: bytes.length, sha256: hash(bytes), base64: Buffer.from(bytes).toString("base64") }));
      const fingerprint = hash(Buffer.from(JSON.stringify(members.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })))));
      const note = fixture.files.find((file) => file.path === fixture.notePath);
      const descriptor = { kind: "g4-performance-fixture", profile, spec: G4_PERFORMANCE_PROFILES[baseProfile], fingerprint,
        corpusBookCount: corpus.stats.bookCount,
        bookId: fixture.bookId, otherBookId: fixture.otherBookId, annotationId: fixture.annotationId, notePath: fixture.notePath,
        stats: fixture.stats, freeAreaSha256: hash(note.bytes.subarray(-fixture.stats.freeAreaBytes)), files: members };
      const file = path.join(directory, `${profile}.json`); writeJson(file, descriptor);
      result[profile] = { path: file, sha256: hash(readFileSync(file)), fingerprint, spec: descriptor.spec, stats: descriptor.stats,
        members: members.map(({ base64, ...member }) => member) };
    }
    return result;
  } finally {
    dom.window.close();
    for (const [name, descriptor] of descriptors) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else Reflect.deleteProperty(globalThis, name); }
  }
}

export function collectImportTimings(reports) {
  if (!reports.length || reports.some((report) => report.scenario !== "import")) throw new Error("expected nonempty import timing reports");
  const summary = {};
  for (const report of reports) {
    const key = `${report.profile}/${report.mobile ? "mobile-container" : "desktop-container"}`;
    const group = summary[key] ||= { timingsMs: {}, throughput: {} };
    for (const [field, values] of [["timingsMs", report.metrics], ["throughput", report.throughput]]) {
      for (const [metric, raw] of Object.entries(values)) {
        group[field][metric] ||= [];
        group[field][metric].push(...(Array.isArray(raw) ? raw : [raw]));
      }
    }
  }
  for (const group of Object.values(summary)) for (const field of ["timingsMs", "throughput"]) {
    group[field] = Object.fromEntries(Object.entries(group[field]).map(([metric, values]) => {
      const stats = summarize(values);
      return [metric, field === "throughput" ? { count: stats.count, median: stats.median,
        lowest: Math.min(...values), highest: stats.worst, raw: stats.raw } : stats];
    }));
  }
  return summary;
}

export function collectReaderTimings(reports) {
  if (!reports.length || reports.some((report) => report.scenario !== "reader-timing")) throw new Error("expected nonempty reader timing reports");
  if (reports.some((report) => "baselineHeap" in report || report.cycles?.some((cycle) => "openedHeap" in cycle || "closedHeap" in cycle))) {
    throw new Error("reader timing-only reports must not contain memory fields");
  }
  const summary = {};
  for (const report of reports) {
    const key = `${report.profile}/${report.mobile ? "mobile-container" : "desktop-container"}`;
    const group = summary[key] ||= { timingsMs: {} };
    for (const [metric, raw] of Object.entries(report.metrics)) (group.timingsMs[metric] ||= []).push(...(Array.isArray(raw) ? raw : [raw]));
  }
  for (const group of Object.values(summary)) group.timingsMs = Object.fromEntries(Object.entries(group.timingsMs).map(([metric, raw]) => [metric, summarize(raw)]));
  return summary;
}

function collect(reports) {
  const summary = {};
  for (const report of reports) {
    const key = `${report.profile}/${report.mobile ? "mobile-container" : "desktop-container"}`;
    summary[key] ||= { timingsMs: {}, closedHeapUsedBytes: [], closedRssBytes: [], forcedGc: true, releaseTrends: [] };
    const group = summary[key];
    group.releaseTrends.push({ sampleIndex: report.sampleIndex, baselineHeapUsedBytes: report.baselineHeap.heapUsedBytes,
      closedHeapUsedBytes: report.cycles.map((cycle) => cycle.closedHeap.heapUsedBytes),
      closedHeapDeltaFromBaselineBytes: report.cycles.map((cycle) => cycle.closedHeap.heapUsedBytes - report.baselineHeap.heapUsedBytes) });
    for (const [metric, value] of Object.entries(report.metrics)) {
      group.timingsMs[metric] ||= [];
      group.timingsMs[metric].push(...(Array.isArray(value) ? value : [value]));
    }
    for (const cycle of report.cycles) {
      group.closedHeapUsedBytes.push(cycle.closedHeap.heapUsedBytes); group.closedRssBytes.push(cycle.closedHeap.rssBytes);
      group.forcedGc &&= cycle.closedHeap.forcedGc;
    }
  }
  for (const group of Object.values(summary)) {
    group.timingsMs = Object.fromEntries(Object.entries(group.timingsMs).map(([metric, values]) => [metric, summarize(values)]));
    group.closedHeapUsedBytes = summarize(group.closedHeapUsedBytes); group.closedRssBytes = summarize(group.closedRssBytes);
  }
  return summary;
}

export async function measure(options) {
  if (realpathSync(path.dirname(options.output)) !== path.dirname(options.output)) throw new Error("output parent cannot contain symlinks");
  if (!lstatSync(options.artifact).isFile() || realpathSync(options.artifact) !== options.artifact) throw new Error("artifact must be a regular non-symlink file");
  // New directory only: never reset/overwrite a previous run or a user Vault.
  mkdirSync(options.output);
  const artifact = fileInfo(options.artifact), before = inputs();
  const head = checkoutHead(project);
  const sourceInputsSha256 = verificationDigest(project, before);
  const environment = { node: process.version, platform: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model,
    logicalCpus: cpus().length, totalMemoryBytes: totalmem(), dependencies: Object.fromEntries(["esbuild", "vitest", "jsdom", "typescript"]
      .map((name) => [name, json(path.join(project, "node_modules", name, "package.json")).version])) };
  const report = { schemaVersion: 1, status: "RUNNING", startedAt: new Date().toISOString(), options, environment,
    inputBinding: { head, sourceInputsSha256, files: before, artifact, ...(options.baseline ? { baselineReport: fileInfo(options.baseline) } : {}) }, fixtures: {}, samples: [], summary: {},
    qualification: { performanceBudget: "TBD — no numeric PASS threshold", native: "NOT-RUN", renderer: "BLOCKED-tool — not invoked",
      scope: "Production artifact in Node/JSDOM with SDK-shaped memory Vault and synthetic geometry",
      fixtures: options.baseline ? "Read-only reuse of the original completed run's exact fixture bytes; original report and descriptors hash-bound" : "New fixed-profile synthetic fixture snapshots",
      coldMeaning: options.scenario === "import" ? "Each timed batch starts after initialization in a fresh empty SDK-shaped workspace; no device/OS/disk cold claim"
        : options.scenario === "startup" ? "First plugin construction in each new worker; module read/VM compile/evaluation measured separately; no device/OS/disk cold claim"
          : "First plugin/open in each new Vitest worker after module/JSDOM setup; not device/OS cold startup",
      warmMeaning: options.scenario === "import" ? "Repeated fresh-workspace batches in the same worker; not a native cold/warm cache comparison"
        : "New plugin over identical baseline bytes in the same worker; not disk-cache measurement",
      ...(options.scenario === "startup" ? { startupMeaning: "SDK-shaped serial restore hooks then layout-ready; ready means actual list DOM or Reader layout, never shell return; no real paint/first-frame claim",
        stageMeaning: "Nested phase durations overlap; do not sum them into native startup. Module model setup is reported separately from byte read/VM compile/evaluation",
        scaleMeaning: "Book-count subsets of one generated corpus per content profile; common files including target Markdown keep identical bytes/UUIDs/timestamps. Non-target books have no annotations. Not a real-world capacity guarantee" } : {}),
      ...(options.scenario === "lifecycle" ? { lifecycleMeaning: "Observed Window tasks settle by actual completion/cancellation; immediate and quiescent samples remain separate; no global cleanup or arbitrary sleep",
        weakReferenceMeaning: "WeakRef/scalar handoff after each owned host frame returns; known JSDOM selector retention remains; no final-root or zero-leak claim" } : {}),
      ...(options.scenario === "import" ? { importMeaning: "Real Library file-change event through original serial import and completed list DOM; fixed one-file and two-file batches, initialization excluded",
        fixtureUse: "Only the original workspace marker and the two distinct EPUB source byte streams are used; stored annotations/notes are not imported; new output identities/timestamps are generated by the original service",
        stageMeaning: "File read, metadata inspection, importBook and Library refresh are nested observations; do not sum them into total or Native disk time" } : {}),
      ...(options.scenario === "reader-timing" ? { timingOnlyMeaning: "Existing Reader open, note-save and external-change flow; no heap/RSS/WeakRef or forced GC; per-phase test-observer cleanup and one event-turn remain outside measured endpoints",
        observedProjectionMeaning: "External modify to observed projection includes the existing assertion polling detection delay; not an exact paint or Native completion timestamp" } : {}),
      memoryMeaning: ["import", "reader-timing"].includes(options.scenario) ? "Not sampled; memory investigation is paused by user request; no forced GC or memory diagnostics in this scenario"
        : "Process-wide heap/RSS includes fixture/test infrastructure; raw per-cycle trend retained; no zero-leak conclusion",
      artifactProvenance: "The caller supplies a frozen build; hash/input binding alone does not prove its original build provenance",
      excluded: ["Native layout/IME/safe-area", "real disk/autosave", "cross-device", "FB2/PDF", "backup/restore", "budget approval"] } };
  writeJson(path.join(options.output, "inputs-before.json"), report.inputBinding);
  try {
    const selections = options.profiles.flatMap((baseProfile) => (options.scenario === "startup" ? options.bookCounts : [2])
      .map((bookCount) => ({ baseProfile, bookCount, key: bookCount === 2 ? baseProfile : `${baseProfile}-books-${bookCount}` })));
    const caseName = options.scenario === "startup" ? startupCaseName : options.scenario === "lifecycle" ? lifecycleCaseName
      : options.scenario === "import" ? importCaseName : readerCaseName;
    report.fixtures = options.baseline ? baselineFixtures(options.baseline, selections.map(({ key }) => key)) : await fixtures(options.output, selections);
    if (options.scenario === "startup") for (const baseProfile of options.profiles) {
      verifyCommonFixtureBytes(report.fixtures, selections.filter((item) => item.baseProfile === baseProfile).map(({ key }) => key));
    }
    const workers = path.join(options.output, "workers"); mkdirSync(workers);
    for (const { key: profile, bookCount } of selections) for (const mobile of [false, true]) for (let sampleIndex = 0; sampleIndex < options.samples; sampleIndex++) {
      const sampleRoot = path.join(workers, `${profile}-${mobile ? "mobile" : "desktop"}-${sampleIndex}`); mkdirSync(sampleRoot);
      const trace = path.join(sampleRoot, "traces"); mkdirSync(trace);
      const baseline = report.fixtures[profile];
      if (hash(readFileSync(baseline.path)) !== baseline.sha256) throw new Error("fixture changed before measurement");
      const config = { kind: "g4-performance-sample", profile, mobile, sampleIndex, cycles: options.cycles,
        ...(options.scenario === "startup" ? { scenario: "startup", bookCount } : {}),
        ...(options.scenario === "lifecycle" ? { scenario: "lifecycle" } : {}),
        ...(options.scenario === "import" ? { scenario: "import" } : {}),
        ...(options.scenario === "reader-timing" ? { scenario: "reader-timing" } : {}),
        fixturePath: baseline.path, fixtureFingerprint: baseline.fingerprint };
      const configPath = path.join(sampleRoot, "config.json"); writeJson(configPath, config);
      const command = [path.join(project, "node_modules/vitest/vitest.mjs"), "run", "--config", path.join(project, "scripts/verify-ui-artifact.vitest.config.mjs"),
        ...(["import", "reader-timing"].includes(options.scenario) ? [] : ["--execArgv=--expose-gc"]), "--no-cache", "--no-fsModuleCache", "-t", caseName,
        "--reporter=json", "--outputFile", path.join(sampleRoot, "vitest.json")];
      const child = spawnSync(process.execPath, command, { cwd: project, encoding: "utf8", timeout: 360000, maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, OB_EBOOK_G4_PERF_CONFIG: configPath, OB_EBOOK_G3_ARTIFACT_PATH: options.artifact,
          OB_EBOOK_G3_P0_TRACE_DIR: trace, OB_EBOOK_G3_VITEST_CACHE_DIR: path.join(sampleRoot, "cache"),
          OB_EBOOK_G3_VITEST_FS_CACHE_DIR: path.join(sampleRoot, "modules"), NO_UPDATE_NOTIFIER: "1" } });
      writeFileSync(path.join(sampleRoot, "stdout.log"), child.stdout || "", { flag: "wx" });
      writeFileSync(path.join(sampleRoot, "stderr.log"), child.stderr || "", { flag: "wx" });
      report.samples.push({ profile, mobile, sampleIndex, directory: sampleRoot, exitCode: child.status, signal: child.signal, error: child.error?.message || null });
      if (child.status !== 0 || child.error) throw new Error(`measurement worker failed: ${path.basename(sampleRoot)}`);
      const tests = json(path.join(sampleRoot, "vitest.json"));
      const selected = tests.testResults.flatMap((suite) => suite.assertionResults || []).filter((test) => test.fullName.includes(caseName));
      if (!tests.success || tests.numPassedTests !== 1 || selected.length !== 1 || selected[0].status !== "passed") throw new Error("performance case did not execute uniquely and pass its integrity checks");
      const sample = json(path.join(sampleRoot, "sample.json"));
      if (sample.status !== "MEASURED" || sample.mode !== "production-artifact/fake-host" || sample.fixtureFingerprint !== baseline.fingerprint
        || sample.profile !== profile || sample.mobile !== mobile || sample.sampleIndex !== sampleIndex || sample.cycles.length !== options.cycles) throw new Error("sample identity/scope mismatch");
      if (options.scenario === "startup" && (sample.scenario !== "startup" || sample.bookCount !== bookCount
        || sample.integrity?.allFixtureBytesUnchanged !== true || sample.integrity?.preLayoutVaultIo !== 0
        || sample.integrity?.startupWrites !== 0 || sample.integrity?.networkRequests !== 0
        || sample.integrity?.actualListAndReaderReady !== true || sample.integrity?.ownedResourcesAfterUnload !== 0)) throw new Error("startup sample integrity/scope mismatch");
      if (options.scenario === "lifecycle" && (sample.scenario !== "lifecycle" || sample.libraryCycles?.length !== options.cycles
        || sample.serviceCycles?.length !== options.cycles || sample.integrity?.fixtureBytesUnchanged !== true || sample.integrity?.networkRequests !== 0
        || sample.integrity?.observedTasksAtEnd !== 0)) throw new Error("lifecycle sample integrity/scope mismatch");
      if (options.scenario === "import" && (sample.scenario !== "import" || sample.memorySampling !== false
        || "baselineHeap" in sample || sample.cycles.some((cycle) => "closedHeap" in cycle
          || cycle.single?.inputFiles !== 1 || cycle.single?.importedBooks !== 1
          || cycle.batch?.inputFiles !== 2 || cycle.batch?.importedBooks !== 2)
        || sample.integrity?.completedBatches !== options.cycles * 2 || sample.integrity?.importedBooks !== options.cycles * 3
        || sample.integrity?.sourceBytesUnchanged !== true || sample.integrity?.originalBatchAndListReady !== true
        || sample.integrity?.markerAndNonTargetBytesUnchanged !== true || sample.integrity?.networkRequests !== 0)) throw new Error("import sample integrity/scope mismatch");
      if (options.scenario === "reader-timing" && (sample.scenario !== "reader-timing" || sample.memorySampling !== false
        || "baselineHeap" in sample || sample.cycles.some((cycle) => "openedHeap" in cycle || "closedHeap" in cycle)
        || sample.integrity?.nonTargetFilesUnchanged !== true || sample.integrity?.exactTargetedMarkdownDiff !== true
        || sample.integrity?.freeAreaPreserved !== true || sample.integrity?.networkRequests !== 0)) throw new Error("reader timing-only sample integrity/scope mismatch");
      const traceDirs = readdirSync(trace).filter((name) => name.startsWith("p0-traces-"));
      if (traceDirs.length !== 1) throw new Error("missing/ambiguous artifact initialization evidence");
      const initialization = json(path.join(trace, traceDirs[0], "artifact-initialization.json"));
      if (initialization.status !== "PASS" || initialization.sha256 !== artifact.sha256
        || !Array.isArray(initialization.bridgedExternals) || !initialization.bridgedExternals.length
        || initialization.bridgedExternals.some(name => name !== "obsidian")
        || !Array.isArray(initialization.rejectedExternals) || initialization.rejectedExternals.includes("obsidian")) {
        throw new Error("artifact identity or external policy mismatch");
      }
      if (hash(readFileSync(baseline.path)) !== baseline.sha256 || !stable([artifact])) throw new Error("fixture/artifact changed during measurement");
      process.stdout.write(`Measured ${profile} ${mobile ? "mobile" : "desktop"} sample ${sampleIndex + 1}/${options.samples}` + "\n");
    }
    const samples = report.samples.map((sample) => json(path.join(sample.directory, "sample.json")));
    report.summary = options.scenario === "import" ? collectImportTimings(samples)
      : options.scenario === "reader-timing" ? collectReaderTimings(samples) : collect(samples);
    report.status = "MEASURED";
  } catch (error) { report.status = "FAILED"; report.error = String(error?.stack || error); }
  finally {
    report.finishedAt = new Date().toISOString();
    try {
      report.inputsStable = stable(before) && verificationDigest(project, inputs()) === sourceInputsSha256
        && stable([artifact, ...(report.inputBinding.baselineReport ? [report.inputBinding.baselineReport] : [])])
        && checkoutHead(project) === head;
    } catch {
      report.inputsStable = false;
    }
    if (!report.inputsStable) { report.status = "FAILED"; report.inputError = "source/build/helper/measurement inputs or artifact changed"; }
    writeJson(path.join(options.output, "report.json"), report);
  }
  if (report.status !== "MEASURED") throw new Error(`${report.error || report.inputError}; evidence: ${options.output}`);
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  Promise.resolve().then(() => measure(parseOptions(process.argv.slice(2)))).then((report) => {
    process.stdout.write(JSON.stringify({ status: report.status, evidence: report.options.output, samples: report.samples.length,
      artifactSha256: report.inputBinding.artifact.sha256, groups: Object.keys(report.summary), qualification: report.qualification }, null, 2) + "\n");
  }).catch((error) => { console.error(`G4 measurement failed: ${error.message}`); process.exitCode = 1; });
}
