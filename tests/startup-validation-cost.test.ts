import { describe, expect, it, vi } from "vitest";
import { okResult, type OperationContext, type Result } from "../src/data/contracts";
import { activateStagedRestoreNew, inspectRestoreActivations, settleRestoreActivation, verifyStagedRestoreNew } from "../src/data/backup-restore";
import { createReaderDataService } from "../src/data/reader-data-service";
import { V3ReaderSession } from "../src/data/reader-session";
import type { PublicationHandle, PublicationService } from "../src/data/publication-contracts";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const encoder = new TextEncoder();
const raw = (value: unknown) => encoder.encode(JSON.stringify(value));
const context = (): OperationContext => ({ operationId: "validation-cost", generation: 0, signal: new AbortController().signal });
const timestamp = "2026-10-27T00:00:00.000Z";
const marker = { kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId: "pinned-workspace", createdAt: timestamp };
const directories = ["library", "notes", "workspace", "workspace/books", "workspace/states"];
const stage = "ob-ebook-staging-restore-123e4567-e89b-12d3-a456-426614174091";
const evidence = "ob-ebook-restore-activation-123e4567-e89b-12d3-a456-426614174092";
const digest = async (bytes: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(byte => byte.toString(16).padStart(2, "0")).join("");
function value<T>(result: Result<T>): T { if (!result.ok) throw Error(JSON.stringify(result.error)); return result.value; }
function mutations(vault: G3MemoryVault) { return vault.calls.filter(call => ["create", "write", "mkdir", "rename", "delete", "cleanup"].includes(call.method)); }
async function fixture(count = 12, established = true) {
  const vault = new G3MemoryVault(), source = encoder.encode("source fixture");
  vault.dirs.add("ob-ebook");
  for (const directory of directories) vault.dirs.add(`ob-ebook/${directory}`);
  vault.files.set("ob-ebook/workspace/workspace.json", raw(marker));
  for (let index = 0; index < count; index++) {
    const bookId = `book-${index}`;
    vault.files.set(`ob-ebook/workspace/books/${bookId}.json`, raw({
      kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 0,
      metadata: { title: bookId, authors: [], format: "epub" },
      source: { path: `library/${bookId}.epub`, sha256: await digest(source), byteSize: source.length },
      note: { path: `notes/${bookId}.md`, format: "reading-notes-v3" }, annotations: [], createdAt: timestamp, updatedAt: timestamp,
    }));
    vault.files.set(`ob-ebook/workspace/states/${bookId}.json`, raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 0 }));
    vault.files.set(`ob-ebook/library/${bookId}.epub`, source.slice());
    const root = `ob-ebook-staging-123e4567-e89b-12d3-a456-${String(index).padStart(12, "0")}`;
    for (const directory of ["", "workspace", "workspace/books", "workspace/states"]) vault.dirs.add(directory ? `${root}/${directory}` : root);
  }
  if (established) {
    // Migrate once with the real adapter. Measure an independent cold reopen of the owned library.
    value(await new V3WorkspaceStore(vault, () => undefined).validateExistingWorkspace(context(), marker.workspaceId));
    vault.calls.length = 0;
  }
  return { vault, store: new V3WorkspaceStore(vault, () => undefined) };
}
async function settledFixture(count = 12) {
  const f = await fixture(count, false), files = [];
  f.vault.dirs.add(stage);
  for (const directory of directories) f.vault.dirs.add(`${stage}/${directory}`);
  for (const [path, bytes] of [...f.vault.files]) {
    if (!path.startsWith("ob-ebook/")) continue;
    const relative = path.slice("ob-ebook/".length);
    f.vault.files.set(`${stage}/${relative}`, bytes.slice());
    files.push({ path: relative, kind: relative === "workspace/workspace.json" ? "marker" : relative.startsWith("workspace/books/") ? "workspace"
      : relative.startsWith("workspace/states/") ? "state" : "source", bytes: bytes.length, sha256: await digest(bytes) });
  }
  const manifestBytes = raw({ format: "ob-ebook-backup", formatVersion: 1, backupId: "123e4567-e89b-12d3-a456-426614174090",
    createdAt: timestamp, workspaceId: marker.workspaceId, profile: "full", sourceIncluded: true, dataModel: "ob-ebook-v3", files });
  f.vault.files.set(`${stage}/backup-manifest.json`, manifestBytes);
  const intent = raw({ kind: "restore-activation", version: 1, stageRoot: stage, manifestSha256: await digest(manifestBytes), workspaceId: marker.workspaceId,
    candidateRoot: "ob-ebook-staging-123e4567-e89b-12d3-a456-426614174092", retainedEmptyRoot: "ob-ebook-empty-123e4567-e89b-12d3-a456-426614174092", inventoryDigest: "0".repeat(64) });
  f.vault.dirs.add(evidence);
  f.vault.files.set(`${evidence}/activation.json`, intent);
  f.vault.files.set(`${evidence}/settled.json`, raw({ kind: "restore-activation-settled", version: 1, intentSha256: await digest(intent) }));
  return f;
}
function session(f: Awaited<ReturnType<typeof fixture>>) {
  const publication = { open: vi.fn<PublicationService["open"]>(async (source, ctx) => {
    // Disposable byte provider: target source reads remain observable, unrelated EPUB reads are forbidden by the test.
    const bytes = await f.vault.read(`ob-ebook/${source.relativePath}`, ctx);
    if (!bytes.ok) return bytes;
    return okResult(ctx.operationId, { close: async (closeContext: OperationContext) => okResult(closeContext.operationId, undefined) } as PublicationHandle);
  }) } as unknown as PublicationService;
  return { reader: new V3ReaderSession({ publicationService: publication,
    readerDataService: createReaderDataService({ workspaceStore: f.store, publicationService: publication }) }), publication };
}

describe("startup and reader validation work boundaries", () => {
  it("blocks first ownership conversion with unresolved Book replacement evidence", async () => {
    const f = await fixture(1, false);
    const book = "ob-ebook/workspace/books/book-0.json";
    const backup = "ob-ebook-staging-123e4567-e89b-12d3-a456-000000000000/workspace/books/book-0.json.old";
    f.vault.files.set(backup, f.vault.files.get(book)!.slice());
    f.vault.files.delete(book);
    const before = [...f.vault.files];
    expect(await f.store.validateExistingWorkspace(context(), marker.workspaceId)).toMatchObject({ ok: false, error: { code: "partial" } });
    expect([...f.vault.files]).toEqual(before);
    expect(mutations(f.vault)).toEqual([]);
  });
  it.each([1, 24])("startup validates identity/layout without parsing %i books or reading legacy JSON roots", async count => {
    const f = await fixture(count);
    value(await f.store.validateExistingWorkspace(context(), marker.workspaceId));
    expect(f.vault.calls.filter(call => call.method === "read").map(call => call.path)).toEqual([
      "ob-ebook/workspace/workspace.json", "ob-ebook/workspace/workspace.json",
    ]);
    // New bootstrap duties require names, not historical replacement payloads or BookDocument reads.
    expect(f.vault.calls.filter(call => call.method === "json-roots")).toHaveLength(1);
    expect(f.vault.calls.some(call => call.method === "import-roots")).toBe(false);
    expect(mutations(f.vault)).toEqual([]);
  });
  it("opening a validated target never awaits deferred unrelated book/staging reads", async () => {
    const f = await fixture();
    value(await f.store.validateExistingWorkspace(context(), marker.workspaceId));
    f.vault.calls.length = 0;
    let entered!: () => void, release!: () => void;
    const unrelated = new Promise<"unrelated">(resolve => { entered = () => resolve("unrelated"); });
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.vault.hook = async (call, phase) => {
      if (phase === "before" && (call.method === "json-roots" || call.method === "read" && call.path === "ob-ebook/workspace/books/book-1.json")) {
        entered(); await gate;
      }
    };
    const { reader } = session(f), opening = reader.load("book-0", context());
    const winner = await Promise.race([opening.then(() => "opened"), unrelated]);
    release();
    const opened = await opening;
    expect(winner).toBe("opened");
    expect(opened.ok).toBe(true);
    expect(f.vault.calls.filter(call => call.method === "read").map(call => call.path)).toEqual([
      "ob-ebook/workspace/workspace.json", "ob-ebook/workspace/workspace.json",
      "ob-ebook/workspace/books/book-0.json", "ob-ebook/library/book-0.epub",
    ]);
    expect(f.vault.calls.some(call => call.method === "list" || call.method === "json-roots")).toBe(false);
    expect(mutations(f.vault)).toEqual([]);
    value(await reader.dispose(context()));
  });
  it("whole-workspace inspection still scans every book and retained JSON root explicitly", async () => {
    const f = await fixture(12);
    value(await f.store.validateExistingWorkspace(context(), marker.workspaceId));
    f.vault.calls.length = 0;
    value(await f.store.validateWorkspace(context(), marker.workspaceId));
    expect(f.vault.calls.filter(call => call.method === "read" && call.path.startsWith("ob-ebook/workspace/books/"))).toHaveLength(12);
    expect(f.vault.calls.filter(call => call.method === "json-roots")).toHaveLength(2);
    expect(mutations(f.vault)).toEqual([]);
  });
  it.each(["missing", "invalid", "foreign"])("each reader open freshly rejects a %s marker without using earlier admission", async mode => {
    const f = await fixture();
    value(await f.store.validateExistingWorkspace(context(), marker.workspaceId));
    const { reader, publication } = session(f);
    value(await reader.load("book-0", context()));
    vi.mocked(publication.open).mockClear();
    const pinned = f.vault.files.get("ob-ebook/workspace/workspace.json")!.slice();
    if (mode === "missing") f.vault.files.delete("ob-ebook/workspace/workspace.json");
    else f.vault.files.set("ob-ebook/workspace/workspace.json", mode === "invalid" ? encoder.encode("{") : raw({ ...marker, workspaceId: "foreign" }));
    f.vault.calls.length = 0;
    expect((await reader.load("book-0", context())).ok).toBe(false);
    expect(publication.open).not.toHaveBeenCalled();
    expect(mutations(f.vault)).toEqual([]);
    expect(f.vault.calls.some(call => call.path.startsWith("ob-ebook/workspace/books/"))).toBe(false);
    f.vault.files.set("ob-ebook/workspace/workspace.json", pinned);
    value(await reader.load("book-0", context()));
    value(await reader.dispose(context()));
  });
  it.each(["book", "source"])("a missing target %s is still rejected without creating or adopting anything", async mode => {
    const f = await fixture();
    value(await f.store.validateExistingWorkspace(context(), marker.workspaceId));
    f.vault.files.delete(mode === "book" ? "ob-ebook/workspace/books/book-0.json" : "ob-ebook/library/book-0.epub");
    const before = [...f.vault.files]; f.vault.calls.length = 0;
    expect((await session(f).reader.load("book-0", context())).ok).toBe(false);
    expect([...f.vault.files]).toEqual(before);
    expect(mutations(f.vault)).toEqual([]);
  });
  it.each(["books", "states"] as const)("missing target %s still discovers retained replacement evidence after bounded startup", async kind => {
    const f = await fixture(), root = "ob-ebook-staging-123e4567-e89b-12d3-a456-000000000000";
    const canonical = `ob-ebook/workspace/${kind}/book-0.json`, backup = `${root}/workspace/${kind}/book-0.json.old`, candidate = backup.slice(0, -4);
    f.vault.files.set(backup, f.vault.files.get(canonical)!.slice());
    f.vault.files.set(candidate, encoder.encode("unconfirmed candidate retained"));
    f.vault.files.delete(canonical);
    const before = [...f.vault.files];
    value(await f.store.validateExistingWorkspace(context(), marker.workspaceId));
    f.vault.calls.length = 0;
    const operation = { ...context(), bookId: "book-0" };
    const result = kind === "books" ? await f.store.readBook("book-0", operation) : await f.store.readState("book-0", operation);
    expect(result).toMatchObject({ ok: false, error: { code: "partial", cause: { kind: "json-replacement-interrupted" } } });
    expect(f.vault.calls.some(call => call.method === "json-roots")).toBe(true);
    expect([...f.vault.files]).toEqual(before);
    expect(mutations(f.vault)).toEqual([]);
  });
  it.each(["absent", "empty", "foreign", "unknown-member"])("startup cannot initialize/adopt a transient %s root", async mode => {
    const f = await fixture();
    value(await f.store.validateExistingWorkspace(context(), marker.workspaceId));
    if (mode === "absent" || mode === "empty") {
      f.vault.files.clear(); f.vault.dirs.clear();
      if (mode === "empty") f.vault.dirs.add("ob-ebook");
    } else if (mode === "foreign") f.vault.files.set("ob-ebook/workspace/workspace.json", raw({ ...marker, workspaceId: "foreign" }));
    else f.vault.files.set("ob-ebook/unknown.md", encoder.encode("preserve"));
    const before = [...f.vault.files]; f.vault.calls.length = 0;
    expect((await f.store.validateExistingWorkspace(context())).ok).toBe(false);
    expect([...f.vault.files]).toEqual(before);
    expect(mutations(f.vault)).toEqual([]);
  });
  it("startup fails closed when the marker changes across layout I/O", async () => {
    const f = await fixture();
    f.vault.hook = (call, phase) => {
      if (phase === "after" && call.method === "list" && call.path === "ob-ebook/library") {
        f.vault.files.set("ob-ebook/workspace/workspace.json", raw({ ...marker, createdAt: "2026-10-28T00:00:00.000Z" }));
      }
    };
    expect(await f.store.validateExistingWorkspace(context(), marker.workspaceId)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(mutations(f.vault)).toEqual([]);
  });
  it.each([1, 24])("completed startup never depends on retained provenance or %i old staged assets", async count => {
    const f = await settledFixture(count);
    const inspected = value(await inspectRestoreActivations(f.vault, context()));
    expect(inspected).toMatchObject({ blocked: false, records: [{ status: "settled", workspaceId: marker.workspaceId }] });
    expect(f.vault.calls.filter(call => call.method === "read").map(call => call.path)).toEqual([
      `${evidence}/activation.json`, `${evidence}/settled.json`,
    ]);
    expect(mutations(f.vault)).toEqual([]);
  });
  it.each(["missing-manifest", "changed-manifest", "missing-marker", "changed-marker", "missing-receipt", "wrong-receipt", "invalid-intent"])("completion is independent of old provenance but fails closed without proof: %s", async mode => {
    const f = await settledFixture();
    const manifestPath = `${stage}/backup-manifest.json`, markerPath = `${stage}/workspace/workspace.json`, receiptPath = `${evidence}/settled.json`;
    if (mode === "missing-manifest") f.vault.files.delete(manifestPath);
    if (mode === "changed-manifest") f.vault.files.set(manifestPath, raw({ workspaceId: "foreign" }));
    if (mode === "missing-marker") f.vault.files.delete(markerPath);
    if (mode === "changed-marker") f.vault.files.set(markerPath, raw({ ...marker, workspaceId: "foreign" }));
    if (mode === "missing-receipt") f.vault.files.delete(receiptPath);
    if (mode === "wrong-receipt") f.vault.files.set(receiptPath, raw({ kind: "restore-activation-settled", version: 1, intentSha256: "0".repeat(64) }));
    if (mode === "invalid-intent") f.vault.files.set(`${evidence}/activation.json`, raw({ kind: "restore-activation", stageRoot: "ob-ebook" }));
    const before = [...f.vault.files];
    const remainsUnconfirmed = ["missing-receipt", "wrong-receipt", "invalid-intent"].includes(mode);
    expect(value(await inspectRestoreActivations(f.vault, context())).blocked).toBe(remainsUnconfirmed);
    expect(f.vault.calls.some(call => call.method === "read" && call.path.startsWith(`${stage}/`))).toBe(false);
    expect([...f.vault.files]).toEqual(before);
    expect(mutations(f.vault)).toEqual([]);
  });
  it("historical asset corruption does not revoke settled admission, but explicit full verification and activation still reject it", async () => {
    const f = await settledFixture();
    f.vault.files.set(`${stage}/library/book-0.epub`, encoder.encode("corrupt old asset"));
    f.vault.files.set("ob-ebook/notes/later.md", encoder.encode("later user edit"));
    const before = [...f.vault.files], beforeDirs = [...f.vault.dirs];
    expect(value(await inspectRestoreActivations(f.vault, context())).blocked).toBe(false);
    expect((await verifyStagedRestoreNew({ vault: f.vault }, stage, context())).ok).toBe(false);
    const intent = JSON.parse(new TextDecoder().decode(f.vault.files.get(`${evidence}/activation.json`)!));
    expect((await activateStagedRestoreNew({ vault: f.vault }, { root: stage, manifestSha256: intent.manifestSha256 }, context())).ok).toBe(false);
    // Settlement also independently verifies bytes; make the evidence pending without modifying the live tree.
    f.vault.files.delete(`${evidence}/settled.json`);
    expect((await settleRestoreActivation({ vault: f.vault }, { root: evidence, manifestSha256: intent.manifestSha256 }, context())).ok).toBe(false);
    expect([...f.vault.files]).toEqual(before.filter(([path]) => path !== `${evidence}/settled.json`));
    expect([...f.vault.dirs]).toEqual(beforeDirs);
    expect(mutations(f.vault)).toEqual([]);
  });
  it("cancellation during metadata inspection never admits a settled record", async () => {
    const f = await settledFixture(), controller = new AbortController();
    f.vault.hook = (call, phase) => { if (phase === "after" && call.path === `${evidence}/settled.json`) controller.abort(); };
    expect(await inspectRestoreActivations(f.vault, { ...context(), signal: controller.signal })).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(mutations(f.vault)).toEqual([]);
  });
});
