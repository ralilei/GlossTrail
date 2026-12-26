import { expect, it, vi } from 'vitest';
import { createHomeLibraryVaultDrawer } from '../src/home-library-vault-drawer';
import { createLibrarySurfaceHostFixture } from './helpers/library-surface-host-fixture';
import { scanNotImportedBooks, type NotImportedScanBook } from '../src/not-imported-scan';
import { V3_DIRECTORIES, V3_ROOT } from '../src/data/v3-paths';
import { createG4RuntimeFixture } from './helpers/g4-runtime-fixtures';
import { retirementDiskVault } from './helpers/retirement-disk-vault';

it('keeps every physical source, Book, State and Note byte intact when a sibling lacks a source', async () => {
  const fixture = await createG4RuntimeFixture('normal', 2, 2, 'embedded'), disk = retirementDiskVault();
  const root = document.createElement('div'); document.body.append(root);
  const surfaces = createLibrarySurfaceHostFixture(root);
  const dispatch = vi.fn(async () => true);
  const paths = [`${V3_ROOT}/library/A.epub`, 'Incoming/A-copy.epub', 'Incoming/B.epub', 'Incoming/B-copy.epub'];
  const books: NotImportedScanBook[] = [];
  const drawer = createHomeLibraryVaultDrawer({ root, surfaceHost: surfaces.surfaceHost,
    uiText: (key, ...args) => key.replace(/\{(\d+)\}/g, (_, n) => String(args[Number(n)])),
    isCurrent: () => true, importFile: dispatch, onClose: () => {}, scan: signal => scanNotImportedBooks({
      vault: { getRoot: () => disk.lookup(''), getAbstractFileByPath: disk.lookup, readBinary: disk.host.readBinary },
      books, recordsComplete: true, workspaceRoot: V3_ROOT, signal, isCurrent: () => true,
    }) });
  try {
    for (const directory of V3_DIRECTORIES) disk.mkdir(`${V3_ROOT}/${directory}`);
    for (const { path, bytes } of fixture.files) {
      disk.write(path, bytes);
      if (path.startsWith(`${V3_ROOT}/workspace/books/`) && path.endsWith('.json')) books.push(JSON.parse(new TextDecoder().decode(bytes)));
    }
    expect(books.length).toBeGreaterThan(0);
    disk.mkdir('Incoming');
    // Preflight verifies physical identity, not EPUB parseability; parse happens only after dispatch.
    paths.forEach((path, i) => disk.write(path, Uint8Array.of(80, 75, i < 2 ? 1 : 2)));
    const snapshot = () => [...fixture.files.map(file => file.path), ...paths].map(path => [path, Array.from(disk.read(path))]);
    const before = snapshot(), inventory = disk.measure();
    drawer.open(null);
    const rows = () => surfaces.scope.querySelectorAll<HTMLElement>('.obe-home-library-vault-candidate');
    await vi.waitFor(() => expect(rows(), surfaces.mount.textContent || '').toHaveLength(2));
    for (const index of [0, 1]) rows()[index]!.querySelector<HTMLInputElement>('input[type=checkbox]')!.click();
    const selected = rows().map(row => row.querySelector<HTMLSelectElement>('select')!.value);
    expect(selected.sort()).toEqual(['', paths[0]]);
    const missingSource = Array.from(surfaces.scope.querySelectorAll<HTMLSelectElement>('.obe-home-library-vault-candidate select'))
      .find(source => source.value === "")!;
    expect(missingSource.hasAttribute('aria-invalid')).toBe(false);
    expect(missingSource.hasAttribute('aria-describedby')).toBe(false);
    const submit = surfaces.scope.querySelector<HTMLButtonElement>('[data-action="vault-import-selected"]')!;
    expect(submit.disabled).toBe(false); submit.click();
    await vi.waitFor(() => {
      const source = surfaces.scope.querySelector<HTMLSelectElement>('select:focus');
      const row = source?.closest('.obe-home-library-vault-candidate');
      const descriptionId = source?.getAttribute('aria-describedby');
      const description = descriptionId ? document.getElementById(descriptionId) : null;
      expect(source?.getAttribute('aria-invalid')).toBe('true');
      expect(descriptionId).toBeTruthy(); expect(description?.isConnected).toBe(true);
      expect(row?.contains(description)).toBe(true);
      expect(description?.hidden).toBe(false);
      expect(description?.textContent).toContain('Choose a source file before importing');
      expect(row?.querySelectorAll('[data-source-required="true"][role="status"]')).toHaveLength(1);
      expect(row?.querySelectorAll('[role="alert"]')).toHaveLength(0);
      expect(surfaces.scope.querySelector('.obe-home-library-vault-action-status')?.textContent).toBe('');
    });
    expect(dispatch).not.toHaveBeenCalled(); expect(rows().every(row => row.querySelector<HTMLInputElement>('input')?.checked)).toBe(true);
    expect(snapshot()).toEqual(before); expect(disk.measure()).toEqual(inventory);
  } finally { drawer.dispose(); surfaces.dispose(); root.remove(); disk.dispose(); fixture.service.dispose?.(); }
});
