import { expect, it, vi } from "vitest";
import { uiText } from "../src/i18n";
import { mountSourceRecovery, readSourceRecoveryFile } from "../src/source-recovery-ui";
import { buildSectionTextMap, captureEpubTextLocatorAt } from "../src/anchor";
import { errorResult, createDomainError, EPUB_TEXT_NORMALIZATION, type OperationContext, type Result } from "../src/data/contracts";
import { readerDataCommandForIntent } from "../src/data/reader-data-contracts";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { SOURCE_PLACEMENT_UNAVAILABLE } from "../src/data/library-source-recovery";
import { exportBackupArchive } from "../src/data/backup-transfer";
import { createPublicationService } from "../src/data/publication-service";
import { EpubPublicationAdapter } from "../src/publication/epub-publication-adapter";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";
import { V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { decodeEpubLocatorV3, validateBookDocumentV3 } from "../src/data/v3-models";
import { createG4RuntimeFixture, g4FixtureContext, renderFixtureNode } from "./helpers/g4-runtime-fixtures";

const take = <T>(r: Result<T>) => { if (!r.ok) throw Error(JSON.stringify(r.error)); return r.value; };
function selected(input: HTMLInputElement, file: File) {
  Object.defineProperty(input, "files", { configurable: true, value: [file] }); input.dispatchEvent(new Event("change"));
}
function fileOf(bytes: Uint8Array, name: string) { return new File([Uint8Array.from(bytes).buffer], name); }

it.each(["paired", "embedded"] as const)("recovers only the EPUB from an older verified %s ZIP and preserves newer notes, progress and removed membership", async format => {
  const f = await createG4RuntimeFixture("normal", 12, 2, format), ctx = g4FixtureContext(f.bookId), all = g4FixtureContext();
  const service = createV3ReaderDataService({ workspaceStore: f.store, bookNotes: f.notes, publicationService: f.publication, vaultAdapter: f.vault });
  const workspaceId = JSON.parse(new TextDecoder().decode(f.vault.files.get(V3_MARKER))).workspaceId;
  const target = { workspaceId, bookId: f.bookId, expectedSource: f.book.source };
  const disk = retirementDiskVault({ desktopApp: true, sourceCopy: "exclusive" }); const diskStore = new V3WorkspaceStore(disk.adapter);
  const publication = take(createPublicationService("reopened-disk-publication", { adapters: [new EpubPublicationAdapter(disk.adapter)] }));
  const restoreService = createV3ReaderDataService({ workspaceStore: diskStore, publicationService: publication, vaultAdapter: disk.adapter });
  const root = document.createElement("div"); document.body.append(root); let dispose: (() => void) | undefined;
  try {
    const handle = take(await f.publication.open({ sourceId: f.bookId, format: "epub", relativePath: f.book.source.path }, ctx, { expectedSha256: f.book.source.sha256 }));
    const section = handle.content!()[0], body = document.createElement("div");
    for (const item of section.nodes) body.append(renderFixtureNode(item));
    const map = buildSectionTextMap(body, section.sourceHref, undefined, EPUB_TEXT_NORMALIZATION); take(await handle.close(ctx));
    const addNote = async (n: number) => {
      const text = `G4 passage 1-${n}.`, start = map.text.indexOf(text), annotationId = crypto.randomUUID();
      const locator = captureEpubTextLocatorAt(map, start, start + text.length, "highlight"); if (!locator) throw Error("Missing fixture passage");
      const book = take(await f.store.readBook(f.bookId, ctx));
      const result = take(await service.apply(readerDataCommandForIntent({ kind: "create-highlight", bookId: f.bookId, annotationId,
        locator, expectedRevision: Number(book.revision), expectedSource: f.book.source, sectionPath: ["G4 Chapter"] }), ctx));
      if (result.kind !== "annotation-created" || typeof result.entryHash !== "string") throw Error("Missing saved highlight");
      take(await service.apply(readerDataCommandForIntent({ kind: "set-note", bookId: f.bookId, annotationId, expectedEntryHash: result.entryHash, userMarkdown: `User note ${n}` }), ctx));
    };
    for (let n = 1; n < 10; ++n) await addNote(n);
    expect(take(await f.notes.load(f.bookId, ctx)).units).toHaveLength(10);
    const pack = take(await service.createBackup!({ profile: "full" }, all));
    const archive = take(await exportBackupArchive(f.vault, pack.root, all)); const zip = fileOf(archive.bytes, archive.fileName);
    await expect(readSourceRecoveryFile(zip, window, { ...target, workspaceId: "another-library" }, all)).rejects.toThrow();
    await expect(readSourceRecoveryFile(zip, window, { ...target, bookId: f.otherBookId }, all)).rejects.toThrow();
    await addNote(10); await addNote(11);
    expect(take(await f.notes.load(f.bookId, ctx)).units).toHaveLength(12);
    const unit = take(await f.notes.load(f.bookId, ctx)).units.find(row => row.annotationId === f.annotationId)!;
    take(await service.apply(readerDataCommandForIntent({ kind: "set-note", bookId: f.bookId, annotationId: f.annotationId,
      expectedEntryHash: unit.entryHash, userMarkdown: "New note written AFTER the backup" }), ctx));
    const checked = decodeEpubLocatorV3(f.book.annotations[0].locator); if (!checked.ok) throw Error("No fixture locator");
    const { href, range, quote } = checked.value.payload;
    const state = take(await f.store.readState(f.bookId, ctx));
    take(await service.saveReadingState(f.bookId, { payload: { expectedRevision: state.revision, expectedSnapshot: state,
      expectedSource: f.book.source, reason: "page", resume: { locator: { kind: "epub-text", payload: { href, range: { ...range, end: range.start },
        quote: { ...quote, exact: "", suffix: quote.exact.slice(0, 10) } } }, progress: 0.72 } } }, ctx));
    const observed = validateBookDocumentV3(take(await f.store.readBook(f.bookId, ctx))); if (!observed.ok) throw Error("Invalid fixture Book");
    take(await service.setLibraryRemoval!({ workspaceId, bookId: f.bookId, expectedDocument: observed.value, removed: true }, ctx));
    // A pre-disposal backup must be sufficient on its own: never borrow the other
    // same-title book or its source from a whole-library archive during recovery.
    const single = take(await service.createBackup!({ profile: "full", bookId: f.bookId }, ctx));
    expect(single.bookId).toBe(f.bookId);
    const singleArchive = take(await exportBackupArchive(f.vault, single.root, all));
    const singleZip = fileOf(singleArchive.bytes, singleArchive.fileName);
    await expect(readSourceRecoveryFile(singleZip, window, { ...target, bookId: f.otherBookId }, all)).rejects.toThrow();
    const path = `${V3_ROOT}/${f.book.source.path}`; const original = f.vault.files.get(path)!.slice();
    expect(await readSourceRecoveryFile(singleZip, window, target, all)).toEqual(original);
    f.vault.files.delete(path);
    const before = new Map([...f.vault.files].filter(([k]) => k.startsWith(`${V3_ROOT}/`)).map(([k,v]) => [k,v.slice()]));
    for (const folder of V3_DIRECTORIES) disk.mkdir(`${V3_ROOT}/${folder}`);
    for (const [name, bytes] of before) { disk.mkdir(name.slice(0, name.lastIndexOf("/"))); disk.write(name, bytes); }
    take(await diskStore.validateExistingWorkspace(all, workspaceId));
    // Seed only the pre-deletion library. Once removed, the dialog is the only writer.
    disk.write(path, original);
    const local = fileOf(original, "renamed-by-user.epub");
    for (const file of [zip, singleZip, local]) {
      // Start with the externally deleted file, not an already-placed fixture.
      disk.removeFile(path); expect(disk.exists(path)).toBe(false);
      const removedBook = validateBookDocumentV3(take(await diskStore.readBook(f.bookId, ctx))); if (!removedBook.ok) throw Error("Invalid Book");
      const missingPutBack = await restoreService.setLibraryRemoval!({ workspaceId, bookId: f.bookId, expectedDocument: removedBook.value, removed: false }, ctx);
      expect(missingPutBack).toMatchObject({ ok: false });
      expect(take(await diskStore.readBook(f.bookId, ctx))).toEqual(removedBook.value);
      const done = vi.fn(), refresh = vi.fn(), offset = disk.calls.length;
      let refusal: unknown;
      dispose = mountSourceRecovery(root, target, { title: "Same title", signal: ctx.signal, current: () => true, completed: done, refresh,
        importToLibrary: file === zip,
        restore: async (bytes, context) => { const result = await restoreService.restoreBookSource!({ ...target, bytes }, context); if (!result.ok) refusal = result.error; return result; } });
      expect(root.textContent).toContain(file === zip ? "before the book is put back in the library" : "library membership will not change");
      selected(root.querySelector("input")!, file); root.querySelector("button")!.click();
      await vi.waitFor(() => expect(done, JSON.stringify(refusal) || root.querySelector("[role=status]")?.textContent || "").toHaveBeenCalledOnce());
      expect(refresh).toHaveBeenCalledOnce();
      const probes = disk.calls.slice(offset).filter(call => call.method === "copy" && call.path !== path);
      expect(probes).toHaveLength(file === zip ? 1 : 0);
      expect(done).toHaveBeenCalledWith({ workspaceId, bookId: f.bookId, kind: "book-source-restored", status: "restored" });
      expect(disk.calls.slice(offset).filter(call => call.path === path && call.method !== "read")).toEqual([{ method: "copy", path }]);
      expect([...disk.read(path)]).toEqual([...original]);
      const reopened = take(await publication.open({ sourceId: f.bookId, format: "epub", relativePath: f.book.source.path }, ctx, { expectedSha256: f.book.source.sha256 }));
      const chapter = document.createElement("div"); for (const item of reopened.content!()[0].nodes) chapter.append(renderFixtureNode(item));
      expect(chapter.textContent).toContain("G4 passage 1-11."); take(await reopened.close(ctx));
      dispose(); root.replaceChildren();
    }
    for (const [name, bytes] of before) expect([...disk.read(name)]).toEqual([...bytes]);
    expect(take(await diskStore.readState(f.bookId, ctx))).toMatchObject({ resume: { progress: 0.72 } });
    expect(new TextDecoder().decode(disk.read(f.notePath))).toContain("New note written AFTER the backup");
    const otherName = fileOf(original, "renamed-by-user.epub");
    const localBytes = await readSourceRecoveryFile(otherName, window, target, all);
    const after = disk.calls.length;
    expect(take(await restoreService.restoreBookSource!({ ...target, bytes: localBytes }, ctx))).toMatchObject({ kind: "book-source-restored", status: "already-present" });
    expect(disk.calls.slice(after).filter(call => call.method !== "read")).toEqual([]);
    const removed = validateBookDocumentV3(take(await diskStore.readBook(f.bookId, ctx))); if (!removed.ok) throw Error("Invalid Book");
    expect(removed.value.libraryMetadata?.removedFromLibraryAt).toBeTruthy();
    take(await restoreService.setLibraryRemoval!({ workspaceId, bookId: f.bookId, expectedDocument: removed.value, removed: false }, ctx));
    expect(take(await diskStore.readBook(f.bookId, ctx)).libraryMetadata).not.toHaveProperty("removedFromLibraryAt");
  } finally { dispose?.(); root.remove(); restoreService.dispose?.(); disk.dispose(); service.dispose?.(); f.service.dispose?.(); }
}, 20000);

it.each(["exclusive", "overwrite"] as const)("does not overwrite a competing EPUB or trust an unsafe %s copy on disk", async sourceCopy => {
  const f = await createG4RuntimeFixture("normal", 2), disk = retirementDiskVault({ desktopApp: true, sourceCopy });
  const store = new V3WorkspaceStore(disk.adapter), ctx = g4FixtureContext(f.bookId), competing = new TextEncoder().encode("a different edition");
  const service = createV3ReaderDataService({ workspaceStore: store, publicationService: f.publication, vaultAdapter: disk.adapter });
  const path = `${V3_ROOT}/${f.book.source.path}`, workspaceId = JSON.parse(new TextDecoder().decode(f.vault.files.get(V3_MARKER))).workspaceId;
  try {
    for (const dir of V3_DIRECTORIES) disk.mkdir(`${V3_ROOT}/${dir}`);
    for (const member of f.files) { disk.mkdir(member.path.slice(0, member.path.lastIndexOf("/"))); disk.write(member.path, member.bytes); }
    const original = disk.read(path); disk.removeFile(path); take(await store.validateExistingWorkspace(g4FixtureContext(), workspaceId));
    // A separate writer fills the real slot after every preflight and immediately before the OS copy.
    disk.state.beforeCopy = target => { if (target === path) disk.write(path, competing); };
    const result = await service.restoreBookSource!({ workspaceId, bookId: f.bookId, expectedSource: f.book.source, bytes: original }, ctx);
    expect(result).toMatchObject({ ok: false, error: { code: sourceCopy === "exclusive" ? "conflict" : "unsupported" } });
    if (sourceCopy === "exclusive") expect([...disk.read(path)]).toEqual([...competing]);
    else { expect(disk.calls.some(call => call.method === "copy" && call.path === path)).toBe(false); expect(disk.exists(path)).toBe(false); }
    for (const member of f.files) if (member.path !== path) expect([...disk.read(member.path)]).toEqual([...member.bytes]);
  } finally { service.dispose?.(); f.service.dispose?.(); disk.dispose(); }
});

it("restores the original directly from the library's verified backup without a ZIP selection", async () => {
  const root = document.createElement("div"); document.body.append(root);
  const target = { bookId: "book", workspaceId: "workspace", expectedSource: { path: "library/book.epub", byteSize: 2, sha256: "1".repeat(64) } };
  const done = vi.fn(), refresh = vi.fn(), restore = vi.fn();
  const restoreFromBackup = vi.fn(async (context: OperationContext) => ({ ok: true as const, operationId: context.operationId,
    value: { workspaceId: target.workspaceId, bookId: target.bookId, kind: "book-source-restored" as const, status: "restored" as const } }));
  const dispose = mountSourceRecovery(root, target, { title: "Book", signal: new AbortController().signal, current: () => true,
    restore, restoreFromBackup, completed: done, refresh });
  try {
    const button = Array.from(root.querySelectorAll<HTMLButtonElement>("button"))
      .find(item => item.textContent === "Restore from the library’s verified full backup")!;
    expect(button).toBeDefined(); expect(root.querySelector<HTMLInputElement>("input")?.accept).toBe(".epub,.zip");
    button.click(); await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
    expect(restoreFromBackup).toHaveBeenCalledOnce();
    expect(restoreFromBackup.mock.calls[0][0]).toMatchObject({ bookId: target.bookId, generation: 0, signal: expect.anything() });
    expect(restore).not.toHaveBeenCalled(); expect(refresh).toHaveBeenCalledOnce();
    expect(button.disabled).toBe(true);
  } finally { dispose(); root.remove(); }
});

it.each([
  [undefined, "This vault cannot confirm a safe, no-overwrite copy. The original EPUB was not placed."],
  [SOURCE_PLACEMENT_UNAVAILABLE, SOURCE_PLACEMENT_UNAVAILABLE],
])("reports source copy refusal inline without reporting success (%s)", async (message, summary) => {
  const root = document.createElement("div"); document.body.append(root);
  const target = { bookId: "book", workspaceId: "workspace", expectedSource: { path: "library/book.epub", byteSize: 2, sha256: "1".repeat(64) } };
  const path = `Custom/Reading/${target.expectedSource.path}`, completed = vi.fn(), refresh = vi.fn();
  const restore = vi.fn(async (_bytes: Uint8Array, context: OperationContext) => errorResult<never>(context.operationId,
    createDomainError("unsupported", { message, cause: "private host error" })));
  const dispose = mountSourceRecovery(root, target, { title: "Book", signal: new AbortController().signal, current: () => true,
    manualPlacementPath: path, restore, completed, refresh });
  try {
    selected(root.querySelector("input")!, fileOf(new Uint8Array([1, 2]), "original.epub"));
    root.querySelector<HTMLButtonElement>('[data-action="restore-original-epub"]')!.click();
    const status = () => root.querySelector('[role="status"]')?.textContent;
    await vi.waitFor(() => expect(status()).toContain(summary));
    expect(status()).not.toContain("private host error");
    expect(status()).toContain(path); expect(status()).toContain("without overwriting any file");
    expect(restore).toHaveBeenCalledOnce(); expect(refresh).toHaveBeenCalledOnce(); expect(completed).not.toHaveBeenCalled();
  } finally { dispose(); root.remove(); }
});

it("does not dispatch stale file reads; an unknown receipt cannot be retried from the same dialog", async () => {
  const root = document.createElement("div"); document.body.append(root);
  const target = { bookId: "book", workspaceId: "workspace", expectedSource: { path: "library/old.epub", byteSize: 2, sha256: "1".repeat(64) } };
  let current = true; const done = vi.fn(), restore = vi.fn(async (_bytes, c) => errorResult<never>(c.operationId, createDomainError("partial")));
  const dispose = mountSourceRecovery(root, target, { title: "Book", signal: new AbortController().signal, current: () => current, restore, completed: done, refresh: vi.fn() });
  try {
    const input = root.querySelector("input")!, submit = root.querySelector("button")!, file = fileOf(new Uint8Array([1,2]), "test.epub");
    selected(input, file); submit.click(); current = false;
    await vi.waitFor(() => expect(input.disabled).toBe(true)); await new Promise(r => setTimeout(r, 20)); expect(restore).not.toHaveBeenCalled();
    dispose(); root.replaceChildren(); current = true;
    const close = mountSourceRecovery(root, target, { title: "Book", signal: new AbortController().signal, current: () => current, restore, completed: done, refresh: vi.fn() });
    try { selected(root.querySelector("input")!, file); root.querySelector("button")!.click();
      await vi.waitFor(() => expect(restore).toHaveBeenCalledTimes(1)); expect(root.querySelector("input")!.disabled).toBe(true);
      root.querySelector("button")!.click(); expect(restore).toHaveBeenCalledTimes(1); expect(done).not.toHaveBeenCalled();
    } finally { close(); }
  } finally { dispose(); root.remove(); }
});

it("offers exact Vault paths and sends a rechecked selection through the existing source restore", async () => {
  const root = document.createElement("div"); document.body.append(root);
  const target = { bookId: "book", workspaceId: "workspace", expectedSource: { path: "library/original.epub", byteSize: 3, sha256: "a".repeat(64) } };
  const bytes = new Uint8Array([3, 4, 5]), path = "Incoming/same edition.epub", done = vi.fn(), refresh = vi.fn();
  const findVaultCandidates = vi.fn(async () => [{ path, byteSize: target.expectedSource.byteSize, sha256: target.expectedSource.sha256 }]);
  const readVaultCandidate = vi.fn(async (selectedPath: string) => { expect(selectedPath).toBe(path); return bytes.slice(); });
  const restore = vi.fn(async (_selected: Uint8Array, context: OperationContext) => ({ ok: true as const, operationId: context.operationId,
    value: { workspaceId: target.workspaceId, bookId: target.bookId, kind: "book-source-restored" as const, status: "restored" as const } }));
  const dispose = mountSourceRecovery(root, target, { title: "Book", signal: new AbortController().signal, current: () => true,
    findVaultCandidates, readVaultCandidate, restore, completed: done, refresh });
  try {
    expect(root.classList.contains("obe-g2-dialog")).toBe(true);
    expect(root.classList.contains("obe-g2-source-recovery")).toBe(true);
    expect(root.querySelector(".obe-g2-dialog-body")).toBeTruthy();
    expect(root.querySelector(".obe-g2-dialog-footer")).toBeTruthy();
    const sourceInput = root.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(sourceInput.closest("label")?.textContent).toBe("Choose the original EPUB or a full backup ZIP");
    const search = Array.from(root.querySelectorAll("button")).find(button => button.textContent === "Search this Vault for the original EPUB")!;
    expect(search).toBeDefined(); expect(search.dataset.action).toBe("find-vault-epub"); search.click();
    await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>('button[data-action="restore-vault-epub"][data-path]')).toBeTruthy());
    expect(root.querySelector('[role="region"][aria-label="Matching original EPUB paths in this Vault"]')).toBeTruthy();
    const selectedPath = root.querySelector<HTMLButtonElement>('button[data-action="restore-vault-epub"][data-path]')!;
    expect(selectedPath.dataset.action).toBe("restore-vault-epub"); expect(selectedPath.dataset.path).toBe(path);
    expect(selectedPath.textContent).toContain(path);
    selectedPath.click();
    await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
    expect(findVaultCandidates).toHaveBeenCalledOnce();
    expect(readVaultCandidate).toHaveBeenCalledOnce();
    expect(restore).toHaveBeenCalledOnce();
    expect(restore.mock.calls[0][0]).toEqual(bytes);
    expect(refresh).toHaveBeenCalledOnce();
  } finally { dispose(); root.remove(); }
});

it("does not dispatch restoration when a selected Vault path fails its fresh check", async () => {
  const root = document.createElement("div"); document.body.append(root);
  const target = { bookId: "book", workspaceId: "workspace", expectedSource: { path: "library/original.epub", byteSize: 3, sha256: "a".repeat(64) } };
  const path = "Incoming/stale.epub", restore = vi.fn(), done = vi.fn();
  const dispose = mountSourceRecovery(root, target, { title: "Book", signal: new AbortController().signal, current: () => true,
    findVaultCandidates: async () => [{ path, byteSize: 3, sha256: target.expectedSource.sha256 }],
    readVaultCandidate: async () => { throw new Error("The Vault EPUB changed. Search again before restoring it."); },
    restore, completed: done, refresh: vi.fn() });
  try {
    Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(button => button.textContent === "Search this Vault for the original EPUB")!.click();
    await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>('button[data-action="restore-vault-epub"][data-path]')).toBeTruthy());
    root.querySelector<HTMLButtonElement>('button[data-action="restore-vault-epub"][data-path]')!.click();
    await vi.waitFor(() => expect(root.querySelector('[role="status"]')?.textContent).toBe(uiText("The Vault EPUB changed. Search again before restoring it.")));
    expect(restore).not.toHaveBeenCalled(); expect(done).not.toHaveBeenCalled();
  } finally { dispose(); root.remove(); }
});

it.each(["find-vault-epub", "restore-from-backup"])("recovers controls when %s cannot start an operation", async action => {
  const root = document.createElement("div"); document.body.append(root);
  const target = { bookId: "book", workspaceId: "workspace", expectedSource: { path: "library/original.epub", byteSize: 3, sha256: "a".repeat(64) } };
  const findVaultCandidates = vi.fn(), restoreFromBackup = vi.fn(), beforeRestore = vi.fn();
  const dispose = mountSourceRecovery(root, target, { title: "Book", signal: new AbortController().signal,
    current: () => true, readVaultCandidate: vi.fn(), findVaultCandidates, beforeRestore, restoreFromBackup,
    restore: vi.fn(), completed: vi.fn(), refresh: vi.fn() });
  const button = root.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!;
  try {
    vi.stubGlobal("crypto", {});
    expect(button.disabled).toBe(false);
    await button.onclick!.call(button, new MouseEvent("click"));
    expect(root.getAttribute("aria-busy")).toBe("false");
    expect(button.disabled).toBe(false);
    expect(root.querySelector<HTMLInputElement>("input")!.disabled).toBe(false);
    const message = root.querySelector('[role="status"]')?.textContent;
    expect(message).toBeTruthy();
    expect(message).not.toMatch(/randomUUID|crypto|TypeError/);
    expect(findVaultCandidates).not.toHaveBeenCalled();
    expect(beforeRestore).not.toHaveBeenCalled();
    expect(restoreFromBackup).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); dispose(); root.remove(); }
});

it("clears status quietly when Vault candidate scanning is cancelled", async () => {
  const root = document.createElement("div"); document.body.append(root);
  const target = { bookId: "book", workspaceId: "workspace", expectedSource: { path: "library/original.epub", byteSize: 3, sha256: "a".repeat(64) } };
  const findVaultCandidates = vi.fn(async () => { const error = new Error("cancelled"); error.name = "AbortError"; throw error; });
  const dispose = mountSourceRecovery(root, target, { title: "Book", signal: new AbortController().signal, current: () => true,
    findVaultCandidates, readVaultCandidate: async () => new Uint8Array(), restore: vi.fn(), completed: vi.fn(), refresh: vi.fn() });
  try {
    Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(button => button.dataset.action === "find-vault-epub")!.click();
    await vi.waitFor(() => expect(findVaultCandidates).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(root.querySelector('[role="status"]')?.textContent).toBe(""));
    expect(root.querySelector('[role="status"]')?.textContent).not.toContain("Could not verify");
  } finally { dispose(); root.remove(); }
});

it("localizes a Vault candidate verification failure through uiText", async () => {
  const root = document.createElement("div"); document.body.append(root);
  const target = { bookId: "book", workspaceId: "workspace", expectedSource: { path: "library/original.epub", byteSize: 3, sha256: "a".repeat(64) } };
  const findVaultCandidates = vi.fn(async () => { throw new Error("Could not verify Vault EPUB candidates."); });
  const dispose = mountSourceRecovery(root, target, { title: "Book", signal: new AbortController().signal, current: () => true,
    findVaultCandidates, readVaultCandidate: async () => new Uint8Array(), restore: vi.fn(), completed: vi.fn(), refresh: vi.fn() });
  try {
    Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find(button => button.dataset.action === "find-vault-epub")!.click();
    await vi.waitFor(() => expect(root.querySelector('[role="status"]')?.textContent).toBe(uiText("Could not verify Vault EPUB candidates.")));
  } finally { dispose(); root.remove(); }
});

it.each(["partial", "different operation", "different book", "different workspace"] as const)("does not dispatch stale reads or retry a %s reply after the dialog goes idle", async reply => {
  const root = document.createElement("div"); document.body.append(root);
  const target = { bookId: "book", workspaceId: "workspace", expectedSource: { path: "library/old.epub", byteSize: 2, sha256: "1".repeat(64) } };
  let current = true;
  const done = vi.fn(), restore = vi.fn(async (_bytes: Uint8Array, c: OperationContext) => {
    if (reply === "partial") return errorResult<never>(c.operationId, createDomainError("partial"));
    return { ok: true as const, operationId: reply === "different operation" ? "unrelated" : c.operationId,
      value: { workspaceId: reply === "different workspace" ? "unrelated" : target.workspaceId,
        bookId: reply === "different book" ? "unrelated" : target.bookId, kind: "book-source-restored" as const, status: "restored" as const } };
  });
  const dispose = mountSourceRecovery(root, target, { title: "Book", signal: new AbortController().signal, current: () => current, restore, completed: done, refresh: vi.fn() });
  try {
    const input = root.querySelector("input")!, submit = root.querySelector("button")!, file = fileOf(new Uint8Array([1,2]), "test.epub");
    selected(input, file); submit.click(); current = false;
    await vi.waitFor(() => expect(input.disabled).toBe(true)); await new Promise(r => setTimeout(r, 20)); expect(restore).not.toHaveBeenCalled();
    dispose(); root.replaceChildren(); current = true;
    const close = mountSourceRecovery(root, target, { title: "Book", signal: new AbortController().signal, current: () => current, restore, completed: done, refresh: vi.fn() });
    try {
      const input = root.querySelector("input")!, submit = root.querySelector("button")!;
      selected(input, file); submit.click();
      await vi.waitFor(() => {
        expect(root.getAttribute("aria-busy")).toBe("false");
        expect(root.querySelector('[role="status"]')?.textContent).toContain("The restore result is uncertain.");
      });
      expect(input.disabled).toBe(true); expect(submit.disabled).toBe(true);
      selected(input, file); submit.click();
      expect(restore).toHaveBeenCalledTimes(1); expect(done).not.toHaveBeenCalled();
    } finally { close(); }
  } finally { dispose(); root.remove(); }
});

it("refreshes a still-current owner once for a committed late backup reply without completing the retired panel", async () => {
  const root = document.createElement("div"); document.body.append(root);
  const target = { bookId: "book", workspaceId: "workspace", expectedSource: { path: "library/book.epub", byteSize: 2, sha256: "1".repeat(64) } };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const restoreFromBackup = vi.fn(async (context: OperationContext) => {
    await gate;
    return { ok: true as const, operationId: context.operationId,
      value: { workspaceId: target.workspaceId, bookId: target.bookId, kind: "book-source-restored" as const, status: "restored" as const } };
  });
  const refresh = vi.fn(), completed = vi.fn();
  const dispose = mountSourceRecovery(root, target, { title: "Book", signal: new AbortController().signal,
    current: () => true, restore: vi.fn(), restoreFromBackup, refresh, completed });
  try {
    const action = root.querySelector<HTMLButtonElement>('[data-action="restore-from-backup"]')!;
    action.click(); expect(restoreFromBackup).toHaveBeenCalledOnce();
    dispose();
    expect(restoreFromBackup.mock.calls[0][0].signal.aborted).toBe(true);
    expect(refresh).not.toHaveBeenCalled();
    const retiredMarkup = root.outerHTML;
    release(); await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    action.click();
    expect(root.outerHTML).toBe(retiredMarkup);
    expect(completed).not.toHaveBeenCalled(); expect(restoreFromBackup).toHaveBeenCalledOnce();
  } finally { release(); dispose(); root.remove(); }
});
