import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { attachBuildInputReceipt, blankBuildTag, readArtifactTrio, sha256, stampBuild, verifyBuildInputReceipt,
  verifyBuildTag } from "../scripts/package-identity.mjs";

const source = fileURLToPath(new URL("../", import.meta.url));
const trioNames = ["main.js", "manifest.json", "styles.css"];

async function snapshot(t) {
  const target = await mkdtemp(join(process.env.GLOSSTRAIL_BUILD_TEST_DIR ?? tmpdir(), "glosstrail-notices-"));
  t.after(() => rm(target, { recursive: true, force: true }));
  // This is an independently located build root. A symlink to node_modules
  // would change which physical input paths esbuild reports.
  for (const file of ["src", "scripts", "assets/initialization-sample", "third-party", "node_modules", "LICENSE", "NOTICE.md", "esbuild.config.mjs",
    "package.json", "package-lock.json", "manifest.json", "styles.css", "versions.json", "tsconfig.json"]) {
    await cp(join(source, file), join(target, file), {
      recursive: true, mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true,
    });
  }
  return target;
}

const run = (root, args) => spawnSync(process.execPath, args, {
  cwd: root, encoding: "utf8", env: { ...process.env, GLOSSTRAIL_BUILD_METAFILE: "graph.json" },
});
const build = root => run(root, ["esbuild.config.mjs", "production"]);
const pack = root => run(root, ["scripts/package-dist.mjs"]);
const succeeded = result => assert.equal(result.status, 0, result.stderr);
const failed = (result, message) => {
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, message);
};

async function distSnapshot(root) {
  assert.deepEqual((await readdir(join(root, "dist"))).sort(), trioNames);
  return Promise.all(trioNames.map(async name => sha256(await readFile(join(root, "dist", name)))));
}

test("production notices, exact inputs and installable bytes remain bound across independent builds", { timeout: 120_000 }, async t => {
  const first = await snapshot(t);
  const second = await snapshot(t);
  for (const root of [first, second]) {
    succeeded(build(root));
    succeeded(pack(root));
  }
  const target = file => join(first, file);
  const lastGood = await distSnapshot(first);
  assert.deepEqual(await distSnapshot(second), lastGood);
  assert.deepEqual(await readFile(target("graph.json")), await readFile(join(second, "graph.json")));
  const { js, manifest, styles, tag } = readArtifactTrio(target("dist/main.js"));
  const originalJs = js.toString("utf8");
  assert.doesNotMatch(originalJs, /\b(?:new\s+Function|eval)\s*\(/);
  assert.match(originalJs, /setImmediate requires a function/);
  assert.doesNotMatch(originalJs, /console\.(?:debug|log|info)\s*\(|ob-ebook: |\[ob-ebook:i18n\]|ObEbookPlugin|__OB_EBOOK_BUILD_TAG__|ob-build-sha256:|ob-ebook build inputs v1/);
  for (const marker of ["glosstrail-build-sha256:", "GlossTrail:", "ob-ebook:note", "ob-ebook:annotation", "ob-ebook-open"]) {
    assert.ok(originalJs.includes(marker), marker);
  }
  const receipt = verifyBuildInputReceipt(originalJs, manifest, styles, { required: true });
  const inventory = JSON.parse(await readFile(target("third-party/components.json")));
  const graph = JSON.parse(await readFile(target("graph.json")));
  assert.ok(Object.keys(graph.inputs).every(file => receipt.files.includes(file)));
  // Source utilities still recognize historical Markdown, but have no consumers
  // in the shipping UI. Revisit the inventory if that changes.
  // With the pinned compiler the import leaves an empty ESM initializer.
  // Verify its entire contribution, including the byte count, if emitted.
  const contribution = graph.outputs["main.js"].inputs["src/i18n/content/ru.ts"]?.bytesInOutput ?? 0;
  if (contribution) {
    const empty = originalJs.match(/var init_ru\d*=__esm\(\{"src\/i18n\/content\/ru\.ts"\(\)\{"use strict"\}\}\);/);
    assert.ok(empty, "unexpected runtime code in the historical catalog");
    assert.equal(contribution, Buffer.byteLength(empty[0]));
  }
  assert.doesNotMatch(originalJs, /\b(?:RU_CONTENT_CATALOG|PRODUCTION_CONTENT_CATALOGS|contentTextVariants)\b/);
  assert.deepEqual(new Set(graph.outputs["main.js"].imports.map(item => item.path)), new Set(["obsidian"]));
  assert.deepEqual(Object.keys(graph.inputs).filter(file => file.startsWith("node_modules/")).sort(),
    inventory.bundles.map(pin => pin.path).sort());

  await t.test("the installed JS carries complete applicable license sections before the input receipt", async () => {
    const start = "/*! @license GlossTrail distribution notices\n";
    assert.ok(originalJs.startsWith(start));
    const header = originalJs.slice(start.length, originalJs.indexOf("*/"));
    const licenses = ["LICENSE", ...Object.values(inventory.packages).map(pin => pin.notice.path),
      inventory.zip.pako.notice.path, inventory.zip.pako.zlibNotice.path,
      inventory.zip.browserPack.notice.path, inventory.lucide.notice.path];
    for (const file of licenses) {
      let contents = await readFile(target(file), "utf8");
      if (file.endsWith("/jszip/LICENSE.markdown")) contents = contents.slice(0, contents.indexOf("\nGPL version 3\n"));
      assert.ok(header.includes(contents), file);
    }
    assert.match(header, /pako@1\.0\.5 in JSZip/);
    assert.ok(!header.includes("pako@1.0.11") && !header.includes("GNU GENERAL PUBLIC LICENSE"));
    for (const { icon, source, license } of inventory.lucide.reader.icons) {
      assert.ok(header.includes("Lucide " + icon + " — " + license + "\n" + source));
    }
    assert.match(header, /Redistributions in binary form/);
    assert.ok(!/createElement\(["']script["']\)/.test(originalJs));
    assert.equal(verifyBuildTag(originalJs, manifest, styles), tag);
  });

  await t.test("Sync Standard limit counts all bytes and preserves the last good dist on rejection", async () => {
    const limit = 5_000_000;
    assert.ok(js.byteLength < limit);
    const body = originalJs.slice(0, originalJs.lastIndexOf("\n/* glosstrail build inputs v1\n")).replace(tag, blankBuildTag);
    // Padding precedes the receipt. Recompute both identities so only the byte limit can reject the bundle.
    for (const size of [limit - 1, limit, limit + 1]) {
      const padded = body + " ".repeat(size - js.byteLength);
      const candidate = stampBuild(attachBuildInputReceipt(padded, manifest, styles, receipt.files,
        receipt.inputsSha256), manifest, styles);
      assert.equal(Buffer.byteLength(candidate), size);
      await writeFile(target("main.js"), candidate);
      if (size < limit) {
        succeeded(pack(first));
        assert.equal(sha256(await readFile(target("dist/main.js"))), sha256(candidate));
        await writeFile(target("main.js"), js);
        succeeded(pack(first));
      } else {
        failed(pack(first), /main\.js must be smaller than 5000000 bytes/);
      }
      assert.deepEqual(await distSnapshot(first), lastGood);
    }
    await writeFile(target("main.js"), js);
  });

  await t.test("public re-stamping cannot bless stale input evidence after installed bytes change", async () => {
    const retag = (script, metadata, css) => stampBuild(script.replace(tag, blankBuildTag), metadata, css);
    const noticeEnd = originalJs.indexOf("*/\n") + 3;
    for (const [code, metadata, css] of [
      [originalJs.replace("THIS IS A GENERATED/BUNDLED FILE BY ESBUILD", "THIS FILE WAS EDITED"), manifest, styles],
      [originalJs.slice(noticeEnd), manifest, styles],
      [originalJs, Buffer.concat([manifest, Buffer.from("\n")]), styles],
      [originalJs, manifest, Buffer.concat([styles, Buffer.from("\n")])],
    ]) {
      // Deliberately model someone updating the normal diagnostic tag while
      // leaving the original production receipt in place.
      const changed = retag(code, metadata, css);
      assert.equal(verifyBuildTag(changed, metadata, css).length, tag.length);
      await writeFile(target("main.js"), changed);
      await writeFile(target("manifest.json"), metadata);
      await writeFile(target("styles.css"), css);
      assert.throws(() => readArtifactTrio(target("main.js")), /receipt does not match/);
      failed(pack(first), /receipt does not match/);
      assert.deepEqual(await distSnapshot(first), lastGood);
    }
    await writeFile(target("main.js"), js);
    await writeFile(target("manifest.json"), manifest);
    await writeFile(target("styles.css"), styles);
  });

  await t.test("recreating both receipts after stripping one notice cannot produce a valid package", async () => {
    const checked = originalJs.slice(0, originalJs.lastIndexOf("\n/* glosstrail build inputs v1\n"));
    const required = await readFile(target(inventory.lucide.notice.path), "utf8");
    const altered = checked.replace(required, "").replace(tag, blankBuildTag);
    assert.ok(altered.length < checked.length);
    const updated = stampBuild(attachBuildInputReceipt(altered, manifest, styles, receipt.files,
      receipt.inputsSha256), manifest, styles);
    verifyBuildTag(updated, manifest, styles);
    verifyBuildInputReceipt(updated, manifest, styles, { required: true });
    await writeFile(target("main.js"), updated);
    failed(pack(first), /notices do not match/);
    assert.deepEqual(await distSnapshot(first), lastGood);
    await writeFile(target("main.js"), js);
  });

  await t.test("checkout source, notice, lock and dependency drift leave the previous dist intact", async () => {
    const compiler = receipt.files.find(file => file.startsWith("node_modules/@esbuild/"));
    assert.ok(compiler);
    for (const file of ["src/main.ts", "LICENSE", "NOTICE.md", "tsconfig.json", "package-lock.json", "third-party/components.json",
      inventory.lucide.notice.path, "scripts/build-initialization-sample.mjs", "scripts/draw-initialization-sample-cover.mjs",
      ...inventory.sample.materials.map(pin => pin.path), ...inventory.lucide.reader.icons.map(pin => pin.svg.path),
      inventory.zip.pako.notice.path, inventory.packages.entities.notice.path, inventory.bundles[0].path, compiler]) {
      const bytes = await readFile(target(file));
      await writeFile(target(file), Buffer.concat([bytes, Buffer.from("\n")]));
      failed(pack(first), /inputs changed since this artifact/);
      if (file === compiler) failed(build(first), /esbuild executable differs/);
      assert.deepEqual(await distSnapshot(first), lastGood);
      await writeFile(target(file), bytes);
    }
    const license = target(inventory.packages.entities.notice.path);
    const bytes = await readFile(license);
    await rm(license);
    failed(pack(first), /ENOENT.*entities.*LICENSE/);
    failed(build(first), /ENOENT.*entities.*LICENSE/);
    assert.deepEqual(await distSnapshot(first), lastGood);
    await writeFile(license, bytes);
  });

  await t.test("reader icon provenance covers each original SVG and every fallback path", async () => {
    const reader = target(inventory.lucide.reader.consumer);
    const saved = await readFile(reader, "utf8");
    for (const [name, path] of [["list-checks", "M13 6h8"], ["share", "M12 2v13"]]) {
      assert.ok(saved.includes(path));
      await writeFile(reader, saved.replace(path, "M0 0v99"));
      failed(build(first), new RegExp("Changed Lucide reader icon geometry " + name));
      await writeFile(reader, saved);
      const svg = target(inventory.lucide.reader.icons.find(pin => pin.icon === name + ".svg").svg.path);
      const bytes = await readFile(svg);
      await writeFile(svg, Buffer.concat([bytes, Buffer.from("\n")]));
      failed(build(first), /Review changed distribution material/);
      await writeFile(svg, bytes);
      assert.deepEqual(await distSnapshot(first), lastGood);
    }
    const file = target("third-party/components.json");
    const bytes = await readFile(file);
    const missing = JSON.parse(bytes);
    missing.lucide.reader.icons.pop();
    await writeFile(file, JSON.stringify(missing));
    failed(build(first), /Incomplete Lucide reader icon inventory/);
    await writeFile(file, bytes);
    assert.deepEqual(await distSnapshot(first), lastGood);
  });

  await t.test("a new build rejects a valid JSON inventory that omits a shipped component", async () => {
    const file = target("third-party/components.json");
    const bytes = await readFile(file);
    const changed = JSON.parse(bytes);
    delete changed.packages.entities;
    await writeFile(file, JSON.stringify(changed));
    failed(build(first), /markdown-it browser source/);
    assert.deepEqual(await readFile(target("main.js")), js);
    await writeFile(file, bytes);
  });

  await t.test("rebuilding after project attribution changes binds the new text and produces a fresh receipt", async () => {
    const license = target("LICENSE");
    const current = await readFile(license, "utf8");
    await writeFile(license, current + "\nAttribution fixture for a second authorized build.\n");
    succeeded(build(first));
    succeeded(pack(first));
    const updated = readArtifactTrio(target("dist/main.js"));
    assert.notEqual(updated.tag, tag);
    assert.ok(updated.js.toString("utf8").includes("Attribution fixture for a second authorized build."));
    assert.deepEqual(await distSnapshot(first).then(values => values.slice(1)), lastGood.slice(1));
  });
});
