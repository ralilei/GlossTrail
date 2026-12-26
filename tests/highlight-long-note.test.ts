import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { createHash } from "node:crypto";
import { buildSectionTextMap, captureEpubTextLocatorAt } from "../src/anchor";
import { EPUB_TEXT_NORMALIZATION, type Result } from "../src/data/contracts";
import { createV3BookNotes } from "../src/data/book-notes-adapter-v3";
import { parseSemanticBookNoteV3 } from "../src/data/book-notes-v3-semantic";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { readerDataCommandForIntent } from "../src/data/reader-data-contracts";
import { encodeEpubLocatorV3, validateBookDocumentV3 } from "../src/data/v3-models";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { createPublicationService } from "../src/data/publication-service";
import { EpubPublicationAdapter } from "../src/publication/epub-publication-adapter";
import { V3_ARTIFACTS, V3_DIRECTORIES, V3_ROOT, V3_MARKER, v3BookPath } from "../src/data/v3-paths";
import { createG4RuntimeFixture, g4FixtureContext, renderFixtureNode } from "./helpers/g4-runtime-fixtures";

const decoded = new TextDecoder(), enc = new TextEncoder();
const measure = Reflect.get(globalThis, "process")?.env.OB_EBOOK_LONG_NOTE_MEASURE === "1";
beforeAll(() => {
  if (!measure) return;
  // Match the initial canonical bytes between builds; leave performance.now and timers real.
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-20T00:00:00.000Z"));
  let seq = 0;
  vi.spyOn(crypto, "randomUUID").mockImplementation(() => `fee1face-0000-4000-8000-${(++seq).toString(16).padStart(12, "0")}`);
});
afterAll(() => { if (measure) { vi.restoreAllMocks(); vi.useRealTimers(); } });
function unwrap<T>(r: Result<T>): T { if (!r.ok) throw Error(JSON.stringify(r.error)); return r.value; }

it.each(["memory", "disk", "paired-files"])('%s: creates and deletes beside 150 existing excerpts without changing their notes or hashes', async host => {
  // The workspace ID also contains "1-0". Synthetic excerpt edits must never change its URI.
  if (host === "memory" && !measure) {
    const random = vi.spyOn(crypto, "randomUUID").mockReturnValueOnce("11111111-0123-4123-8123-123456789abc");
    onTestFinished(() => random.mockRestore());
  }
  const count = 150, f = await createG4RuntimeFixture("normal", count + 2, 2, host === "paired-files" ? "paired" : "embedded");
  const { vault, bookId, notePath } = f, ctx = g4FixtureContext(bookId);
  // Disk exercises the real adapter's conditional update and verified retirement capabilities.
  // Copy only canonical synthetic input; fixture setup's retained import files are not benchmark work.
  const disk = host !== "memory" ? retirementDiskVault() : undefined;
  if (disk) {
    onTestFinished(() => disk.dispose());
    for (const d of V3_DIRECTORIES) disk.mkdir(`${V3_ROOT}/${d}`);
    for (const [p, raw] of vault.files) if (p.startsWith(`${V3_ROOT}/`) && !p.startsWith(`${V3_ARTIFACTS}/`)) disk.write(p, raw);
  }
  const adapter = disk?.adapter ?? vault, store = disk ? new V3WorkspaceStore(adapter) : f.store;
  const publication = disk ? unwrap(createPublicationService("long-note-disk", { adapters: [new EpubPublicationAdapter(adapter)] })) : f.publication;
  const read = (path: string) => disk ? disk.read(path) : vault.files.get(path)!;
  const seed = (path: string, raw: Uint8Array) => disk ? disk.write(path, raw) : vault.files.set(path, raw);
  const workspaceId = JSON.parse(decoded.decode(vault.files.get(V3_MARKER))).workspaceId;
  const bookPath = v3BookPath(bookId, "books"); if (typeof bookPath !== "string") throw Error("Invalid fixture Book path");
  const notes = createV3BookNotes({ vaultAdapter: adapter, workspaceStore: store, publicationService: publication });
  const service = createV3ReaderDataService({ workspaceStore: store, bookNotes: notes, publicationService: publication });
  if (disk) unwrap(await service.initialize(g4FixtureContext()));
  const handle = unwrap(await publication.open({ sourceId: bookId, format: "epub", relativePath: f.book.source.path }, ctx, { expectedSha256: f.book.source.sha256 }));
  try {
    const section = handle.content!()[0], root = document.createElement("div");
    for (const n of section.nodes) root.appendChild(renderFixtureNode(n));
    const map = buildSectionTextMap(root, section.sourceHref, undefined, EPUB_TEXT_NORMALIZATION);
    const locator = (i: number) => {
      const text = `G4 passage 1-${i}.`, start = map.text.indexOf(text);
      const captured = start < 0 ? undefined : captureEpubTextLocatorAt(map, start, start + text.length, "highlight");
      if (!captured) throw Error(`Fixture passage not found: ${i}`); return captured;
    };
    const original = vault.files.get(notePath)!, parsed = await parseSemanticBookNoteV3(original, bookId, workspaceId);
    if (!parsed.ok) throw Error(parsed.reason);
    const [first] = parsed.value.units, template = decoded.decode(original.subarray(first.start, first.end));
    const annotations = [], units = [];
    for (let i = 0; i < count; ++i) {
      const id = i === 0 ? first.annotationId : `${i.toString(16).padStart(8, "0")}-1234-4234-8234-123456789abc`;
      const selected = locator(i), encoded = encodeEpubLocatorV3(selected); if (!encoded.ok) throw Error("invalid fixture locator");
      annotations.push({ ...f.book.annotations[0], locator: encoded.value, annotationId: id, excerpt: selected.payload.quote.exact });
      units.push(template.replaceAll(first.annotationId, id).replace(/G4 passage 1(\\?)-0/g, `G4 passage 1$1-${i}`));
    }
    const seeded = { ...f.book, annotations }; expect(validateBookDocumentV3(seeded).ok).toBe(true);
    seed(bookPath, enc.encode(JSON.stringify(seeded)));
    seed(notePath, enc.encode(decoded.decode(original.subarray(0, first.start)) + units.join("\n") + decoded.decode(original.subarray(first.end))));
    const initial = unwrap(await notes.load(bookId, ctx)).units;
    expect(initial.map(u => u.excerpt)).toEqual(annotations.map(a => a.excerpt));
    const selection = locator(count), samples: { createMs: number; deleteMs: number }[] = [];
    const inputSha = [bookPath, notePath, `ob-ebook/${seeded.source.path}`].map(path => createHash("sha256").update(read(path)).digest("hex"));
    const cycles = measure ? 6 : 1;
    const io: Record<string, number>[] = [];
    let artifactBytes = 0;
    if (disk) {
      const create = disk.host.createBinary;
      disk.host.createBinary = (path, bytes) => {
        if (path.startsWith(V3_ARTIFACTS + "/")) artifactBytes += bytes.byteLength;
        return create(path, bytes);
      };
    }
    for (let i = 0; i < cycles; ++i) {
      const id = crypto.randomUUID(), current = unwrap(await store.readBook(bookId, ctx));
      const cmd = readerDataCommandForIntent({ kind: "create-highlight", bookId, annotationId: id, expectedRevision: Number(current.revision),
        expectedSource: f.book.source, locator: selection, sectionPath: ["G4 Chapter"] });
      const start = disk?.calls.length ?? 0; artifactBytes = 0;
      const t0 = performance.now(), created = unwrap(await service.apply(cmd, ctx)), createMs = performance.now() - t0;
      if (created.kind !== "annotation-created" || typeof created.entryHash !== "string") throw Error("Missing durable create receipt");
      const remove = readerDataCommandForIntent({ kind: "remove-highlight", bookId, annotationId: id, expectedEntryHash: created.entryHash });
      const mid = disk?.calls.length ?? 0, createBytes = artifactBytes; artifactBytes = 0;
      const t1 = performance.now(), deleted = unwrap(await service.apply(remove, ctx)), deleteMs = performance.now() - t1;
      if (disk) io.push({ createBytes, deleteBytes: artifactBytes,
        createRenames: disk.calls.slice(start, mid).filter(c => c.method === "rename").length,
        deleteRenames: disk.calls.slice(mid).filter(c => c.method === "rename").length });
      expect(deleted.kind).toBe("annotation-removed"); samples.push({ createMs, deleteMs });
      expect(unwrap(await notes.load(bookId, ctx)).units).toEqual(initial);
      expect(decoded.decode(read(notePath))).toContain(f.freeArea);
      if (disk) expect(disk.lookup(V3_ARTIFACTS)?.children).toHaveLength(0);
    }
    if (host === "paired-files" && disk) {
      expect(JSON.parse(decoded.decode(disk.read(V3_MARKER))).schemaVersion).toBe(2);
      const target = initial[75]; expect(target.noteMarkdown).toBeTruthy();
      const oldNote = disk.read(notePath), semantic = await parseSemanticBookNoteV3(oldNote, bookId, workspaceId);
      if (!semantic.ok) throw Error(semantic.reason);
      const { start, end } = semantic.value.units[75];
      const startCall = disk.calls.length;
      const outcome = unwrap(await service.apply(readerDataCommandForIntent({ kind: "remove-highlight-and-note", confirmed: true,
        bookId, annotationId: target.annotationId, expectedEntryHash: target.entryHash }), ctx));
      expect(outcome).toMatchObject({ kind: "annotation-removed", mode: "with-note" });
      expect(outcome).not.toHaveProperty("cleanupWarning");
      const ops = disk.calls.slice(startCall);
      if (Reflect.get(globalThis, "process")?.env.OB_EBOOK_JOINT_IO === "1") console.info("PAIRED-JOINT-IO", JSON.stringify(Object.fromEntries(
        ["create", "mkdir", "rename", "process", "retire-file", "rmdir"].map(m => [m, ops.filter(c => c.method === m).length]))));
      expect(ops.filter(c => c.method === "process").map(c => c.path)).toEqual([bookPath, notePath, bookPath]);
      for (const m of ["create", "mkdir", "retire-file", "rmdir"]) expect(ops.filter(c => c.method === m), m).toHaveLength(1);
      expect(ops.filter(c => c.method === "rename")).toHaveLength(0);
      const out = disk.read(notePath);
      expect(out.length).toBe(oldNote.length - (end - start));
      expect(out.subarray(0, start)).toEqual(oldNote.subarray(0, start)); expect(out.subarray(start)).toEqual(oldNote.subarray(end));
      expect(disk.lookup(V3_ARTIFACTS)?.children).toHaveLength(0);
    }
    if (cycles > 1) console.info("LONG-NOTE-SAVE", JSON.stringify({ host, count, inputSha, samples, io }));
  } finally { unwrap(await handle.close(ctx)); service.dispose?.(); f.service.dispose?.(); }
}, 120_000);
