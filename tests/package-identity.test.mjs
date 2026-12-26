import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { attachBuildInputReceipt, blankBuildTag, readArtifactTrio, stampBuild, verifyBuildTag } from '../scripts/package-identity.mjs';

test('diagnostics identify the complete installable trio independently of its location', () => {
  const js = `const id = '${blankBuildTag}';`, manifest = '{"id":"glosstrail"}', css = 'p {}';
  const stamped = stampBuild(js, manifest, css);
  assert.equal(stampBuild(js, manifest, css), stamped);
  assert.ok(stamped.includes(verifyBuildTag(stamped, manifest, css)));
  for (const args of [[stamped + ' ', manifest, css], [stamped, manifest + ' ', css], [stamped, manifest, css + ' ']]) {
    assert.throws(() => verifyBuildTag(...args), /does not match/);
  }
  assert.throws(() => stampBuild(stamped, manifest, css), /restamp/);
  for (const bad of ['', js + js]) assert.throws(() => stampBuild(bad, manifest, css), /Expected one/);
});

test('relocated bundles verify the manifest and CSS actually selected, including explicit paths', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'trio-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const other = join(dir, 'external'); await mkdir(other);
  const manifest = '{"name":"External Shelf"}\n', styles = '/* 中文 */\np {}\n';
  const js = stampBuild(`const tag='${blankBuildTag}';`, manifest, styles), bundle = join(dir, 'main.js');
  const manifestPath = join(other, 'manifest.json'), stylesPath = join(other, 'styles.css');
  await writeFile(bundle, js); await writeFile(manifestPath, manifest); await writeFile(stylesPath, styles);
  assert.throws(() => readArtifactTrio(bundle), /ENOENT/); // never guess the checkout's siblings
  const explicit = readArtifactTrio(bundle, { manifestPath, stylesPath });
  assert.equal(explicit.tag, verifyBuildTag(js, explicit.manifest, explicit.styles));
  assert.equal(explicit.styles.toString(), styles); assert.equal(explicit.manifest.toString(), manifest);
  await copyFile(manifestPath, join(dir, 'manifest.json')); await copyFile(stylesPath, join(dir, 'styles.css'));
  assert.equal(readArtifactTrio(bundle).tag, explicit.tag);
  await writeFile(stylesPath, 'old css'); await writeFile(manifestPath, '{}');
  assert.throws(() => readArtifactTrio(bundle, { stylesPath }), /does not match/);
  assert.throws(() => readArtifactTrio(bundle, { manifestPath }), /does not match/);
});

test('package-dist refuses old and tag-only bundles before touching the last good dist', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ob-ebook-package-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'scripts')); await mkdir(join(root, 'dist'));
  for (const name of ['package-dist.mjs', 'package-identity.mjs', 'distribution-notices.mjs']) {
    await copyFile(new URL(`../scripts/${name}`, import.meta.url), join(root, 'scripts', name));
  }
  const metadata = '{"id":"glosstrail","isDesktopOnly":false}', css = 'p {}';
  await writeFile(join(root, 'manifest.json'), metadata); await writeFile(join(root, 'styles.css'), css);
  await writeFile(join(root, 'main.js'), 'old bundle'); await writeFile(join(root, 'dist', 'prior'), 'keep');
  const run = () => spawnSync(process.execPath, ['scripts/package-dist.mjs'], { cwd: root, encoding: 'utf8' });
  for (const invalid of [{ id: "ob-ebook", isDesktopOnly: false }, { id: "glosstrail", isDesktopOnly: true }]) {
    await writeFile(join(root, "manifest.json"), JSON.stringify(invalid));
    const wrongIdentity = run();
    assert.ifError(wrongIdentity.error);
    assert.equal(wrongIdentity.status, 1);
    assert.match(wrongIdentity.stderr, /Expected the glosstrail manifest with mobile support/);
    assert.equal(await readFile(join(root, "dist", "prior"), "utf8"), "keep");
  }
  await writeFile(join(root, "manifest.json"), metadata);
  const rejected = run(); assert.equal(rejected.status, 1); assert.match(rejected.stderr, /Expected one diagnostic build tag/);
  assert.equal(await readFile(join(root, 'dist', 'prior'), 'utf8'), 'keep');
  const js = stampBuild(`const id = '${blankBuildTag}';`, metadata, css);
  await writeFile(join(root, 'main.js'), js);
  const tagOnly = run(); assert.equal(tagOnly.status, 1);
  assert.match(tagOnly.stderr, /missing or misplaced production build input receipt/i);
  assert.deepEqual(await readdir(join(root, 'dist')), ['prior']);
  assert.equal(await readFile(join(root, 'dist', 'prior'), 'utf8'), 'keep');
});

test('renderer smoke refuses incomplete or mismatched installation trios before starting Chromium', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ob-ebook-renderer-trio-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const harness = fileURLToPath(new URL('./renderer/g4-renderer-smoke.test.mjs', import.meta.url));
  const js = `const tag='${blankBuildTag}';`;
  const manifest = '{"id":"glosstrail","name":"GlossTrail","version":"0.1.0"}\n';
  const css = 'p { color: black }\n';
  const received = attachBuildInputReceipt(js, manifest, css, ['src/main.ts'], '1'.repeat(64));
  const main = stampBuild(received, manifest, css);
  const cases = [
    { name: 'other-version-manifest', manifest: manifest.replace('0.1.0', '0.1.1'), error: /Diagnostic build tag does not match/ },
    { name: 'other-version-css', css: 'p { color: blue }\n', error: /Diagnostic build tag does not match/ },
    { name: 'missing-manifest', manifest: null, error: /ENOENT:.*manifest\.json/ },
    { name: 'missing-css', css: null, error: /ENOENT:.*styles\.css/ },
    { name: 'old-untagged-js', main: '// historical bundle\n', error: /Expected one diagnostic build tag/ },
    { name: 'tag-only-js', main: stampBuild(js, manifest, css), error: /Missing or misplaced production build input receipt/ },
    { name: 'external-css', externalCss: true, error: /must select the styles\.css sibling/ },
    { name: 'linked-manifest', linkedManifest: true, error: /plugin-manifest must point to a regular non-symlink file/ },
    { name: 'linked-install-dir', linkedInstallDir: true, error: /G4_ARTIFACT_MAIN path cannot traverse symlinks/ },
  ];
  for (const fixture of cases) {
    await t.test(fixture.name, async () => {
      const install = join(root, fixture.name);
      const evidence = join(install, 'evidence');
      await mkdir(install);
      await writeFile(join(install, 'main.js'), fixture.main ?? main);
      if (fixture.manifest !== null) await writeFile(join(install, 'manifest.json'), fixture.manifest ?? manifest);
      if (fixture.css !== null) await writeFile(join(install, 'styles.css'), fixture.css ?? css);
      const other = join(install, 'other');
      await mkdir(other);
      if (fixture.externalCss) await copyFile(join(install, 'styles.css'), join(other, 'styles.css'));
      if (fixture.linkedManifest) {
        await copyFile(join(install, 'manifest.json'), join(other, 'manifest.json'));
        await rm(join(install, 'manifest.json'));
        await symlink(join(other, 'manifest.json'), join(install, 'manifest.json'), 'file');
      }
      const installPath = fixture.linkedInstallDir ? join(install, 'linked') : install;
      if (fixture.linkedInstallDir) await symlink(install, installPath, 'junction');
      const env = {
        ...process.env,
        G4_ARTIFACT_MAIN: join(installPath, 'main.js'),
        G4_ARTIFACT_STYLES: join(fixture.externalCss ? other : installPath, 'styles.css'),
        G4_UI_EVIDENCE_DIR: evidence,
      };
      // The child runs its own test entry point.
      delete env.NODE_TEST_CONTEXT;
      const child = spawnSync(process.execPath, ['--test', harness], { encoding: 'utf8', timeout: 30000, env });
      assert.ifError(child.error);
      const output = child.stdout + child.stderr;
      assert.equal(child.status, 1, output);
      assert.match(output, /Renderer preflight failed:/);
      assert.match(output, fixture.error);
      await assert.rejects(readdir(evidence), { code: 'ENOENT' });
    });
  }
});
