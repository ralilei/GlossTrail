import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const text = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('active static surfaces use the manifest display name without reusing old hero artwork', async () => {
  const [manifest, preview, notice] = await Promise.all(['manifest.json', 'preview/index.html', 'NOTICE.md'].map(text));
  const filenames = ['README.md', 'README.zh-CN.md', 'README.ru.md'];
  const sections = await Promise.all(filenames.map(text));
  const readme = sections.join('\n');
  assert.match(sections[0], /^# GlossTrail\n\nGlossTrail is an EPUB reader for Obsidian\./);
  for (const section of sections) {
    for (const file of filenames) assert.ok(section.includes(`](${file})`));
  }
  const { id, name, description, isDesktopOnly, minAppVersion } = JSON.parse(manifest);
  assert.equal(id, 'glosstrail');
  assert.equal(name, 'GlossTrail');
  assert.equal(isDesktopOnly, false);
  assert.equal(description, JSON.parse(await text('package.json')).description);
  assert.doesNotMatch(manifest + readme + preview, /\bV3\b|ob-ebook/i);
  assert.ok(notice.includes("## Distribution") && notice.includes("## Components"));
  const migration = await text('MIGRATION.md');
  const guides = migration.split(/^<a id="[^"]+"><\/a>$/m).slice(1);
  assert.equal(guides.length, 3);

  assert.equal(sections.length, 3);
  for (const [index, section] of sections.entries()) {
    const anchor = ['en', 'zh-cn', 'ru'][index];
    const guide = guides[index];
    assert.ok(section.includes(minAppVersion), filenames[index] + " must document minAppVersion");
    assert.ok(section.includes(`(MIGRATION.md#${anchor})`));
    assert.ok(section.includes('[NOTICE](NOTICE.md)') && section.includes('[LICENSE](LICENSE)'));
    assert.ok(section.includes("MIT"));
    assert.ok(migration.includes(`<a id="${anchor}"></a>`));
    assert.ok(section.includes(`.obsidian/plugins/${id}/`));
    assert.ok(guide.includes('.obsidian/plugins/ob-ebook/') && guide.includes('data.json'));
    assert.ok(section.includes('`' + name + '/`'));
    assert.ok(guide.includes('`ob-ebook/`'));
    assert.ok(section.includes('`' + name + '-backup-`'));
    assert.ok(guide.includes('`ob-ebook-backup-`'));
  }
  assert.doesNotMatch(notice + await text('third-party/components.json'), /internal candidate|review (?:is|are) pending|remain under review/i);
  assert.match(readme, /^# 循页（GlossTrail）/m);
  assert.ok(readme.split('\n').some(line => line.startsWith('# ') && line.includes(name)));
  assert.doesNotMatch(readme, /!\[[^\]]*\]\([^)]*promo-hero[^)]*\)/im);
  assert.ok(preview.includes(`<div class="obe-lib-title">${name}</div>`));
  assert.equal(notice.split('\n')[0], `# ${name} distribution notices`);
  assert.ok(notice.includes("[project license](LICENSE)"));
  assert.ok(notice.includes("(third-party/components.json)"));
  assert.deepEqual(readme.match(/^# .+$/gm), ["# GlossTrail", "# 循页（GlossTrail）· 简体中文", "# GlossTrail · Русский"]);
});

test('the npm package, lockfile and compatibility entry match the plugin release', async () => {
  const [manifest, pkg, lock, versions] = await Promise.all(
    ['manifest.json', 'package.json', 'package-lock.json', 'versions.json'].map(async path => JSON.parse(await text(path)))
  );
  for (const metadata of [pkg, lock, lock.packages['']]) {
    assert.equal(metadata.name, manifest.name.toLowerCase());
    assert.equal(metadata.version, manifest.version);
  }
  assert.equal(versions[manifest.version], manifest.minAppVersion);
  assert.equal(versions['0.1.2'], '1.13.4');
});
