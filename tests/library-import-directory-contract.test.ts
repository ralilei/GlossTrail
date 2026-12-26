import { expect, it, vi } from "vitest";
import JSZip from "jszip";
import { createDomainError, errorResult, okResult, type OperationContext, type Result } from "../src/data/contracts";
import { libraryImportDirectoryIssue, readLibraryImportDirectory } from "../src/data/library-import-directory";
import { createPublicationService } from "../src/data/publication-service";
import { createReaderDataService } from "../src/data/reader-data-service";
import { V3_ARTIFACTS, V3_DIRECTORIES, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { createHomeLibraryVaultDrawer } from "../src/home-library-vault-drawer";
import { createLibrarySurfaceHostFixture } from "./helpers/library-surface-host-fixture";
import { readCandidateImportDirectory } from "../src/not-imported-host";
import { scanNotImportedBooks } from "../src/not-imported-scan";
import { EpubPublicationAdapter } from "../src/publication/epub-publication-adapter";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";

const context = (): OperationContext => ({ operationId: crypto.randomUUID(), generation: 0, signal: new AbortController().signal });
const value = <T>(result: Result<T>): T => {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
};
const library = `${V3_ROOT}/library`;

async function epub(title: string) {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file("META-INF/container.xml", '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  zip.file("book.opf", `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">${title}</dc:identifier><dc:title>${title}</dc:title><dc:language>en</dc:language><meta property="dcterms:modified">2026-10-14T00:00:00Z</meta></metadata><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>`);
  zip.file("chapter.xhtml", `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${title}</title></head><body><p>${title}</p></body></html>`);
  return zip.generateAsync({ type: "uint8array" });
}

async function diskService(disk: ReturnType<typeof retirementDiskVault>, legacy = false) {
  const store = new V3WorkspaceStore(disk.adapter);
  const publication = value(createPublicationService("directory-contract", { adapters: [new EpubPublicationAdapter(disk.adapter)] }));
  const service = createReaderDataService({ workspaceStore: store, publicationService: publication });
  if (legacy) {
    const workspaceId = crypto.randomUUID();
    for (const directory of V3_DIRECTORIES) disk.mkdir(`${V3_ROOT}/${directory}`);
    disk.write(V3_MARKER, new TextEncoder().encode(JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3",
      schemaVersion: 1, workspaceId, createdAt: "2026-01-01T00:00:00.000Z" })));
    value(await store.validateExistingWorkspace(context(), workspaceId, "read-only"));
  } else value(await service.initialize(context()));
  return service;
}

const mutations = (disk: ReturnType<typeof retirementDiskVault>) => disk.calls.filter(({ method }) => !["read", "adapter-read"].includes(method));

it("preserves the first actionable import issue and prefers cancellation after the listing", async () => {
  const op = context();
  const invalid = `${library}/Imported`;
  const listed = await readLibraryImportDirectory({
    list: async () => okResult(op.operationId, [{ path: invalid, kind: "folder" }, null as never]),
  }, op);
  expect(listed.ok).toBe(false);
  if (listed.ok) throw new Error("Non-flat destination unexpectedly accepted");
  expect(libraryImportDirectoryIssue(listed.error)).toEqual({
    kind: "invalid-library-import-entry", directory: library, path: invalid,
  });

  const stop = new AbortController();
  const unavailable = createDomainError("failed", { message: "listing denied" });
  const failed = await readLibraryImportDirectory({ list: async () => errorResult(op.operationId, unavailable) }, op);
  expect(failed).toMatchObject({ ok: false, error: {
    code: "failed", message: "listing denied",
    cause: { kind: "library-import-directory-unavailable", directory: library, error: unavailable },
  } });
  const cancelled = await readLibraryImportDirectory({ list: async () => {
    stop.abort();
    return errorResult(op.operationId, unavailable);
  } }, { ...op, signal: stop.signal });
  expect(cancelled).toMatchObject({ ok: false, error: { code: "cancelled" } });
});

it("rejects all three valid attempts against a non-flat library without writing; an explicit move allows a mixed retry", async () => {
  const disk = retirementDiskVault({ observedRm: true, desktopApp: true });
  try {
    const service = await diskService(disk);
    disk.mkdir(`${library}/Alpha`);
    disk.mkdir(`${library}/Beta`);
    disk.mkdir("Incoming/Nested");
    const copy = await epub("C"), sources = new Map([
      [`${library}/A.epub`, await epub("A")], ["Incoming/Nested/B.epub", await epub("B")], ["Incoming/Nested/D.epub", await epub("D")],
      [`${library}/Alpha/C.epub`, copy], [`${library}/Beta/C.epub`, copy], ["Incoming/Nested/bad.epub", new Uint8Array([0, 1, 2])],
    ]);
    for (const [path, bytes] of sources) disk.write(path, bytes);
    const scan = () => scanNotImportedBooks({ vault: { getRoot: () => disk.lookup(""), getAbstractFileByPath: disk.lookup,
      readBinary: disk.host.readBinary }, books: [], recordsComplete: true, workspaceRoot: V3_ROOT,
      signal: context().signal, isCurrent: () => true });
    const preflight = () => readCandidateImportDirectory(disk.adapter, context(), () => true);
    const expectedIssue = { kind: "invalid-library-import-entry", directory: library, path: `${library}/Alpha` };
    const selected = [...sources].filter(([path]) => !path.endsWith("/C.epub"));
    const attempt = (path: string, bytes: Uint8Array) => service.importBook({ fileName: path.split("/").at(-1)!, bytes, allowLooseSourceMatch: true }, context());
    disk.calls.length = 0;
    const before = disk.measure();
    const candidates = await scan();
    expect(candidates.status).toBe("complete");
    expect(candidates.rows).toHaveLength(5);
    expect(candidates.rows.find(row => row.kind === "file" && row.paths.includes("Incoming/Nested/B.epub"))).toMatchObject({ kind: "file" });
    expect(await preflight()).toEqual(expectedIssue);

    // Even a caller that skips the candidate preflight cannot create an import intent in this layout.
    for (const [path, bytes] of selected) {
      const result = await attempt(path, bytes);
      if (path.endsWith("/bad.epub")) expect(result).toMatchObject({ ok: false, error: { code: "failed" } });
      else {
        expect(result).toMatchObject({ ok: false, error: { code: "security-rejected" } });
        if (!result.ok) expect(libraryImportDirectoryIssue(result.error)).toEqual(expectedIssue);
      }
    }
    expect(value(await service.queryImports!(context()))).toEqual({ imports: [], issues: [] });
    expect(value(await disk.adapter.list(V3_ARTIFACTS, context()))).toEqual([]);
    for (const dir of ["workspace/books", "workspace/states", "notes"])
      expect(value(await disk.adapter.list(`${V3_ROOT}/${dir}`, context()))).toEqual([]);
    expect(mutations(disk)).toEqual([]);
    expect(disk.measure()).toEqual(before);
    for (const [path, bytes] of sources) expect(disk.read(path)).toEqual(bytes);

    // Move explicitly at the host, not through import, and preserve the same external copies.
    for (const folder of ["Alpha", "Beta"]) {
      await disk.host.rename(disk.lookup(`${library}/${folder}`), `Incoming/Nested/${folder}`);
      expect(disk.read(`Incoming/Nested/${folder}/C.epub`)).toEqual(copy);
    }
    expect(await preflight()).toBeUndefined();
    expect((await scan()).rows.find(row => row.kind === "file" && row.paths.includes("Incoming/Nested/Alpha/C.epub")))
      .toMatchObject({ paths: ["Incoming/Nested/Alpha/C.epub", "Incoming/Nested/Beta/C.epub"] });
    for (const [path, bytes] of selected) {
      const result = await attempt(path, bytes);
      if (path.endsWith("/bad.epub")) expect(result).toMatchObject({ ok: false, error: { code: "failed" } });
      else expect(value(result)).toMatchObject({ kind: "imported" });
      expect(disk.read(path)).toEqual(bytes);
    }
    expect(value(await service.queryImports!(context()))).toEqual({ imports: [], issues: [] });
    expect(value(await disk.adapter.list(V3_ARTIFACTS, context()))).toEqual([]);
    for (const dir of ["workspace/books", "workspace/states", "notes"])
      expect(value(await disk.adapter.list(`${V3_ROOT}/${dir}`, context()))).toHaveLength(3);
    const flat = value(await disk.adapter.list(library, context()));
    expect(flat).toHaveLength(4);
    expect(flat.every(entry => entry.kind === "file" && /^ob-ebook\/library\/[^/]+\.epub$/.test(entry.path))).toBe(true);
  } finally { disk.dispose(); }
});

it("stops an entire checked batch at fresh candidate preflight before dispatching any service write", async () => {
  const disk = retirementDiskVault({ observedRm: true, desktopApp: true });
  const root = document.createElement("div"); document.body.append(root);
  const surfaces = createLibrarySurfaceHostFixture(root);
  let drawer: ReturnType<typeof createHomeLibraryVaultDrawer> | undefined;
  try {
    const service = await diskService(disk);
    disk.mkdir("Incoming/Nested");
    const candidates = new Map([[`${library}/In.epub`, await epub("In")], ["Incoming/Nested/Out.epub", await epub("Out")],
      ["Incoming/Nested/bad.epub", new Uint8Array([0, 1, 2])]]);
    for (const [path, bytes] of candidates) disk.write(path, bytes);
    const uiText = (key: string, ...args: unknown[]) => key.replace(/\{(\d+)\}/g, (_, i: string) => String(args[Number(i)]));
    // Preflight must not start a batch. The second attempt runs real disk
    // transactions before the drawer can change its label to "Retry failed".
    let published!: () => void;
    const publication = new Promise<void>(resolve => { published = resolve; });
    const finish = vi.fn(async () => { published(); });
    const beginImportBatch = vi.fn(() => finish);
    const dispatch = vi.fn(async (_row: unknown, signal: AbortSignal, path: string) => {
      const result = await service.importBook({ fileName: path.split("/").at(-1)!, bytes: disk.read(path),
        allowLooseSourceMatch: true }, { ...context(), signal });
      if (!result.ok) throw new Error(result.error.message);
      return result.value.kind === "imported";
    });
    drawer = createHomeLibraryVaultDrawer({ root, surfaceHost: surfaces.surfaceHost, uiText, isCurrent: () => true, onClose: () => {}, importFile: dispatch, beginImportBatch,
      scan: async signal => {
        const rows = await scanNotImportedBooks({ vault: { getRoot: () => disk.lookup(""), getAbstractFileByPath: disk.lookup,
          readBinary: disk.host.readBinary }, books: [], recordsComplete: true, workspaceRoot: V3_ROOT, signal, isCurrent: () => !signal.aborted });
        const issue = await readCandidateImportDirectory(disk.adapter, { ...context(), signal }, () => !signal.aborted);
        return issue ? { ...rows, importDirectoryIssue: issue } : rows;
      } });
    drawer.open(null);
    const checks = () => surfaces.scope.querySelectorAll<HTMLInputElement>(".obe-home-library-vault-candidate input[type=checkbox]");
    await vi.waitFor(() => expect(checks()).toHaveLength(3));
    for (const index of [0, 1, 2]) checks()[index]!.click();
    const submit = surfaces.scope.querySelector<HTMLButtonElement>('[data-action="vault-import-selected"]')!;
    expect(submit.disabled).toBe(false);
    const obstacle = `${library}/Unexpected`;
    disk.mkdir(obstacle);
    const before = disk.measure(); disk.calls.length = 0;
    // No Vault-index event: only the batch's forced preflight sees the new obstacle.
    submit.click();
    await vi.waitFor(() => expect(surfaces.scope.querySelector('[role="alert"]')?.textContent).toContain(obstacle));
    expect(dispatch).not.toHaveBeenCalled();
    expect(beginImportBatch).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
    expect(checks().map(check => check.checked)).toEqual([true, true, true]);
    expect(submit.textContent).not.toContain("Retry failed");
    expect(mutations(disk)).toEqual([]);
    expect(disk.measure()).toEqual(before);
    for (const [path, bytes] of candidates) expect(disk.read(path)).toEqual(bytes);
    await disk.host.rename(disk.lookup(obstacle), "Incoming/Nested/Unexpected");
    drawer.refresh();
    await vi.waitFor(() => expect(submit.disabled).toBe(false));
    submit.click();
    await publication;
    expect(beginImportBatch).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(submit.textContent).toContain("Retry failed"));
    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(checks().map(check => check.checked)).toEqual([true]);
    expect(value(await disk.adapter.list(`${V3_ROOT}/workspace/books`, context()))).toHaveLength(2);
    expect(value(await service.queryImports!(context()))).toEqual({ imports: [], issues: [] });
  } finally { drawer?.dispose(); surfaces.dispose(); root.remove(); disk.dispose(); }
});

it.each(["foreign.txt", "uppercase.EPUB"])("leaves an unknown direct file in place: %s", async (leaf) => {
  const disk = retirementDiskVault();
  try {
    const service = await diskService(disk), marker = new Uint8Array([13, 21]), path = `${library}/${leaf}`;
    disk.write(path, marker);
    disk.calls.length = 0;
    const expected = { kind: "invalid-library-import-entry", directory: library, path };
    expect(await readCandidateImportDirectory(disk.adapter, context(), () => true)).toEqual(expected);
    expect(await service.importBook({ fileName: "new.epub", bytes: await epub("New") }, context())).toMatchObject({
      ok: false, error: { code: "security-rejected", cause: expected },
    });
    expect(mutations(disk)).toEqual([]);
    expect(disk.read(path)).toEqual(marker);
  } finally { disk.dispose(); }
});

it("does not treat an unlistable library slot as empty", async () => {
  const disk = retirementDiskVault();
  try {
    const service = await diskService(disk), stranger = new Uint8Array([13, 21]);
    await disk.host.rename(disk.lookup(library), "OriginalLibrary");
    disk.write(library, stranger);
    disk.calls.length = 0;
    const expected = { kind: "library-import-directory-unavailable", directory: library };
    expect(await readCandidateImportDirectory(disk.adapter, context(), () => true)).toEqual(expected);
    expect(await service.importBook({ fileName: "new.epub", bytes: await epub("New") }, context())).toMatchObject({
      ok: false, error: { cause: expected },
    });
    expect(mutations(disk)).toEqual([]);
    expect(disk.read(library)).toEqual(stranger);
  } finally { disk.dispose(); }
});

it.each([
  { read: 2, legacy: false, phase: "path claims" },
  { read: 3, legacy: false, phase: "final prewrite" },
  { read: 2, legacy: true, phase: "legacy promotion" },
])("stops before any write when the $phase read first sees a racing folder", async ({ read, legacy }) => {
  const disk = retirementDiskVault();
  try {
    const service = await diskService(disk, legacy), race = `${library}/late`, marker = disk.read(V3_MARKER);
    const listed = disk.adapter.list.bind(disk.adapter);
    let reads = 0;
    disk.adapter.list = (path, ctx) => {
      if (path === library && ++reads === read) disk.mkdir(race);
      return listed(path, ctx);
    };
    disk.calls.length = 0;
    expect(await service.importBook({ fileName: "race.epub", bytes: await epub("Race"), allowLooseSourceMatch: true }, context())).toMatchObject({
      ok: false, error: { code: "security-rejected", cause: { kind: "invalid-library-import-entry", directory: library, path: race } },
    });
    expect(reads).toBe(read);
    expect(mutations(disk)).toEqual([]);
    expect(disk.read(V3_MARKER)).toEqual(marker);
    expect(disk.exists(race)).toBe(true);
    expect(value(await service.queryImports!(context()))).toEqual({ imports: [], issues: [] });
  } finally { disk.dispose(); }
});

it("rechecks the real directory on resume after a racing folder appears during checkpoint preparation", async () => {
  const disk = retirementDiskVault();
  try {
    const service = await diskService(disk), race = `${library}/late`;
    const bytes = await epub("Race"), listed = disk.adapter.list.bind(disk.adapter);
    disk.adapter.list = (path, ctx) => {
      if (path === library && !disk.exists(race) && disk.calls.some(call => call.method === "create" && call.path.endsWith("/import.json"))) disk.mkdir(race);
      return listed(path, ctx);
    };
    expect(await service.importBook({ fileName: "race.epub", bytes, allowLooseSourceMatch: true }, context())).toMatchObject({
      ok: false, error: { code: "partial", cause: { kind: "interrupted-import", cause: {
        code: "security-rejected", cause: { kind: "invalid-library-import-entry", directory: library, path: race },
      } } },
    });
    expect(value(await service.queryImports!(context())).imports).toHaveLength(1);
    for (const dir of ["workspace/books", "workspace/states", "notes"])
      expect(value(await disk.adapter.list(`${V3_ROOT}/${dir}`, context()))).toEqual([]);
    expect(value(await disk.adapter.list(library, context()))).toEqual([{ path: race, kind: "folder" }]);
  } finally { disk.dispose(); }
});
