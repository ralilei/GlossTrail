import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { productionLintInputs } from "../scripts/lint-inputs.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

test("production lint resolves every checked-in runtime, declaration, script and config input", async () => {
  const expected = ["LICENSE", "manifest.json"];
  for (const folder of ["src", "scripts", "preview", ""]) {
    for (const file of await readdir(join(root, folder), { recursive: !!folder })) {
      if (file !== "main.js" && /\.(mjs|cjs|js|mts|cts|ts|tsx|jsx)$/i.test(file)) {
        expected.push(join(folder, file).split(sep).join("/"));
      }
    }
  }
  assert.deepEqual(await productionLintInputs(root), expected.sort());
});

test("lint includes new modules, refuses symlinks and detects missing required inputs", async t => {
  const scratch = await mkdtemp(join(tmpdir(), "ob-ebook-eslint-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const extra = ["src/nested/extra.d.ts", "src/nested/more.mts", "src/another.cts", "preview/nested/index.js"];
  for (const file of [...await productionLintInputs(root), ...extra, "main.js", "dist/main.js", "tests/setup.js"]) {
    await mkdir(dirname(join(scratch, file)), { recursive: true });
    await writeFile(join(scratch, file), "");
  }
  const files = await productionLintInputs(scratch);
  for (const file of extra) assert.ok(files.includes(file));
  for (const file of ["main.js", "dist/main.js", "tests/setup.js"]) assert.ok(!files.includes(file));
  const link = join(scratch, "src", "link");
  await symlink(join(scratch, "tests"), link, "dir");
  await assert.rejects(productionLintInputs(scratch), /Unexpected link in lint scope src\/link/);
  await unlink(link);
  await unlink(join(scratch, "scripts/package-dist.mjs"));
  await assert.rejects(productionLintInputs(scratch), /Missing lint input scripts\/package-dist.mjs/);
});

test("real ESLint manifest validation catches broken JSON, duplicates, missing fields and forbidden IDs", async () => {
  const lint = new ESLint({ cwd: root });
  const check = async text => {
    const [result] = await lint.lintText(text, { filePath: "manifest.json" });
    return result.messages.filter(item => item.severity === 2);
  };
  const valid = await readFile(join(root, "manifest.json"), "utf8");
  assert.deepEqual(await check(valid), []);
  assert.ok((await check("{")).some(item => item.fatal));
  const trailingComma = valid.trimEnd().slice(0, -1) + ",}";
  assert.ok((await check(trailingComma)).some(item => item.fatal));
  const duplicate = valid.trimEnd().slice(0, -1) + ',\n"name": "duplicate"\n}';
  for (const [input, messageId] of [
    ["{}", "missingKey"],
    ["[]", "mustBeRootObject"],
    [JSON.stringify({ ...JSON.parse(valid), isDesktopOnly: "false" }), "invalidType"],
    [duplicate, "duplicateKey"],
  ]) {
    const messages = await check(input);
    assert.ok(messages.every(item => item.line > 0));
    const diagnostic = messages.find(item => item.ruleId === "obsidianmd/validate-manifest" && item.messageId === messageId);
    assert.ok(diagnostic, messageId);
    if (messageId === "missingKey") assert.ok(messages.some(item => /missing.*author/.test(item.message)));
    if (messageId === "duplicateKey") assert.equal(diagnostic.line, duplicate.split("\n").length - 1);
  }
  const invalidId = JSON.stringify({ ...JSON.parse(valid), id: "obsidian-reader" });
  assert.ok((await check(invalidId)).some(item => item.ruleId === "obsidianmd/validate-manifest" && /id.*obsidian/.test(item.message)));
});

test("mobile manifest requires explicit desktop guards for Node imports in source", async () => {
  assert.equal(JSON.parse(await readFile(join(root, "manifest.json"), "utf8")).isDesktopOnly, false);
  const eslint = new ESLint({ cwd: root });
  const filePath = "src/desktop-host-modules.ts";
  const source = await readFile(join(root, filePath), "utf8");
  const check = async input => {
    const [result] = await eslint.lintText(input, { filePath });
    assert.equal(result.fatalErrorCount, 0);
    return result.messages.filter(m => m.ruleId === "obsidianmd/no-nodejs-modules" && m.severity === 2);
  };
  assert.deepEqual(await check(source), []);
  // Remove the factory guard first so it cannot mask a missing check in a retained loader.
  const loaders = source.replace("if (!Platform.isDesktopApp)", "if (false)");
  assert.notEqual(loaders, source);
  assert.deepEqual(await check(loaders), []);
  for (const specifier of ["node:fs", "node:path"]) {
    // ESLint only inspects literal module names. Specialize the shared loader
    // for each built-in and verify that removing its own guard is detected.
    const guarded = loaders.replace("require(id)", `require("${specifier}")`);
    assert.notEqual(guarded, loaders);
    assert.deepEqual(await check(guarded), []);
    const unguarded = guarded.replace("if (Platform.isDesktopApp)", "if (true)");
    assert.notEqual(unguarded, guarded);
    const messages = await check(unguarded);
    assert.equal(messages.length, 1);
    assert.ok(messages[0].message.includes('"' + specifier + '"'), specifier);
  }
});
