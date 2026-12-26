// @ts-ignore Private disposable disk fixture; no Node types in production.
import { mkdirSync, renameSync, symlinkSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { describeArtifacts, type ArtifactSpec } from "../src/data/internal-artifact-tools";
import { artifactRootForPath, isJsonStagingRoot, validateV3PhysicalPath, V3_ARTIFACTS, V3_MARKER, V3_ROOT } from "../src/data/v3-paths";
import { READING_STATS_ARTIFACT_PATH } from "../src/data/reading-stats-artifact";
import { bookNoteOwnershipFiles } from "../src/data/book-note-ownership";
import { validateBookDocumentV3 } from "../src/data/v3-models";
import { isEmptyWorkingCopyDirectory } from "../src/data/working-copy-retirement";
import { okResult, type OperationContext } from "../src/data/contracts";
import type { PublicationService } from "../src/data/publication-contracts";
import { createReaderDataService } from "../src/data/reader-data-service";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";

const id = "c620f502-9f3d-4aaf-b546-bf5fe4a4f34e", bookId = "book-A";
const legacy = `ob-ebook-staging-${id}`, root = `${V3_ARTIFACTS}/${legacy}`;
const ctx = (): OperationContext => ({ operationId: "internal-artifact-test", bookId, generation: 0, signal: new AbortController().signal });
const encode = (text: string) => new TextEncoder().encode(text);
const specs: ArtifactSpec[] = [
  { kind: "json-replacement", id, area: "books", bookId }, { kind: "json-replacement", id, area: "states", bookId },
  { kind: "book-notes", id }, { kind: "epub-source", id, sourcePath: "library/a.epub" }, { kind: "epub-import", id },
  { kind: "asset-import", id, outputs: ["book", "note", "state", "source"] }, { kind: "restore-stage", id, memberPaths: ["workspace/workspace.json"] },
  { kind: "restore-activation", id, provenance: "direct-source", memberPaths: [] }, { kind: "workspace-init", id },
  { kind: "workspace-recovery", id, mode: "original-marker" }, { kind: "workspace-recovery", id, mode: "new-identity", memberPaths: [] },
];

describe("SW-05 exact internal artifact namespace", () => {
  it.each(specs)("allocates every new $kind role inside A but never retires its stable parents", spec => {
    const layout = describeArtifacts(spec); expect(Array.isArray(layout)).toBe(true);
    if ("code" in layout) throw new Error("invalid test specification");
    for (const location of layout) {
      expect(location.root.startsWith(`${V3_ARTIFACTS}/`)).toBe(true);
      expect(artifactRootForPath(location.root)).toBe(location.root);
      for (const path of [...location.directories, ...location.slots.map(slot => slot.path)]) expect(validateV3PhysicalPath(path)).toBeNull();
      for (const parent of [V3_ROOT, `${V3_ROOT}/workspace`, V3_ARTIFACTS]) expect(location.directories).not.toContain(parent);
      if (location.role === "preservation") expect(isEmptyWorkingCopyDirectory(location.root)).toBe(false);
    }
  });
  it("preserves exact old/new names for discovery without granting the parent root", () => {
    expect(isJsonStagingRoot(legacy)).toBe(true); expect(isJsonStagingRoot(root)).toBe(true);
    expect(artifactRootForPath(`${legacy}/notes/previous.md`)).toBe(legacy);
    expect(artifactRootForPath(`${root}/notes/previous.md`)).toBe(root);
    for (const parent of [V3_ROOT, `${V3_ROOT}/workspace`, V3_ARTIFACTS]) {
      expect(artifactRootForPath(parent)).toBeUndefined(); expect(isEmptyWorkingCopyDirectory(parent)).toBe(false);
    }
  });
  it("admits only the managed statistics tree under restore staging and activation candidates", () => {
    const relative = `${READING_STATS_ARTIFACT_PATH}/auto-v1/source-device.json`;
    const locations = describeArtifacts({ kind: "restore-activation", id, provenance: "direct-source", memberPaths: [relative] });
    if ("code" in locations) throw new Error("invalid restore activation specification");
    const candidate = locations.find(location => location.role === "candidate");
    expect(candidate?.root).toBe(root);
    for (const path of [`${root}/workspace/artifacts`, `${root}/${READING_STATS_ARTIFACT_PATH}`, `${root}/${relative}`]) {
      expect(validateV3PhysicalPath(path)).toBeNull();
      expect(artifactRootForPath(path)).toBe(root);
    }
    expect(candidate?.directories).toContain(`${root}/${READING_STATS_ARTIFACT_PATH}/auto-v1`);
    expect(candidate?.slots).toContainEqual(expect.objectContaining({ path: `${root}/${relative}` }));
    expect(validateV3PhysicalPath(`${V3_ARTIFACTS}/ob-ebook-staging-restore-${id}/${relative}`)).toBeNull();
  });
  it.each([`${V3_ARTIFACTS}/unknown`, `${V3_ARTIFACTS}/../states/book-A.json`, `${legacy}/workspace/artifacts`,
    `${root}/workspace/artifacts/foreign.bin`, `${root}/${READING_STATS_ARTIFACT_PATH}/auto-v1/private.json`, `${root}/notes/deep/a.md`])("rejects unknown or escaped internal path %s", path => {
    expect(validateV3PhysicalPath(path)).not.toBeNull();
  });
  it("does not retire paired highlight evidence with missing, foreign or drifted ownership guards", async () => {
    const f = retirementDiskVault();
    try {
      const c = ctx(), noteRel = "notes/a.md", workspaceId = "claim-check";
      const guard = (path: string, expectedRaw: Uint8Array) => ({ path, expectedRaw });
      const assets = [guard(V3_MARKER, encode(JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 2,
        bookNoteOwnership: "paired-v1", workspaceId, createdAt: "2026-11-20T00:00:00.000Z" }))),
        guard(`${V3_ROOT}/workspace/books/${bookId}.json`, encode("book")), guard(`${V3_ROOT}/${noteRel}`, encode("note"))];
      const pair = (await bookNoteOwnershipFiles(workspaceId, bookId, noteRel)).map(s => guard(`${V3_ROOT}/${s.path}`, s.bytes));
      const other = (await bookNoteOwnershipFiles(workspaceId, "foreign", "notes/elsewhere.md")).map(s => guard(`${V3_ROOT}/${s.path}`, s.bytes));
      for (const dir of [root, `${V3_ROOT}/workspace/books`, `${V3_ROOT}/notes`]) expect((await f.adapter.mkdir(dir, c)).ok).toBe(true);
      const file = guard(`${root}/${bookId}.highlight.json`, encode("original pair"));
      for (const g of [...assets, ...pair, ...other, file]) expect((await f.adapter.create(g.path, g.expectedRaw, c)).ok).toBe(true);
      const retire = (guards: typeof assets) => f.adapter.removeSettledWorkingCopy({ kind: "highlight-transaction", root, directories: [root], files: [file], guards }, c);
      for (const invalid of [[], [pair[0]], other, [pair[0], pair[0]]]) expect((await retire([...assets, ...invalid])).ok).toBe(false);
      f.write(pair[0].path, encode("changed after commit"));
      expect((await retire([...assets, ...pair])).ok).toBe(false);
      expect([...f.read(file.path)]).toEqual([...file.expectedRaw]); expect(f.calls.filter(c => c.method === "retire-file")).toEqual([]);
      f.write(pair[0].path, pair[0].expectedRaw); // Positive control: only the unchanged, complete original pair grants cleanup.
      expect(await retire([...assets, ...pair])).toMatchObject({ ok: true });
      expect(f.exists(file.path)).toBe(false); for (const claim of pair) expect(f.exists(claim.path)).toBe(true);
    } finally { f.dispose(); }
  });
  it("dual discovery reads names only and does not privilege equal IDs", async () => {
    const f = retirementDiskVault({ desktopApp: true });
    try {
      expect(await f.adapter.mkdir(root, ctx())).toMatchObject({ ok: true });
      expect(await f.adapter.mkdir(legacy, ctx())).toMatchObject({ ok: true });
      const offset = f.calls.length;
      expect(await f.adapter.listJsonStagingRoots(ctx())).toMatchObject({ ok: true, value: expect.arrayContaining([{ path: root, kind: "folder" }, { path: legacy, kind: "folder" }]) });
      expect(f.calls.slice(offset).filter(call => !["read"].includes(call.method))).toEqual([]);
    } finally { f.dispose(); }
  });
  it("retires only the completed operation and keeps stable parent identities", async () => {
    const f = retirementDiskVault({ desktopApp: true, observedRm: true });
    try {
      const c = ctx(); expect(await f.adapter.mkdir(root, c)).toMatchObject({ ok: true });
      const parents = [V3_ROOT, `${V3_ROOT}/workspace`, V3_ARTIFACTS].map(p => ({ path: p, node: f.lookup(p) }));
      const note = `${V3_ROOT}/notes/a.md`; expect(await f.adapter.mkdir(`${V3_ROOT}/notes`, c)).toMatchObject({ ok: true });
      expect(await f.adapter.create(V3_MARKER, encode("marker"), c)).toMatchObject({ ok: true });
      expect(await f.adapter.create(note, encode("committed"), c)).toMatchObject({ ok: true });
      expect(await f.adapter.mkdir(`${root}/notes`, c)).toMatchObject({ ok: true });
      const previous = `${root}/notes/previous.md`; expect(await f.adapter.create(previous, encode("previous"), c)).toMatchObject({ ok: true });
      expect(await f.adapter.removeSettledWorkingCopy({ kind: "book-notes", root, directories: [root, `${root}/notes`],
        files: [{ path: previous, expectedRaw: encode("previous") }], guards: [{ path: V3_MARKER, expectedRaw: encode("marker") }, { path: note, expectedRaw: encode("committed") }] }, c)).toMatchObject({ ok: true });
      expect(f.lookup(root)).toBeNull(); for (const parent of parents) expect(f.lookup(parent.path)).toBe(parent.node);
      expect(f.measure().trashBytes).toBe(0); expect(f.calls.some(call => call.method === "trash")).toBe(false);
    } finally { f.dispose(); }
  });
  it.each(["root-symlink", "workspace-symlink", "lstat-failure"])("rejects %s before allocating any operation bytes", async mode => {
    const f = retirementDiskVault({ desktopApp: true });
    try {
      for (const p of [V3_ROOT, `${V3_ROOT}/workspace`]) mkdirSync(f.physical(p));
      if (mode !== "lstat-failure") {
        const p = mode === "root-symlink" ? V3_ROOT : `${V3_ROOT}/workspace`;
        const retained = mode === "root-symlink" ? "outside-root" : "outside-workspace";
        renameSync(f.physical(p), f.physical(retained)); symlinkSync(f.physical(retained), f.physical(p), "dir");
      } else f.state.beforeDirectoryStat = p => { if (p === `${V3_ROOT}/workspace`) throw new Error("EACCES"); };
      expect(await f.adapter.mkdir(root, ctx())).toMatchObject({ ok: false });
      expect(f.calls.filter(call => call.method === "mkdir" || call.method === "create")).toEqual([]);
      expect(f.calls.some(call => call.method === "trash" || call.method === "native-rmdir")).toBe(false);
    } finally { f.dispose(); }
  });
  it.each(["before", "during-parent-check"])("refuses a same-path replacement SDK root %s before writing inside it", async when => {
    const f = retirementDiskVault({ desktopApp: true });
    try {
      expect(await f.adapter.mkdir(root, ctx())).toMatchObject({ ok: true });
      if (when === "before") f.replaceDirectoryIndex(root);
      else {
        let replaced = false;
        f.state.beforeDirectoryStat = path => { if (path === V3_ROOT && !replaced) { replaced = true; f.replaceDirectoryIndex(root); } };
      }
      const offset = f.calls.length;
      expect(await f.adapter.mkdir(`${root}/notes`, ctx())).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(f.calls.slice(offset).filter(c => c.method === "mkdir" || c.method === "create")).toEqual([]);
    } finally { f.dispose(); }
  });
  it("publishes a new empty workspace on disk and removes only its two process records and skeleton", async () => {
    const f = retirementDiskVault({ desktopApp: true, observedRm: true });
    try {
      const operation = { ...ctx(), bookId: undefined }, store = new V3WorkspaceStore(f.adapter);
      const remove = f.adapter.removeSettledWorkingCopy.bind(f.adapter);
      let retirement: unknown;
      f.adapter.removeSettledWorkingCopy = async (request, context) => {
        const result = await remove(request, context); retirement = result; return result;
      };
      const initialized = await store.validateOrInitialize(operation, true);
      expect(initialized, JSON.stringify({ initialized, retirement })).toMatchObject({ ok: true, value: { cleanup: { status: "retired" } } });
      expect(await f.adapter.listJsonStagingRoots(operation)).toMatchObject({ ok: true, value: [] });
      expect(f.lookup(V3_ARTIFACTS)).not.toBeNull(); expect(f.lookup(V3_MARKER)).not.toBeNull();
      expect(f.calls.some(c => c.method === "trash")).toBe(false);
      expect(f.calls.filter(c => c.method === "retire-file").map(c => c.path.split("/").pop())).toEqual(["bootstrap.json", "settled.json"]);
    } finally { f.dispose(); }
  });
  it("retires a confirmed EPUB import without touching another operation or unknown artifacts", async () => {
    const f = retirementDiskVault({ desktopApp: true, observedRm: true });
    try {
      const operation = { ...ctx(), bookId: undefined }, store = new V3WorkspaceStore(f.adapter);
      expect((await store.validateOrInitialize(operation, true)).ok).toBe(true);
      const importedBookId = "12345678-1234-4234-8234-123456789abc";
      const pending = `${root}/notes/previous.md`, unknown = `${V3_ARTIFACTS}/foreign.bin`;
      const bytes = encode("EPUB checkpoint fixture bytes"), pendingBytes = encode("other operation's retained preimage");
      const unknownBytes = encode("an external file without a writer witness");
      expect((await f.adapter.mkdir(root, ctx())).ok).toBe(true);
      expect((await f.adapter.mkdir(`${root}/notes`, ctx())).ok).toBe(true);
      expect((await f.adapter.create(pending, pendingBytes, ctx())).ok).toBe(true);
      f.write(unknown, unknownBytes);
      const parent = f.lookup(V3_ARTIFACTS), offset = f.calls.length;
      const service = createReaderDataService({ workspaceStore: store, newBookId: () => importedBookId,
        publicationService: { inspectBytes: async (_bytes: Uint8Array, _format: "epub", context: OperationContext) =>
          okResult(context.operationId, { title: "Imported", authors: [], format: "epub" }) } as unknown as PublicationService,
      });
      const imported = await service.importBook({ fileName: "imported.epub", bytes }, operation);
      expect(imported).toMatchObject({ ok: true, value: { kind: "imported", bookId: importedBookId, cleanup: { status: "retired" } } });
      if (!imported.ok || imported.value.kind !== "imported") throw new Error("expected confirmed EPUB import");
      expect(await f.adapter.listImportStageRoots(operation)).toMatchObject({ ok: true, value: [] });
      expect(await f.adapter.listJsonStagingRoots(operation)).toMatchObject({ ok: true, value: [{ path: root, kind: "folder" }] });
      const book = validateBookDocumentV3(imported.value.book);
      if (!book.ok) throw new Error("expected a valid imported BookDocument");
      expect([...f.read(`${V3_ROOT}/${book.value.source.path}`)]).toEqual([...bytes]);
      expect([...f.read(pending)]).toEqual([...pendingBytes]);
      expect([...f.read(unknown)]).toEqual([...unknownBytes]);
      expect(f.lookup(V3_ARTIFACTS)).toBe(parent);
      const retirement = f.calls.slice(offset).filter(call => call.method === "retire-file");
      expect(retirement.map(call => call.path.split("/").pop())).toEqual(["import-note.json", "import-source.json", "import.json", "import-settled.json"]);
      expect(f.calls.slice(offset).some(call => call.method === "trash")).toBe(false);
    } finally { f.dispose(); }
  });
  it("mobile mode uses SDK parents without loading Node", async () => {
    const f = retirementDiskVault({ desktopApp: false });
    try { expect(await f.adapter.mkdir(root, ctx())).toMatchObject({ ok: true }); expect(f.state.moduleLoads).toEqual([]); }
    finally { f.dispose(); }
  });
  it.each([V3_ROOT, `${V3_ROOT}/workspace`, V3_ARTIFACTS])("never renames stable parent %s", async parent => {
    const f = retirementDiskVault({ desktopApp: true });
    try { expect(await f.adapter.rename(parent, root, ctx())).toMatchObject({ ok: false, error: { code: "security-rejected" } }); expect(f.calls).toEqual([]); }
    finally { f.dispose(); }
  });
});
