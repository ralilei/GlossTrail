import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createFixtures, resetFixtures } from "../scripts/prepare-g4-fixtures.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("G4 create/reset writes only fresh runs, preserving edits and the validated baseline", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "ob-ebook-g4-cli-test-"));
  const root = path.join(parent, "fixtures");
  const first = await createFixtures(root, 2);
  const markerPath = path.join(root, "G4-FIXTURE.json");
  const markerBytes = await readFile(markerPath);
  const marker = JSON.parse(markerBytes);
  assert.equal(first.nativeResult, "NOT-RUN");
  assert.equal(Object.keys(first.profiles).length, 5);
  const profile = marker.profiles["pending-create-missing"];
  const note = profile.files.find((file) => file.path === profile.notePath);
  assert.ok(note);
  const firstNote = path.join(first.profiles["pending-create-missing"], note.path);
  await writeFile(firstNote, "Edited only in the disposable first run");
  const second = await resetFixtures(root);
  assert.notEqual(second.runRoot, first.runRoot);
  assert.equal(await readFile(firstNote, "utf8"), "Edited only in the disposable first run");
  assert.equal(sha(await readFile(path.join(second.profiles["pending-create-missing"], note.path))), note.sha256);
  assert.deepEqual(await readFile(markerPath), markerBytes);
  await assert.rejects(createFixtures(root, 2), /EEXIST/);
  const beforeRuns = await readdir(path.join(root, "runs"));

  const invalid = structuredClone(marker);
  invalid.profiles.normal.files[0].path = "../outside.md";
  await writeFile(markerPath, JSON.stringify(invalid));
  await assert.rejects(resetFixtures(root), /unsafe fixture member path/);
  assert.deepEqual(await readdir(path.join(root, "runs")), beforeRuns);
  await writeFile(markerPath, markerBytes);

  const baselineNote = path.join(root, "baseline", "pending-create-missing", note.path);
  const baselineBytes = await readFile(baselineNote);
  await writeFile(baselineNote, "corrupted baseline");
  await assert.rejects(resetFixtures(root), /hash mismatch/);
  assert.deepEqual(await readdir(path.join(root, "runs")), beforeRuns);
  await writeFile(baselineNote, baselineBytes);

  const protectedFile = path.join(parent, "protected.md");
  await writeFile(protectedFile, "Must not be read or overwritten through the baseline link");
  await unlink(baselineNote);
  await symlink(protectedFile, baselineNote);
  await assert.rejects(resetFixtures(root), /regular files/);
  assert.equal(await readFile(protectedFile, "utf8"), "Must not be read or overwritten through the baseline link");
  assert.deepEqual(await readdir(path.join(root, "runs")), beforeRuns);
  assert.equal((await lstat(baselineNote)).isSymbolicLink(), true);
  console.info("G4 disposable CLI evidence:", parent);
});

test("G4 reset refuses an unmarked directory and create refuses unsafe roots", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "ob-ebook-g4-cli-refusal-"));
  const unmarked = path.join(parent, "unmarked");
  await mkdir(unmarked);
  await writeFile(path.join(unmarked, "keep.md"), "original bytes");
  await assert.rejects(resetFixtures(unmarked));
  assert.deepEqual(await readdir(unmarked), ["keep.md"]);
  assert.equal(await readFile(path.join(unmarked, "keep.md"), "utf8"), "original bytes");
  await assert.rejects(createFixtures("relative-output", 2), /absolute canonical/);
  const link = path.join(parent, "linked-parent");
  await symlink(unmarked, link);
  await assert.rejects(createFixtures(path.join(link, "new-root"), 2), /symlinks/);
  await assert.rejects(createFixtures(path.join(parent, "invalid-size"), 1), /paragraph count/);
  assert.deepEqual(await readdir(unmarked), ["keep.md"]);
});
