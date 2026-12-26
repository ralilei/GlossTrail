import { describe, expect, it, vi } from "vitest";
import type { Vault } from "obsidian";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import { createV3ReaderDataService } from "../src/data/v3-reader-data-service";
import { decodeEpubLocatorV3, validateBookDocumentV3 } from "../src/data/v3-models";
import { V3ReaderSession } from "../src/data/reader-session";
import { artifactRootForPath, isJsonStagingRoot } from "../src/data/v3-paths";
import { readerDataCommandForIntent } from "../src/data/reader-data-contracts";
import type { ReaderDataService, DirectNotification, Unsubscribe } from "../src/data/reader-data-contracts";
import { createDomainError, type OperationContext, type Result } from "../src/data/contracts";
import { bookNoteOwnershipFiles } from "../src/data/book-note-ownership";
import { inspectBootstrapResponsibilities } from "../src/data/bootstrap-responsibilities";
import { V3WorkspaceStore } from "../src/data/workspace-store";
import { createG4RuntimeFixture, g4FixtureContext } from "./helpers/g4-runtime-fixtures";

type EventService = ReaderDataService & { startExternalFileEvents(context: OperationContext): Result<Unsubscribe>; dispose(): void };
function value<T>(result: Result<T>): T { if (!result.ok) throw new Error(JSON.stringify(result)); return result.value; }
async function setup(variant: Parameters<typeof createG4RuntimeFixture>[0] = "normal", ownership: "paired" | "embedded" = "paired") {
  const fixture = await createG4RuntimeFixture(variant, 2, 2, ownership);
  const service = createV3ReaderDataService({ workspaceStore: fixture.store, bookNotes: fixture.notes,
    publicationService: fixture.publication, vaultAdapter: fixture.vault } as Parameters<typeof createV3ReaderDataService>[0]) as EventService;
  const context = g4FixtureContext(fixture.bookId);
  const notifications: DirectNotification[] = [];
  const start = service.startExternalFileEvents(g4FixtureContext());
  const stop = value(start);
  const unsubscribe = value(service.subscribeBook!(fixture.bookId, (event) => notifications.push(event), context));
  return { ...fixture, service, context, notifications, stop, unsubscribe };
}
async function until(check: () => boolean) { await expect.poll(check, { timeout: 3000 }).toBe(true); }
async function documentOf(f: Awaited<ReturnType<typeof setup>>) {
  const checked = validateBookDocumentV3(value(await f.store.readBook(f.bookId, f.context)));
  if (!checked.ok) throw new Error(JSON.stringify(checked)); return checked.value;
}
function writes(f: Awaited<ReturnType<typeof setup>>, offset: number) {
  return f.vault.calls.slice(offset).filter((call) => ["mkdir", "create", "write", "activate", "rename", "delete", "cleanup"].includes(call.method));
}
function isJsonStagePath(path: string) {
  const root = artifactRootForPath(path);
  return !!root && isJsonStagingRoot(root);
}

// The event port is intentionally fire-and-forget; wait for a quiet turn after observed fixture I/O.
async function settled(f: Awaited<ReturnType<typeof setup>>) {
  let previous = -1; let quiet = 0;
  await expect.poll(() => {
    const length = f.vault.calls.length;
    quiet = previous === length ? quiet + 1 : 0; previous = length;
    return quiet >= 2;
  }, { interval: 10, timeout: 3000 }).toBe(true);
}

describe("G4 application external file coordination", () => {
  it("refuses automatic following when 64 pending rename observations are exceeded", async () => {
    const f = await setup();
    try {
      const before = await documentOf(f);
      const destination = "ob-ebook/notes/capacity-terminal.md";
      const note = f.vault.files.get(f.notePath)!.slice();
      // Deliver one synchronous event burst before the coordinator's async tail can settle any observation.
      for (let index = 0; index < 64; index++) f.vault.emit({ kind: "rename",
        previousPath: `ob-ebook/notes/unowned-${index}.md`, path: `ob-ebook/notes/unowned-next-${index}.md` });
      f.vault.files.delete(f.notePath); f.vault.files.set(destination, note);
      const offset = f.vault.calls.length;
      f.vault.emit({ kind: "rename", previousPath: f.notePath, path: destination });
      await settled(f);
      expect(await documentOf(f)).toEqual(before);
      expect(Array.from(f.vault.files.get(destination)!)).toEqual(Array.from(note));
      expect(writes(f, offset)).toEqual([]);
      expect(f.notifications.some((event) => event.payload.kind === "external-note-renamed")).toBe(false);
    } finally { f.stop(); f.unsubscribe(); f.service.dispose(); }
  });
  it("publishes one authoritative projection event per external note edit/delete/restore", async () => {
    const f = await setup();
    try {
      const raw = f.vault.files.get(f.notePath)!;
      async function only(kind: "refreshed" | "missing") {
        await until(() => f.notifications.some((event) => event.payload.kind === kind));
        await settled(f);
        const kinds = f.notifications.map((event) => event.payload.kind);
        expect(kinds, JSON.stringify(kinds)).toEqual([kind]);
        f.notifications.length = 0;
      }
      value(await f.vault.write(f.notePath, raw, f.context));
      await only("refreshed");
      value(await f.vault.delete(f.notePath, f.context));
      await only("missing");
      value(await f.vault.create(f.notePath, raw, f.context));
      await only("refreshed");
    } finally { f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it.each([false, true])("distinguishes a failed source read from confirmed deletion during the read (removed=%s)", async removed => {
    const f = await setup();
    const sourcePath = `ob-ebook/${f.book.source.path}`;
    const original = f.vault.files.get(sourcePath)!.slice();
    const offset = f.vault.calls.length;
    let intercepted = false;
    f.vault.hook = (call, phase) => {
      if (intercepted || phase !== "before" || call.method !== "read" || call.path !== sourcePath) return;
      intercepted = true;
      if (removed) f.vault.files.delete(sourcePath);
      return createDomainError("failed", { message: "original source read was refused" });
    };
    try {
      f.vault.emit({ kind: "modify", path: sourcePath });
      await until(() => f.notifications.length > 0);
      await settled(f);
      expect(intercepted).toBe(true);
      expect(f.notifications.map(event => event.payload)).toEqual(removed ? [{ kind: "source-missing" }] : [{
        kind: "external-file-rejected", field: "source", code: "failed", message: "original source read was refused",
      }]);
      expect(f.vault.calls.slice(offset).filter(call => call.path === sourcePath).map(call => call.method)).toEqual(["exists", "read", "exists"]);
      expect(f.vault.files.get(sourcePath)).toEqual(removed ? undefined : original);
      expect(await documentOf(f)).toEqual(f.book);
      expect(writes(f, offset)).toEqual([]);
    } finally { f.vault.hook = undefined; f.stop(); f.unsubscribe(); f.service.dispose(); }
  });

  it("refreshes external Markdown edits and deletion without restoration or writes", async () => {
    const f = await setup();
    try {
      const raw = new TextDecoder().decode(f.vault.files.get(f.notePath));
      const changed = raw.replace("G4 用户原始笔记", "EXTERNAL 用户笔记");
      const offset = f.vault.calls.length;
      value(await f.vault.write(f.notePath, new TextEncoder().encode(changed), f.context));
      await until(() => f.notifications.length > 0);
      const projection = value(await f.service.queryBook!(f.bookId, f.context));
      expect(projection.entries[0].noteMarkdown).toContain("EXTERNAL 用户笔记");
      expect(new TextDecoder().decode(f.vault.files.get(f.notePath))).toBe(changed);
      value(await f.vault.delete(f.notePath, f.context));
      const missing = value(await f.service.queryBook!(f.bookId, f.context));
      expect(missing.markdownStatus).toBe("missing");
      expect(missing.entries[0].state).toBe("detached");
      expect(await documentOf(f)).toEqual(f.book);
      expect(writes(f, offset).map((call) => call.method)).toEqual(["write", "delete"]);
    } finally { f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it.each(["paired", "embedded"] as const)("rebinds note rename at application lifetime even without a reader subscription (%s)", async ownership => {
    const f = await setup("normal", ownership);
    try {
      f.unsubscribe();
      const raw = Uint8Array.from(f.vault.files.get(f.notePath)!);
      const sourcePath = `ob-ebook/${f.book.source.path}`;
      const sourceBytes = Uint8Array.from(f.vault.files.get(sourcePath)!);
      const statePath = `ob-ebook/workspace/states/${f.bookId}.json`;
      const stateBytes = Uint8Array.from(f.vault.files.get(statePath)!);
      const state = value(await f.service.loadReadingState(f.bookId, f.context));
      const otherBookPath = `ob-ebook/workspace/books/${f.otherBookId}.json`;
      const otherBookBytes = Uint8Array.from(f.vault.files.get(otherBookPath)!);
      const otherBook = value(await f.store.readBook(f.otherBookId, g4FixtureContext(f.otherBookId)));
      const nextPath = "ob-ebook/notes/renamed.md";
      const offset = f.vault.calls.length;
      value(await f.vault.rename(f.notePath, nextPath, f.context));
      await until(() => JSON.parse(new TextDecoder().decode(f.vault.files.get(`ob-ebook/workspace/books/${f.bookId}.json`))).note.path === "notes/renamed.md");
      const next = await documentOf(f);
      expect(next).toEqual({ ...f.book, revision: f.book.revision + 1, updatedAt: next.updatedAt, note: { ...f.book.note, path: "notes/renamed.md" } });
      expect(next.bookId).toBe(f.book.bookId);
      expect(next.source).toEqual(f.book.source);
      expect(next.annotations).toEqual(f.book.annotations);
      expect(f.vault.files.has(f.notePath)).toBe(false);
      expect(Array.from(f.vault.files.get(nextPath)!)).toEqual(Array.from(raw));
      expect(Array.from(f.vault.files.get(sourcePath)!)).toEqual(Array.from(sourceBytes));
      expect(Array.from(f.vault.files.get(statePath)!)).toEqual(Array.from(stateBytes));
      expect(value(await f.service.loadReadingState(f.bookId, f.context))).toEqual(state);
      expect(value(await f.store.readBook(f.otherBookId, g4FixtureContext(f.otherBookId)))).toEqual(otherBook);
      expect(Array.from(f.vault.files.get(otherBookPath)!)).toEqual(Array.from(otherBookBytes));
      const projection = value(await f.service.queryBook!(f.bookId, f.context));
      expect(projection.markdownStatus).toBe("available");
      expect(projection.entries).toContainEqual(expect.objectContaining({ annotationId: f.annotationId,
        state: "consistent", noteMarkdown: "G4 用户原始笔记 🚀\n\n```text\nKeep this code and EOL.\n```" }));
      expect(writes(f, offset).filter((call) => call.path === f.notePath || call.path === nextPath || call.next === nextPath)
        .map((call) => [call.method, call.path, call.next])).toEqual([["rename", f.notePath, nextPath]]);
    } finally { f.stop(); f.service.dispose(); }
  });

  it("embedded notes keep their identity through a free rename and rename back, without auxiliary files", async () => {
    const f = await setup("normal", "embedded");
    try {
      const raw = Uint8Array.from(f.vault.files.get(f.notePath)!);
      const renamed = "ob-ebook/notes/我的手写笔记.md";
      for (const [from, to] of [[f.notePath, renamed], [renamed, f.notePath]]) {
        f.notifications.length = 0;
        value(await f.vault.rename(from, to, f.context));
        await until(() => f.notifications.some(e => e.payload.kind === "external-note-renamed"));
        const doc = await documentOf(f);
        expect(`ob-ebook/${doc.note.path}`).toBe(to); expect(doc.bookId).toBe(f.bookId);
        expect(Array.from(f.vault.files.get(to)!)).toEqual(Array.from(raw));
      }
      expect([...f.vault.files.keys()].filter(p => /\.note-(book|owner)$/.test(p))).toEqual([]);
      expect(value(await f.store.readBookNoteBinding(f.bookId, f.context)).notePath).toBe(f.notePath);
    } finally { f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it.each(["missing", "foreign-file", "foreign-book"])("does not replace an imported note or follow a forged Book path (%s)", async mode => {
    const f = await setup("normal", "embedded");
    try {
      const other = value(await f.store.readBook(f.otherBookId, g4FixtureContext(f.otherBookId)));
      const otherPath = `ob-ebook/${(other.note as { path: string }).path}`;
      const foreign = Uint8Array.from(f.vault.files.get(otherPath)!);
      if (mode === "missing") f.vault.files.delete(f.notePath);
      if (mode === "foreign-file") f.vault.files.set(f.notePath, foreign);
      if (mode === "foreign-book") f.vault.files.set(`ob-ebook/workspace/books/${f.bookId}.json`, new TextEncoder().encode(JSON.stringify({ ...f.book, note: other.note })));
      const before = new Map([...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)]));
      const current = await f.store.readBookNoteBinding(f.bookId, f.context);
      expect(current.ok).toBe(false);
      const patched = await f.notes.patch({ bookId: f.bookId, annotationId: crypto.randomUUID(), precondition: { kind: "create" }, payload: { operation: "create-unit", annotationCreatedAt: "2026-11-19T00:00:00.000Z", excerpt: "must not write" } }, f.context);
      expect(patched.ok).toBe(false);
      expect(new Map([...f.vault.files].map(([path, bytes]) => [path, Array.from(bytes)]))).toEqual(before);
    } finally { f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it.each(["new-key", "same-key"])("publishes a closed paired ownership backup after G4 note rename (%s)", async mode => {
    const f = await setup();
    try {
      const binding = value(await f.store.readBookNoteBinding(f.bookId, f.context));
      const [oldPathClaim] = await bookNoteOwnershipFiles(binding.workspaceId, f.bookId, f.book.note.path);
      const next = mode === "same-key" ? f.book.note.path.slice(0, -3).toUpperCase().replace(/^NOTES\//, "notes/") + ".md" : "notes/backup-after-rename.md";
      const claimPair = await bookNoteOwnershipFiles(binding.workspaceId, f.bookId, next);
      value(await f.vault.rename(f.notePath, `ob-ebook/${next}`, f.context));
      await until(() => f.notifications.some(event => event.payload.kind === "external-note-renamed"));
      const reopened = new V3WorkspaceStore(f.vault);
      value(await reopened.validateExistingWorkspace(g4FixtureContext(), binding.workspaceId));
      expect(value(await reopened.readBookNoteBinding(f.bookId, f.context)).notePath).toBe(`ob-ebook/${next}`);
      expect(value(await reopened.readBookNoteRenameOwner(f.notePath, g4FixtureContext()))).toBeNull();
      expect(await inspectBootstrapResponsibilities(f.vault, g4FixtureContext())).toMatchObject({ ok: true });
      for (const claim of claimPair) expect(Array.from(f.vault.files.get(`ob-ebook/${claim.path}`)!)).toEqual(Array.from(claim.bytes));
      if (mode === "new-key") expect(f.vault.files.has(`ob-ebook/${oldPathClaim.path}`)).toBe(false);
      const backup = value(await f.service.createBackup!({ profile: "workspace", bookId: f.bookId }, g4FixtureContext()));
      expect(backup.manifest.files.filter(file => file.kind === "ownership").map(file => file.path).sort()).toEqual(claimPair.map(file => file.path).sort());
      for (const claim of claimPair) expect(Array.from(f.vault.files.get(`${backup.root}/${claim.path}`)!)).toEqual(Array.from(claim.bytes));
      if (mode === "new-key") {
        const retiredSlot = [...f.vault.files.keys()].find(path => isJsonStagePath(path) && path.endsWith(`/${oldPathClaim.path}`));
        expect(retiredSlot).toBeDefined();
        const activeSlot = `ob-ebook/${claimPair[0].path}`;
        const activeBytes = f.vault.files.get(activeSlot)!;
        f.vault.files.delete(activeSlot);
        expect(await inspectBootstrapResponsibilities(f.vault, g4FixtureContext())).toMatchObject({ ok: false, error: { code: "partial" } });
        f.vault.files.set(activeSlot, activeBytes);
        f.vault.files.set(retiredSlot!, claimPair[0].bytes);
        expect(await inspectBootstrapResponsibilities(f.vault, g4FixtureContext())).toMatchObject({ ok: false, error: { code: "partial" } });
      }
    } finally { f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it.each([0, 1] as const)("does not synthesize rename authority when durable slot %i is absent", async missing => {
    const f = await setup();
    try {
      const binding = value(await f.store.readBookNoteBinding(f.bookId, f.context));
      const claims = await bookNoteOwnershipFiles(binding.workspaceId, f.bookId, f.book.note.path);
      const removed = `ob-ebook/${claims[missing].path}`;
      f.vault.files.delete(removed);
      const destination = "ob-ebook/notes/unproven-owner.md";
      value(await f.vault.rename(f.notePath, destination, f.context));
      const offset = f.vault.calls.length;
      await settled(f);
      expect(await documentOf(f)).toEqual(f.book);
      expect(f.vault.files.has(removed)).toBe(false);
      expect(f.vault.files.has(destination)).toBe(true);
      expect(f.notifications.some(event => event.payload.kind === "external-note-renamed")).toBe(false);
      expect(writes(f, offset)).toEqual([]);
    } finally { f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it.each(["new-slot", "reverse-slot", "old-slot-race", "old-slot-dispatch-race"])("retains responsibility without overwriting ownership after %s failure", async mode => {
    const f = await setup();
    try {
      const binding = value(await f.store.readBookNoteBinding(f.bookId, f.context));
      const oldPair = await bookNoteOwnershipFiles(binding.workspaceId, f.bookId, f.book.note.path);
      const next = "notes/uncertain-after-rename.md";
      const newPair = await bookNoteOwnershipFiles(binding.workspaceId, f.bookId, next);
      const collision = new TextEncoder().encode("external ownership edit; must not disappear");
      const oldPathSlot = `ob-ebook/${oldPair[0].path}`;
      const reverseSlot = `ob-ebook/${oldPair[1].path}`;
      const nextPathSlot = `ob-ebook/${newPair[0].path}`;
      const originalNote = Uint8Array.from(f.vault.files.get(f.notePath)!);
      const canonicalBook = `ob-ebook/workspace/books/${f.bookId}.json`;
      const beforeBook = Uint8Array.from(f.vault.files.get(canonicalBook)!);
      f.vault.hook = (call, phase) => {
        if (mode === "new-slot" && phase === "before" && call.method === "create" && call.path === nextPathSlot) {
          return createDomainError("failed", { message: "cannot reserve new claim" });
        }
        if (call.method === "activate" && call.path === reverseSlot) {
          if (mode === "reverse-slot" && phase === "before") return createDomainError("conflict", { message: "reverse claim changed" });
          if (mode === "old-slot-race" && phase === "after") f.vault.files.set(oldPathSlot, collision);
        }
        if (mode === "old-slot-dispatch-race" && phase === "before" && call.method === "rename" && call.path === oldPathSlot) {
          f.vault.files.set(oldPathSlot, collision);
        }
      };
      value(await f.vault.rename(f.notePath, `ob-ebook/${next}`, f.context));
      await until(() => f.notifications.some(event => event.payload.kind === "external-file-rejected"));
      expect(f.notifications.find(event => event.payload.kind === "external-file-rejected")?.payload).toMatchObject({ code: "partial", field: "note" });
      expect(f.notifications.some(event => event.payload.kind === "external-note-renamed")).toBe(false);
      expect(f.service.hasUnsettledBookResponsibility?.(f.bookId)).toBe(true);
      expect(f.vault.files.get(`ob-ebook/${next}`)).toEqual(originalNote);
      expect(Array.from(f.vault.files.get(oldPathSlot)!)).toEqual(Array.from(mode.startsWith("old-slot") ? collision : oldPair[0].bytes));
      expect([...f.vault.files].some(([path, data]) => isJsonStagePath(path) && path.endsWith(`/${f.bookId}.json.old`)
        && data.every((byte, index) => beforeBook[index] === byte) && data.length === beforeBook.length)).toBe(true);
      const inventory = value(await f.store.inspectBackup({ profile: "workspace" }, g4FixtureContext()));
      expect(inventory.canPackage).toBe(false);
    } finally { f.vault.hook = undefined; f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it("rebinds only the uniquely matched source, preserving same-title book identities", async () => {
    const f = await setup();
    try {
      const other = value(await f.store.readBook(f.otherBookId, g4FixtureContext(f.otherBookId)));
      const source = `ob-ebook/${f.book.source.path}`;
      value(await f.vault.rename(source, "ob-ebook/library/renamed.epub", f.context));
      await until(() => f.notifications.some((event) => event.payload.kind === "external-source-renamed"));
      const next = await documentOf(f);
      expect(next.source).toEqual({ ...f.book.source, path: "library/renamed.epub" });
      expect(next.annotations).toEqual(f.book.annotations);
      expect(value(await f.store.readBook(f.otherBookId, g4FixtureContext(f.otherBookId)))).toEqual(other);
    } finally { f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it.each(["source", "note"] as const)("settles only its verified BookDocument copies after external %s rebinding", async field => {
    const f = await setup(), retire = vi.spyOn(f.store, "retireBookWorkingCopies");
    try {
      const previous = field === "source" ? `ob-ebook/${f.book.source.path}` : f.notePath;
      const nextPath = field === "source" ? "ob-ebook/library/settled.epub" : "ob-ebook/notes/settled.md";
      const bytes = Uint8Array.from(f.vault.files.get(previous)!);
      value(await f.vault.rename(previous, nextPath, f.context));
      await until(() => f.notifications.some(event => event.payload.kind === `external-${field}-renamed`));
      await settled(f);
      const committed = await documentOf(f);
      expect(retire).toHaveBeenCalled();
      expect(retire.mock.calls.at(-1)?.slice(0, 2)).toEqual([f.bookId, committed]);
      expect(f.vault.files.get(nextPath)).toEqual(bytes);
      expect(f.vault.files.has(previous)).toBe(false);
      expect(committed.revision).toBe(f.book.revision + 1);
    } finally { f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it.each(["source", "note"] as const)("follows an uninterrupted %s A→B→C burst without waiting for notifications", async (field) => {
    const f = await setup();
    const session = new V3ReaderSession({ readerDataService: f.service, publicationService: f.publication });
    try {
      value(await session.load(f.bookId, f.context));
      value(session.subscribeBook(() => {}, f.context));
      const oldPath = `ob-ebook/${f.book[field].path}`;
      const middle = field === "source" ? "ob-ebook/library/burst-b.epub" : "ob-ebook/notes/burst-b.md";
      const terminal = field === "source" ? "ob-ebook/library/burst-c.epub" : "ob-ebook/notes/burst-c.md";
      const bytes = Uint8Array.from(f.vault.files.get(oldPath)!);
      const statePath = `ob-ebook/workspace/states/${f.bookId}.json`;
      const state = Uint8Array.from(f.vault.files.get(statePath)!);
      const otherPath = `ob-ebook/workspace/books/${f.otherBookId}.json`;
      const other = Uint8Array.from(f.vault.files.get(otherPath)!);
      const offset = f.vault.calls.length;
      value(await f.vault.rename(oldPath, middle, f.context));
      value(await f.vault.rename(middle, terminal, f.context));
      await settled(f);
      const next = await documentOf(f);
      expect(next[field].path).toBe(terminal.slice("ob-ebook/".length));
      expect(next).toEqual({ ...f.book, revision: f.book.revision + 1, updatedAt: next.updatedAt,
        [field]: { ...f.book[field], path: terminal.slice("ob-ebook/".length) } });
      expect(f.vault.files.get(terminal)).toEqual(bytes);
      expect(f.vault.files.get(statePath)).toEqual(state);
      expect(f.vault.files.get(otherPath)).toEqual(other);
      expect(f.vault.files.has(oldPath)).toBe(false);
      expect(f.vault.files.has(middle)).toBe(false);
      expect((await session.queryBook(f.context)).ok).toBe(true);
      const renamed = f.notifications.filter((event) => event.payload.kind === `external-${field}-renamed`);
      expect(renamed.map((event) => [event.payload.previousPath, event.payload.path])).toEqual([[oldPath, terminal]]);
      expect(writes(f, offset).filter((call) => [oldPath, middle, terminal].includes(call.path)))
        .toEqual(expect.arrayContaining([expect.objectContaining({ method: "rename", path: oldPath, next: middle }),
          expect.objectContaining({ method: "rename", path: middle, next: terminal })]));
      expect(writes(f, offset).filter((call) => [oldPath, middle, terminal].includes(call.path))).toHaveLength(2);
    } finally { await session.dispose(f.context); f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it.each(["source", "note"] as const)("rejects ambiguous or interrupted %s bursts without coordinator asset writes", async (field) => {
    for (const mode of ["branch", "recreate-root", "recreate-middle", "intermediate-owner", "reused-middle", "terminal-edit", "silent-terminal-edit", "marker", "schema", "unsupported", "cycle", "overflow"]) {
      const f = await setup();
      try {
        const oldPath = `ob-ebook/${f.book[field].path}`;
        const extension = field === "source" ? "epub" : "md";
        const directory = field === "source" ? "library" : "notes";
        const middle = `ob-ebook/${directory}/ambiguous-b.${extension}`;
        const terminal = mode === "unsupported" ? `outside/ambiguous-c.${extension}` : `ob-ebook/${directory}/ambiguous-c.${extension}`;
        const bytes = Uint8Array.from(f.vault.files.get(oldPath)!);
        const otherPath = `ob-ebook/workspace/books/${f.otherBookId}.json`;
        const other = validateBookDocumentV3(value(await f.store.readBook(f.otherBookId, g4FixtureContext(f.otherBookId))));
        if (!other.ok) throw new Error("fixture schema");
        if (field === "note" && mode === "reused-middle") {
          value(await f.notes.patch({ bookId: f.otherBookId, annotationId: crypto.randomUUID(), precondition: { kind: "create" },
            payload: { operation: "create-unit", annotationCreatedAt: other.value.createdAt, excerpt: "Foreign note identity" } }, g4FixtureContext(f.otherBookId)));
        }
        const originalBookBytes = Uint8Array.from(f.vault.files.get(`ob-ebook/workspace/books/${f.bookId}.json`)!);
        const offset = f.vault.calls.length;
        // Synchronous host events intentionally outrun the coordinator's first ownership scan.
        const move = (from: string, to: string) => {
          const raw = f.vault.files.get(from)!;
          f.vault.files.delete(from); f.vault.files.set(to, raw);
          f.vault.emit({ kind: "rename", previousPath: from, path: to });
        };
        move(oldPath, middle); move(middle, terminal);
        if (mode === "branch") f.vault.emit({ kind: "rename", previousPath: oldPath, path: `ob-ebook/${directory}/branch.${extension}` });
        else if (mode === "recreate-root" || mode === "recreate-middle") {
          const path = mode === "recreate-root" ? oldPath : middle;
          f.vault.files.set(path, bytes); f.vault.emit({ kind: "create", path });
        } else if (mode === "intermediate-owner") {
          // No event crutch: the fresh full ownership proof must reject even a now-absent intermediate owner.
          f.vault.files.set(otherPath, new TextEncoder().encode(JSON.stringify({ ...other.value,
            [field]: { ...other.value[field], path: middle.slice("ob-ebook/".length) } })));
        } else if (mode === "reused-middle") {
          move(`ob-ebook/${other.value[field].path}`, middle);
          move(middle, `ob-ebook/${directory}/foreign-d.${extension}`);
        } else if (mode === "terminal-edit" || mode === "silent-terminal-edit") {
          const changed = field === "note" ? new TextEncoder().encode("not a valid BookNote identity") : Uint8Array.from(bytes);
          changed[changed.length - 1] ^= 1;
          f.vault.files.set(terminal, changed);
          if (mode === "terminal-edit") f.vault.emit({ kind: "modify", path: terminal });
        } else if (mode === "marker") {
          const path = "ob-ebook/workspace/workspace.json";
          const marker = JSON.parse(new TextDecoder().decode(f.vault.files.get(path)!));
          f.vault.files.set(path, new TextEncoder().encode(JSON.stringify({ ...marker, workspaceId: crypto.randomUUID() })));
          f.vault.emit({ kind: "modify", path });
        } else if (mode === "schema") {
          f.vault.files.set(otherPath, new TextEncoder().encode(JSON.stringify({ ...other.value, schemaVersion: 99 })));
        } else if (mode === "cycle") move(terminal, oldPath);
        else if (mode === "overflow") {
          let previous = terminal;
          for (let index = 0; index < 40; index++) {
            const next = `ob-ebook/${directory}/overflow-${index}.${extension}`;
            move(previous, next); previous = next;
          }
        }
        const assets = new Map([...f.vault.files].filter(([path]) => !path.includes("/workspace/"))
          .map(([path, raw]) => [path, Uint8Array.from(raw)]));
        await settled(f);
        expect(f.vault.files.get(`ob-ebook/workspace/books/${f.bookId}.json`), mode)
          .toEqual(originalBookBytes);
        expect(f.notifications.some((event) => event.payload.kind === `external-${field}-renamed`), mode).toBe(false);
        expect(writes(f, offset), mode).toEqual([]);
        for (const [path, raw] of assets) expect(Array.from(f.vault.files.get(path) ?? []), `${mode}: ${path}`).toEqual(Array.from(raw));
      } finally { f.unsubscribe(); f.stop(); f.service.dispose(); }
    }
  });

  it.each(["source", "note"] as const)("follows %s continuation during read, staging, and committed readback", async (field) => {
    for (const boundary of ["read", "staging", "committed"]) {
      const f = await setup();
      const session = new V3ReaderSession({ readerDataService: f.service, publicationService: f.publication });
      let injected = false;
      try {
        value(await session.load(f.bookId, f.context));
        value(session.subscribeBook(() => {}, f.context));
        const oldPath = `ob-ebook/${f.book[field].path}`;
        const directory = field === "source" ? "library" : "notes";
        const extension = field === "source" ? "epub" : "md";
        const middle = `ob-ebook/${directory}/inflight-b.${extension}`;
        const terminal = `ob-ebook/${directory}/inflight-c.${extension}`;
        f.vault.hook = async (call, phase) => {
          if (injected) return;
          const reached = boundary === "read" ? phase === "before" && call.method === "read" && call.path === middle
            : boundary === "staging" ? phase === "after" && call.method === "create" && call.path.includes("/workspace/books/")
            : phase === "after" && call.method === "rename" && isJsonStagePath(call.path)
              && call.next === `ob-ebook/workspace/books/${f.bookId}.json`;
          if (!reached) return;
          injected = true;
          value(await f.vault.rename(middle, terminal, f.context));
        };
        value(await f.vault.rename(oldPath, middle, f.context));
        await until(() => injected);
        await settled(f);
        const next = await documentOf(f);
        expect(next[field].path, boundary).toBe(terminal.slice("ob-ebook/".length));
        expect(next.revision, boundary).toBe(f.book.revision + (boundary === "committed" ? 2 : 1));
        expect(next.annotations, boundary).toEqual(f.book.annotations);
        expect((await session.queryBook(f.context)).ok, boundary).toBe(true);
        expect(f.notifications.filter((event) => event.payload.kind === `external-${field}-renamed`)
          .map((event) => [event.payload.previousPath, event.payload.path]), boundary).toEqual([[oldPath, terminal]]);
      } finally { f.vault.hook = undefined; await session.dispose(f.context); f.unsubscribe(); f.stop(); f.service.dispose(); }
    }
  });

  it.each(["source", "note"] as const)("revokes accepted %s burst observations on stop, abort, or dispose", async (field) => {
    for (const mode of ["stop", "abort", "dispose"]) {
      const f = await setup();
      const controller = new AbortController();
      try {
        if (mode === "abort") { f.stop(); value(f.service.startExternalFileEvents({ ...g4FixtureContext(), signal: controller.signal })); }
        const oldPath = `ob-ebook/${f.book[field].path}`;
        const directory = field === "source" ? "library" : "notes";
        const extension = field === "source" ? "epub" : "md";
        const middle = `ob-ebook/${directory}/cancel-b.${extension}`;
        const terminal = `ob-ebook/${directory}/cancel-c.${extension}`;
        const bytes = Uint8Array.from(f.vault.files.get(oldPath)!);
        const offset = f.vault.calls.length;
        f.vault.files.delete(oldPath); f.vault.files.set(middle, bytes);
        f.vault.emit({ kind: "rename", previousPath: oldPath, path: middle });
        f.vault.files.delete(middle); f.vault.files.set(terminal, bytes);
        f.vault.emit({ kind: "rename", previousPath: middle, path: terminal });
        if (mode === "stop") f.stop(); else if (mode === "abort") controller.abort(); else f.service.dispose();
        await settled(f);
        expect(await documentOf(f), mode).toEqual(f.book);
        expect(writes(f, offset), mode).toEqual([]);
        expect(f.notifications.some((event) => event.payload.kind === `external-${field}-renamed`), mode).toBe(false);
      } finally { f.unsubscribe(); f.stop(); f.service.dispose(); }
    }
  });

  it.each(["source", "note"] as const)("keeps independent %s bursts for two books ordered without revoking its own writes", async (field) => {
    const f = await setup();
    try {
      const other = validateBookDocumentV3(value(await f.store.readBook(f.otherBookId, g4FixtureContext(f.otherBookId))));
      if (!other.ok) throw new Error("fixture schema");
      if (field === "note") {
        value(await f.notes.patch({ bookId: f.otherBookId, annotationId: crypto.randomUUID(), precondition: { kind: "create" },
          payload: { operation: "create-unit", annotationCreatedAt: other.value.createdAt, excerpt: "Other book note" } }, g4FixtureContext(f.otherBookId)));
      }
      const directory = field === "source" ? "library" : "notes";
      const extension = field === "source" ? "epub" : "md";
      for (const [index, book] of [f.book, other.value].entries()) {
        let previous = `ob-ebook/${book[field].path}`;
        for (const suffix of ["b", "c"]) {
          const next = `ob-ebook/${directory}/parallel-${index}-${suffix}.${extension}`;
          const bytes = f.vault.files.get(previous)!;
          f.vault.files.delete(previous); f.vault.files.set(next, bytes);
          f.vault.emit({ kind: "rename", previousPath: previous, path: next });
          previous = next;
        }
      }
      await settled(f);
      expect((await documentOf(f))[field].path).toBe(`${directory}/parallel-0-c.${extension}`);
      const nextOther = validateBookDocumentV3(value(await f.store.readBook(f.otherBookId, g4FixtureContext(f.otherBookId))));
      if (!nextOther.ok) throw new Error("fixture schema");
      expect(nextOther.value[field].path).toBe(`${directory}/parallel-1-c.${extension}`);
      expect(nextOther.value.annotations).toEqual(other.value.annotations);
    } finally { f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it("preserves source notification identity when a subscriber synchronously starts the next rename", async () => {
    const f = await setup();
    const session = new V3ReaderSession({ readerDataService: f.service, publicationService: f.publication });
    let unsubscribe = () => {};
    try {
      value(await session.load(f.bookId, f.context));
      value(session.subscribeBook(() => {}, f.context));
      const oldPath = `ob-ebook/${f.book.source.path}`;
      const middle = "ob-ebook/library/notified-b.epub";
      const terminal = "ob-ebook/library/notified-c.epub";
      unsubscribe = value(f.service.subscribeBook!(f.bookId, (event) => {
        if (event.payload.kind !== "external-source-renamed" || event.payload.path !== middle) return;
        const bytes = f.vault.files.get(middle)!;
        f.vault.files.delete(middle); f.vault.files.set(terminal, bytes);
        f.vault.emit({ kind: "rename", previousPath: middle, path: terminal });
      }, f.context));
      value(await f.vault.rename(oldPath, middle, f.context));
      await until(() => f.notifications.filter((event) => event.payload.kind === "external-source-renamed").length === 2);
      expect(f.notifications.filter((event) => event.payload.kind === "external-source-renamed")
        .map((event) => [event.payload.previousPath, event.payload.path])).toEqual([[oldPath, middle], [middle, terminal]]);
      expect((await session.queryBook(f.context)).ok).toBe(true);
    } finally { unsubscribe(); await session.dispose(f.context); f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it("keeps the open session source pin after a proved rename, not an arbitrary path edit", async () => {
    const f = await setup();
    const session = new V3ReaderSession({ readerDataService: f.service, publicationService: f.publication });
    try {
      value(await session.load(f.bookId, f.context));
      value(session.subscribeBook(() => {}, f.context));
      const locator = decodeEpubLocatorV3(f.book.annotations[0].locator);
      if (!locator.ok) throw new Error("fixture locator");
      const state = value(await f.service.loadReadingState(f.bookId, f.context));
      value(session.markReadingStateDirty({ payload: { reason: "toc", expectedRevision: state.revision,
        expectedSource: { path: f.book.source.path, sha256: f.book.source.sha256, byteSize: f.book.source.byteSize },
        resume: { locator: locator.value, progress: 0.23 } } }, f.context));
      value(await f.vault.rename(`ob-ebook/${f.book.source.path}`, "ob-ebook/library/session-renamed.epub", f.context));
      await until(() => f.notifications.some((event) => event.payload.kind === "external-source-renamed"));
      expect((await session.queryBook(f.context)).ok).toBe(true);
      value(await session.flushReadingState(f.context));
      expect(value(await f.service.loadReadingState(f.bookId, f.context)).resume?.progress).toBe(0.23);
      const next = await documentOf(f);
      f.vault.files.set(`ob-ebook/workspace/books/${f.bookId}.json`, new TextEncoder().encode(JSON.stringify({ ...next,
        source: { ...next.source, path: "library/unproved.epub" } })));
      const rejected = await session.queryBook(f.context);
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) expect(rejected.error.code).toBe("conflict");
    } finally { await session.dispose(f.context); f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it("serializes legal rename after an in-flight color update using the latest revision", async () => {
    const f = await setup();
    let release!: () => void; let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    let paused = false;
    f.vault.hook = async (call, phase) => {
      if (!paused && phase === "after" && call.method === "rename" && call.path === `ob-ebook/workspace/books/${f.bookId}.json`) {
        paused = true; entered(); await gate;
      }
    };
    try {
      const update = f.service.apply(readerDataCommandForIntent({ kind: "set-color", bookId: f.bookId,
        annotationId: f.annotationId, expectedRevision: f.book.revision, color: "green" }), f.context);
      await reached;
      value(await f.vault.rename(f.notePath, "ob-ebook/notes/ordered.md", f.context));
      release(); value(await update);
      await until(() => f.notifications.some((event) => event.payload.kind === "external-note-renamed"));
      const next = await documentOf(f);
      expect(next.revision).toBe(f.book.revision + 2);
      expect(next.annotations[0].color).toBe("green");
      expect(next.note.path).toBe("notes/ordered.md");
    } finally { release(); f.vault.hook = undefined; f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it.each(["ob-ebook/notes/../escape.md", "outside/renamed.md", "ob-ebook/notes/nested/renamed.md"])("rejects unvalidated destination %s", async (path) => {
    const f = await setup();
    try {
      const offset = f.vault.calls.length;
      const raw = Uint8Array.from(f.vault.files.get(f.notePath)!);
      const protectedBytes = new Map<string, Uint8Array>([...f.vault.files].filter(([candidate]) => candidate !== f.notePath)
        .map(([candidate, bytes]) => [candidate, Uint8Array.from(bytes)] as const));
      // Model the host reporting an external move; the V3 content-path adapter itself rejects illegal destinations.
      f.vault.files.delete(f.notePath); f.vault.files.set(path, raw);
      f.vault.emit({ kind: "rename", previousPath: f.notePath, path });
      await until(() => f.notifications.some((event) => event.payload.kind === "external-file-rejected"));
      await settled(f);
      const rejected = f.notifications.filter((event) => event.payload.kind === "external-file-rejected");
      expect(rejected).toHaveLength(1);
      expect(rejected[0].payload).toMatchObject({ field: "note", code: "security-rejected", reason: "unsupported-path" });
      expect(f.notifications.filter((event) => event.payload.kind === "missing")).toHaveLength(1);
      const projection = value(await f.service.queryBook!(f.bookId, f.context));
      expect(projection.markdownStatus).toBe("missing");
      expect(projection.diagnostics).toContainEqual({ kind: "note-missing" });
      expect(projection.entries).toContainEqual(expect.objectContaining({ annotationId: f.annotationId, state: "detached" }));
      expect(await documentOf(f)).toEqual(f.book);
      expect(f.vault.files.has(f.notePath)).toBe(false);
      expect(Array.from(f.vault.files.get(path)!)).toEqual(Array.from(raw));
      for (const [candidate, bytes] of protectedBytes) {
        expect(Array.from(f.vault.files.get(candidate) ?? [])).toEqual(Array.from(bytes));
      }
      expect(writes(f, offset)).toEqual([]);
    } finally { f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it("does not emit a new application rejection when an unsupported moved note is deleted", async () => {
    const f = await setup();
    try {
      const movedPath = "ob-ebook/notes/nested/rejected.md";
      const original = Uint8Array.from(f.vault.files.get(f.notePath)!);
      const book = await documentOf(f);
      const sourcePath = `ob-ebook/${f.book.source.path}`;
      const sourceBytes = Uint8Array.from(f.vault.files.get(sourcePath)!);
      const statePath = `ob-ebook/workspace/states/${f.bookId}.json`;
      const stateBytes = Uint8Array.from(f.vault.files.get(statePath)!);
      const state = value(await f.service.loadReadingState(f.bookId, f.context));
      const protectedBytes = new Map<string, Uint8Array>([...f.vault.files].filter(([candidate]) => candidate !== f.notePath)
        .map(([candidate, bytes]) => [candidate, Uint8Array.from(bytes)] as const));
      const offset = f.vault.calls.length;
      // The fixture adapter rejects this physical path; model an external host move and its later delete event only.
      f.vault.files.delete(f.notePath); f.vault.files.set(movedPath, original);
      f.vault.emit({ kind: "rename", previousPath: f.notePath, path: movedPath });
      await until(() => f.notifications.some((event) => event.payload.kind === "external-file-rejected"));
      await settled(f);
      const moveNotifications = [...f.notifications];
      const rejections = moveNotifications.filter((event) => event.payload.kind === "external-file-rejected");
      expect(rejections).toHaveLength(1);
      expect(rejections[0].payload).toMatchObject({ field: "note", code: "security-rejected", reason: "unsupported-path" });
      expect(moveNotifications.filter((event) => event.payload.kind === "missing")).toHaveLength(1);
      expect(f.vault.files.has(movedPath)).toBe(true);
      const missingBeforeDelete = value(await f.service.queryBook!(f.bookId, f.context));
      expect(missingBeforeDelete.markdownStatus).toBe("missing");
      expect(missingBeforeDelete.diagnostics).toContainEqual({ kind: "note-missing" });

      // External deletion is emitted directly because the product adapter correctly refuses the illegal path.
      f.vault.files.delete(movedPath);
      f.vault.emit({ kind: "delete", path: movedPath });
      await settled(f);
      expect(f.notifications).toEqual(moveNotifications);
      expect(f.notifications.filter((event) => event.payload.kind === "external-file-rejected")).toHaveLength(1);
      expect(f.vault.files.has(movedPath)).toBe(false);
      const missingAfterDelete = value(await f.service.queryBook!(f.bookId, f.context));
      expect(missingAfterDelete.markdownStatus).toBe("missing");
      expect(missingAfterDelete.diagnostics).toContainEqual({ kind: "note-missing" });
      expect(await documentOf(f)).toEqual(book);
      expect(value(await f.service.loadReadingState(f.bookId, f.context))).toEqual(state);
      expect(Array.from(f.vault.files.get(sourcePath)!)).toEqual(Array.from(sourceBytes));
      expect(Array.from(f.vault.files.get(statePath)!)).toEqual(Array.from(stateBytes));
      for (const [candidate, bytes] of protectedBytes) {
        expect(Array.from(f.vault.files.get(candidate) ?? [])).toEqual(Array.from(bytes));
      }
      expect(writes(f, offset)).toEqual([]);
    } finally { f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it.each(["normal", "pending-create-present", "pending-delete-absent"] as const)(
    "restores the canonical note projection without rewriting %s technical state", async (variant) => {
      const f = await setup(variant);
      try {
        const original = Uint8Array.from(f.vault.files.get(f.notePath)!);
        const initialBook = await documentOf(f);
        const initialProjection = value(await f.service.queryBook!(f.bookId, f.context));
        const state = value(await f.service.loadReadingState(f.bookId, f.context));
        const statePath = `ob-ebook/workspace/states/${f.bookId}.json`;
        const stateBytes = Uint8Array.from(f.vault.files.get(statePath)!);
        const sourcePath = `ob-ebook/${f.book.source.path}`;
        const sourceBytes = Uint8Array.from(f.vault.files.get(sourcePath)!);
        const protectedBytes = new Map<string, Uint8Array>([...f.vault.files].filter(([candidate]) => candidate !== f.notePath)
          .map(([candidate, bytes]) => [candidate, Uint8Array.from(bytes)] as const));
        const offset = f.vault.calls.length;
        value(await f.vault.delete(f.notePath, f.context));
        await until(() => f.notifications.some((event) => event.payload.kind === "missing"));
        await settled(f);
        const missing = value(await f.service.queryBook!(f.bookId, f.context));
        expect(missing.markdownStatus).toBe("missing");
        expect(missing.diagnostics).toContainEqual({ kind: "note-missing" });
        expect(await documentOf(f)).toEqual(initialBook);
        expect(f.vault.files.has(f.notePath)).toBe(false);
        expect(value(await f.service.loadReadingState(f.bookId, f.context))).toEqual(state);
        expect(Array.from(f.vault.files.get(sourcePath)!)).toEqual(Array.from(sourceBytes));
        expect(Array.from(f.vault.files.get(statePath)!)).toEqual(Array.from(stateBytes));
        for (const [candidate, bytes] of protectedBytes) {
          expect(Array.from(f.vault.files.get(candidate) ?? [])).toEqual(Array.from(bytes));
        }
        expect(writes(f, offset).map((call) => call.method)).toEqual(["delete"]);

        value(await f.vault.create(f.notePath, original, f.context));
        await until(() => f.notifications.some((event) => event.payload.kind === "refreshed"));
        await settled(f);
        const restored = value(await f.service.queryBook!(f.bookId, f.context));
        expect(restored.markdownStatus).toBe("available");
        expect(restored.book).toEqual(initialBook);
        expect(restored.entries).toEqual(initialProjection.entries);
        expect(restored.diagnostics).toEqual(initialProjection.diagnostics);
        expect(await documentOf(f)).toEqual(initialBook);
        expect(value(await f.service.loadReadingState(f.bookId, f.context))).toEqual(state);
        expect(Array.from(f.vault.files.get(f.notePath)!)).toEqual(Array.from(original));
        expect(Array.from(f.vault.files.get(sourcePath)!)).toEqual(Array.from(sourceBytes));
        expect(Array.from(f.vault.files.get(statePath)!)).toEqual(Array.from(stateBytes));
        for (const [candidate, bytes] of protectedBytes) {
          expect(Array.from(f.vault.files.get(candidate) ?? [])).toEqual(Array.from(bytes));
        }
        expect(f.notifications.map((event) => event.payload.kind)).toEqual(["missing", "refreshed"]);
        expect(writes(f, offset).map((call) => call.method)).toEqual(["delete", "create"]);
      } finally { f.unsubscribe(); f.stop(); f.service.dispose(); }
    },
  );

  it.each(["other-note", "duplicate-unit", "incompatible-schema", "ambiguous-source"])("refuses %s ownership without non-target writes", async (mode) => {
    const f = await setup();
    try {
      const otherPath = `ob-ebook/workspace/books/${f.otherBookId}.json`;
      const other = value(await f.store.readBook(f.otherBookId, g4FixtureContext(f.otherBookId)));
      let oldPath = f.notePath; let nextPath = "ob-ebook/notes/rejected.md";
      if (mode === "other-note") {
        const otherBook = validateBookDocumentV3(other);
        if (!otherBook.ok) throw new Error("fixture schema");
        // Generate a fully valid foreign-owned note through the real adapter, not a malformed substitute.
        value(await f.notes.patch({ bookId: f.otherBookId, annotationId: crypto.randomUUID(), precondition: { kind: "create" },
          payload: { operation: "create-unit", annotationCreatedAt: otherBook.value.createdAt, excerpt: "Other stable book identity" } }, g4FixtureContext(f.otherBookId)));
        const foreign = f.vault.files.get(`ob-ebook/${otherBook.value.note.path}`)!;
        f.vault.files.set(f.notePath, Uint8Array.from(foreign));
      } else if (mode === "duplicate-unit") {
        const raw = new TextDecoder().decode(f.vault.files.get(f.notePath));
        const start = raw.indexOf("<!-- ob-ebook:annotation:start");
        const end = raw.indexOf("<!-- ob-ebook:annotation:end");
        const lineEnd = raw.indexOf("\n", end);
        f.vault.files.set(f.notePath, new TextEncoder().encode(raw + raw.slice(start, lineEnd + 1)));
      } else if (mode === "incompatible-schema") {
        f.vault.files.set(otherPath, new TextEncoder().encode(JSON.stringify({ ...other, schemaVersion: 99 })));
      } else {
        f.vault.files.set(otherPath, new TextEncoder().encode(JSON.stringify({ ...other, source: f.book.source })));
        oldPath = `ob-ebook/${f.book.source.path}`; nextPath = "ob-ebook/library/ambiguous.epub";
      }
      value(await f.vault.rename(oldPath, nextPath, f.context));
      const offset = f.vault.calls.length;
      await settled(f);
      expect(await documentOf(f)).toEqual(f.book);
      expect(writes(f, offset)).toEqual([]);
    } finally { f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it.each(["destination-edit", "other-owner", "marker", "unsubscribe", "abort", "dispose"])("revokes a staged rename on %s", async (mode) => {
    const f = await setup();
    const controller = new AbortController();
    if (mode === "abort") { f.stop(); value(f.service.startExternalFileEvents({ ...g4FixtureContext(), signal: controller.signal })); }
    const destination = "ob-ebook/notes/revoked.md";
    let injected = false;
    f.vault.hook = async (call, phase) => {
      if (injected || phase !== "after" || call.method !== "create" || !call.path.includes("/workspace/books/")) return;
      injected = true;
      if (mode === "destination-edit") value(await f.vault.write(destination, new TextEncoder().encode("external replacement"), f.context));
      else if (mode === "other-owner") {
        const path = `ob-ebook/workspace/books/${f.otherBookId}.json`;
        const other = JSON.parse(new TextDecoder().decode(f.vault.files.get(path)!));
        value(await f.vault.write(path, new TextEncoder().encode(JSON.stringify({ ...other, note: { ...other.note, path: "notes/revoked.md" } })), g4FixtureContext(f.otherBookId)));
      } else if (mode === "marker") {
        const path = "ob-ebook/workspace/workspace.json";
        const marker = JSON.parse(new TextDecoder().decode(f.vault.files.get(path)!));
        value(await f.vault.write(path, new TextEncoder().encode(JSON.stringify({ ...marker, workspaceId: crypto.randomUUID() })), g4FixtureContext()));
      } else if (mode === "unsubscribe") f.stop();
      else if (mode === "abort") controller.abort();
      else f.service.dispose();
    };
    try {
      const offset = f.vault.calls.length;
      value(await f.vault.rename(f.notePath, destination, f.context));
      await until(() => injected);
      await settled(f);
      const active = JSON.parse(new TextDecoder().decode(f.vault.files.get(`ob-ebook/workspace/books/${f.bookId}.json`)!));
      expect(active).toEqual(f.book);
      expect(f.notifications.some((event) => event.payload.kind === "external-note-renamed")).toBe(false);
      expect(f.vault.calls.slice(offset).some((call) => call.method === "rename" && call.next === `ob-ebook/workspace/books/${f.bookId}.json` && isJsonStagePath(call.path))).toBe(false);
    } finally { f.vault.hook = undefined; f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it("does not trust BookNotes to publish application source identity notifications", async () => {
    const f = await setup();
    let emit!: (notification: DirectNotification) => void;
    const untrustedNotes = { load: f.notes.load, patch: f.notes.patch,
      subscribe(_bookId: string, listener: (notification: DirectNotification) => void) { emit = listener; return () => undefined; } };
    const service = createV3ReaderDataService({ workspaceStore: f.store, bookNotes: untrustedNotes,
      publicationService: f.publication, vaultAdapter: f.vault });
    const session = new V3ReaderSession({ readerDataService: service, publicationService: f.publication });
    const received: DirectNotification[] = [];
    try {
      value(await session.load(f.bookId, f.context));
      value(session.subscribeBook((event) => received.push(event), f.context));
      const locator = decodeEpubLocatorV3(f.book.annotations[0].locator);
      if (!locator.ok) throw new Error("fixture locator");
      const state = value(await service.loadReadingState(f.bookId, f.context));
      value(session.markReadingStateDirty({ payload: { reason: "toc", expectedRevision: state.revision,
        expectedSource: { path: f.book.source.path, sha256: f.book.source.sha256, byteSize: f.book.source.byteSize },
        resume: { locator: locator.value, progress: 0.41 } } }, f.context));
      const draft = session.readingStateDraft;
      for (const kind of ["external-source-renamed", "external-note-renamed", "external-note-changed", "external-file-rejected", "source-changed", "source-missing", "source-verified"]) {
        emit({ bookId: f.bookId, payload: { kind,
          previousSource: { path: f.book.source.path, sha256: f.book.source.sha256, byteSize: f.book.source.byteSize },
          source: { path: "library/forged.epub", sha256: f.book.source.sha256, byteSize: f.book.source.byteSize },
          previousPath: `ob-ebook/${f.book.source.path}`, path: "ob-ebook/library/forged.epub" } });
      }
      expect(received).toEqual([]);
      expect(session.readingStateDraft).toEqual(draft);
      expect((await session.queryBook(f.context)).ok).toBe(true);
      emit({ bookId: f.bookId, payload: { kind: "refreshed" } });
      expect(received).toEqual([{ bookId: f.bookId, payload: { kind: "refreshed" } }]);
    } finally { await session.dispose(f.context); service.dispose?.(); f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it.each([false, true])("drains only proved source rename chains without weakening the session query pin (burst=%s)", async (burst) => {
    const f = await setup();
    const session = new V3ReaderSession({ readerDataService: f.service, publicationService: f.publication });
    try {
      // No session subscription: only private application commit evidence can bridge this accepted draft.
      value(await session.load(f.bookId, f.context));
      const locator = decodeEpubLocatorV3(f.book.annotations[0].locator);
      if (!locator.ok) throw new Error("fixture locator");
      const state = value(await f.service.loadReadingState(f.bookId, f.context));
      value(session.markReadingStateDirty({ payload: { reason: "toc", expectedRevision: state.revision,
        expectedSource: { path: f.book.source.path, sha256: f.book.source.sha256, byteSize: f.book.source.byteSize },
        resume: { locator: locator.value, progress: 0.43 } } }, f.context));
      value(await f.vault.rename(`ob-ebook/${f.book.source.path}`, "ob-ebook/library/chain-first.epub", f.context));
      if (!burst) await until(() => f.notifications.filter((event) => event.payload.kind === "external-source-renamed").length === 1);
      value(await f.vault.rename("ob-ebook/library/chain-first.epub", "ob-ebook/library/chain-second.epub", f.context));
      await until(() => f.notifications.filter((event) => event.payload.kind === "external-source-renamed").length === (burst ? 1 : 2));
      const query = await session.queryBook(f.context);
      expect(query.ok).toBe(false);
      if (!query.ok) expect(query.error.code).toBe("conflict");
      f.service.dispose();
      value(await session.dispose(f.context));
      expect(value(await f.service.loadReadingState(f.bookId, f.context)).resume?.progress).toBe(0.43);
    } finally { await session.dispose(f.context); f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it.each(["unproved-path", "changed-sha"])("does not accept an old-path position for %s even after a proved rename", async (mode) => {
    const f = await setup();
    try {
      const locator = decodeEpubLocatorV3(f.book.annotations[0].locator);
      if (!locator.ok) throw new Error("fixture locator");
      const state = value(await f.service.loadReadingState(f.bookId, f.context));
      value(await f.vault.rename(`ob-ebook/${f.book.source.path}`, "ob-ebook/library/proved.epub", f.context));
      await until(() => f.notifications.some((event) => event.payload.kind === "external-source-renamed"));
      const next = await documentOf(f);
      const source = mode === "unproved-path" ? { ...next.source, path: "library/not-committed.epub" }
        : { ...next.source, sha256: "0".repeat(64) };
      f.vault.files.set(`ob-ebook/workspace/books/${f.bookId}.json`, new TextEncoder().encode(JSON.stringify({ ...next, source })));
      f.service.dispose();
      const offset = f.vault.calls.length;
      const saved = await f.service.saveReadingState(f.bookId, { payload: { reason: "toc", expectedRevision: state.revision,
        expectedSource: { path: f.book.source.path, sha256: f.book.source.sha256, byteSize: f.book.source.byteSize },
        resume: { locator: locator.value, progress: 0.49 } } }, f.context);
      expect(saved.ok).toBe(false);
      if (!saved.ok) expect(saved.error.code).toBe("conflict");
      expect(writes(f, offset)).toEqual([]);
      expect(value(await f.service.loadReadingState(f.bookId, f.context))).toEqual(state);
    } finally { f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it("drains an accepted position after source rename activated before dispose and before readback", async () => {
    const f = await setup();
    const session = new V3ReaderSession({ readerDataService: f.service, publicationService: f.publication });
    let drain: ReturnType<V3ReaderSession["dispose"]> | undefined;
    let disposedAt = -1;
    let injected = false;
    try {
      value(await session.load(f.bookId, f.context));
      value(session.subscribeBook(() => {}, f.context));
      const locator = decodeEpubLocatorV3(f.book.annotations[0].locator);
      if (!locator.ok) throw new Error("fixture locator");
      const state = value(await f.service.loadReadingState(f.bookId, f.context));
      value(session.markReadingStateDirty({ payload: { reason: "toc", expectedRevision: state.revision,
        expectedSource: { path: f.book.source.path, sha256: f.book.source.sha256, byteSize: f.book.source.byteSize },
        resume: { locator: locator.value, progress: 0.52 } } }, f.context));
      const runtimeListeners = [...f.vault.listeners];
      expect(runtimeListeners.length).toBeGreaterThan(0);
      f.vault.hook = (call, phase) => {
        if (!injected && phase === "after" && call.method === "rename" && isJsonStagePath(call.path)
          && call.next === `ob-ebook/workspace/books/${f.bookId}.json`) {
          injected = true;
          f.service.dispose();
          disposedAt = f.notifications.length;
          expect(runtimeListeners.every(listener => !f.vault.listeners.has(listener))).toBe(true);
          // The in-flight Book publication still needs its marker guard until it verifies the write.
          expect(f.vault.listeners.size).toBe(1);
          // Close can begin immediately, while native activation has not returned and committed readback is pending.
          drain = session.dispose(f.context);
        }
      };
      value(await f.vault.rename(`ob-ebook/${f.book.source.path}`, "ob-ebook/library/disposed-after-commit.epub", f.context));
      await until(() => injected);
      value(await drain!);
      expect(f.vault.listeners.size).toBe(0);
      const final = value(await f.service.loadReadingState(f.bookId, f.context));
      expect(final.revision).toBe(state.revision + 1);
      expect(final.resume?.progress).toBe(0.52);
      const next = await documentOf(f);
      expect(next.source).toEqual({ ...f.book.source, path: "library/disposed-after-commit.epub" });
      expect(next.annotations).toEqual(f.book.annotations);
      expect(f.notifications.length).toBe(disposedAt);
      expect(f.notifications.some((event) => event.payload.kind === "external-source-renamed")).toBe(false);
      expect(session.readingStateDraft).toBeUndefined();
    } finally { f.vault.hook = undefined; await session.dispose(f.context); f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it("disposes event ownership without cancelling an accepted command or close-time position flush", async () => {
    const f = await setup();
    const session = new V3ReaderSession({ readerDataService: f.service, publicationService: f.publication });
    let release!: () => void; let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    let paused = false;
    try {
      value(await session.load(f.bookId, f.context));
      value(session.subscribeBook(() => {}, f.context));
      const locator = decodeEpubLocatorV3(f.book.annotations[0].locator);
      if (!locator.ok) throw new Error("fixture locator");
      const state = value(await f.service.loadReadingState(f.bookId, f.context));
      value(session.markReadingStateDirty({ payload: { reason: "toc", expectedRevision: state.revision,
        expectedSource: { path: f.book.source.path, sha256: f.book.source.sha256, byteSize: f.book.source.byteSize },
        resume: { locator: locator.value, progress: 0.37 } } }, f.context));
      const runtimeListeners = [...f.vault.listeners];
      expect(runtimeListeners.length).toBeGreaterThan(0);
      f.vault.hook = async (call, phase) => {
        if (!paused && phase === "after" && call.method === "create" && call.path.includes("/workspace/books/")) {
          paused = true; entered(); await gate;
        }
      };
      const accepted = session.apply(readerDataCommandForIntent({ kind: "set-color", bookId: f.bookId,
        annotationId: f.annotationId, expectedRevision: f.book.revision, color: "green" }), f.context);
      await reached;
      f.service.dispose();
      expect(runtimeListeners.every(listener => !f.vault.listeners.has(listener))).toBe(true);
      // The accepted edit can keep only its operation-local marker listener while it drains.
      expect(f.vault.listeners.size).toBe(1);
      const observations = f.vault.calls.length, notifications = f.notifications.length;
      // A Vault event received during the drain cannot start another reading task.
      f.vault.emit({ kind: "modify", path: `ob-ebook/${f.book.source.path}` });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(f.vault.calls).toHaveLength(observations);
      release(); value(await accepted);
      value(await session.dispose(f.context));
      expect(f.vault.listeners.size).toBe(0);
      const final = value(await f.service.loadReadingState(f.bookId, f.context));
      expect(final.revision).toBe(state.revision + 1);
      expect(final.resume?.progress).toBe(0.37);
      expect((await documentOf(f)).annotations[0].color).toBe("green");
      expect(f.notifications).toHaveLength(notifications);
    } finally { release(); f.vault.hook = undefined; await session.dispose(f.context); f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it.each(["pending-create-present", "pending-delete-absent"] as const)("does not repair %s on Markdown modification or legal rename", async (variant) => {
    const f = await setup(variant);
    try {
      const original = Uint8Array.from(f.vault.files.get(f.notePath)!);
      value(await f.vault.write(f.notePath, original, f.context));
      await until(() => f.notifications.some((event) => event.payload.kind === "refreshed"));
      expect(await documentOf(f)).toEqual(f.book);
      value(await f.vault.rename(f.notePath, "ob-ebook/notes/pending.md", f.context));
      await until(() => f.notifications.some((event) => event.payload.kind === "external-note-renamed"));
      const next = await documentOf(f);
      expect(next.annotations).toEqual(f.book.annotations);
      expect(next.tombstones).toEqual(f.book.tombstones);
      expect(Array.from(f.vault.files.get("ob-ebook/notes/pending.md")!)).toEqual(Array.from(original));
    } finally { f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it("observes managed-unit deletion without restoring any unit or free-area bytes", async () => {
    const f = await setup();
    try {
      const raw = new TextDecoder().decode(f.vault.files.get(f.notePath));
      const start = raw.indexOf("<!-- ob-ebook:annotation:start");
      const end = raw.indexOf("\n", raw.indexOf("<!-- ob-ebook:annotation:end")) + 1;
      const external = raw.slice(0, start) + raw.slice(end);
      const offset = f.vault.calls.length;
      value(await f.vault.write(f.notePath, new TextEncoder().encode(external), f.context));
      await until(() => f.notifications.some((event) => event.payload.kind === "refreshed"));
      expect(value(await f.service.queryBook!(f.bookId, f.context)).entries[0].state).toBe("detached");
      expect(new TextDecoder().decode(f.vault.files.get(f.notePath))).toBe(external);
      expect(external).toContain(f.freeArea);
      expect(await documentOf(f)).toEqual(f.book);
      expect(writes(f, offset).map((call) => call.method)).toEqual(["write"]);
    } finally { f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it("synchronously detaches on abort/dispose and rejects late activation", async () => {
    const f = await setup();
    const controller = new AbortController();
    try {
      f.unsubscribe(); f.stop();
      const baseline = f.vault.listeners.size;
      const stopped = value(f.service.startExternalFileEvents({ ...g4FixtureContext(), signal: controller.signal }));
      const reader = new AbortController();
      value(f.service.subscribeBook!(f.bookId, (event) => f.notifications.push(event), { ...f.context, signal: reader.signal }));
      expect(f.vault.listeners.size).toBeGreaterThan(baseline);
      const stale = [...f.vault.listeners];
      reader.abort(); controller.abort();
      expect(f.vault.listeners.size).toBe(baseline);
      const offset = f.vault.calls.length;
      for (const listener of stale) listener({ kind: "rename", previousPath: f.notePath, path: "ob-ebook/notes/late.md" });
      f.service.dispose(); f.service.dispose(); stopped();
      expect(f.service.startExternalFileEvents(g4FixtureContext()).ok).toBe(false);
      await settled(f);
      expect(f.notifications).toEqual([]);
      expect(writes(f, offset)).toEqual([]);
    } finally { f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it.each(["pending-create-present", "pending-delete-absent"] as const)("uses real adapter absence evidence without repairing %s", async (variant) => {
    for (const race of [false, true]) {
      const f = await setup(variant);
      const source = `ob-ebook/${f.book.source.path}`;
      const originalRead = f.vault.read.bind(f.vault);
      const originalExists = f.vault.exists.bind(f.vault);
      const host = {
        getAbstractFileByPath(path: string) {
          return f.vault.files.has(path) ? { path, extension: "epub", stat: { size: f.vault.files.get(path)!.length } } : null;
        },
        async readBinary(file: { path: string }) {
          if (race) {
            // Delete between the successful existence observation and the native read; no second event is needed as evidence.
            f.vault.files.delete(file.path);
            throw new Error("ENOENT during native read");
          }
          return Uint8Array.from(f.vault.files.get(file.path)!).buffer;
        },
      };
      const adapter = new ObsidianVaultAdapter(host as unknown as Vault);
      f.vault.read = (path, context) => path === source ? adapter.read(path, context) : originalRead(path, context);
      f.vault.exists = (path, context) => path === source ? adapter.exists(path, context) : originalExists(path, context);
      try {
        const before = new Map([...f.vault.files].filter(([path]) => path !== source).map(([path, raw]) => [path, Array.from(raw)]));
        const offset = f.vault.calls.length;
        if (race) f.vault.emit({ kind: "modify", path: source });
        else {
          value(await f.vault.delete(source, f.context));
          const missingRead = await adapter.read(source, f.context);
          expect(missingRead.ok).toBe(false);
          if (!missingRead.ok) expect(missingRead.error.code).toBe("missing");
        }
        await until(() => f.notifications.some((event) => ["source-missing", "external-file-rejected"].includes(event.payload.kind as string)));
        expect(value(await f.service.queryBook!(f.bookId, f.context)).diagnostics).toContainEqual({ kind: "source-missing" });
        expect(await documentOf(f)).toEqual(f.book);
        for (const [path, bytes] of before) expect(Array.from(f.vault.files.get(path)!)).toEqual(bytes);
        expect(writes(f, offset).map((call) => call.method)).toEqual(race ? [] : ["delete"]);
      } finally { f.vault.read = originalRead; f.vault.exists = originalExists; f.unsubscribe(); f.stop(); f.service.dispose(); }
    }
  });

  it.each(["read-denied", "existence-denied", "existence-denied-after-read"])("does not misreport real adapter %s as source missing", async (mode) => {
    const f = await setup();
    const source = `ob-ebook/${f.book.source.path}`;
    const originalRead = f.vault.read.bind(f.vault);
    const originalExists = f.vault.exists.bind(f.vault);
    let lookups = 0;
    const host = {
      getAbstractFileByPath(path: string) {
        lookups += 1;
        if (mode === "existence-denied" || (mode === "existence-denied-after-read" && lookups >= 3)) throw new Error("EACCES during lookup");
        return { path, extension: "epub", stat: { size: f.vault.files.get(path)!.length } };
      },
      async readBinary() { throw new Error("EACCES during native read"); },
    };
    const adapter = new ObsidianVaultAdapter(host as unknown as Vault);
    f.vault.read = (path, context) => path === source ? adapter.read(path, context) : originalRead(path, context);
    f.vault.exists = (path, context) => path === source ? adapter.exists(path, context) : originalExists(path, context);
    try {
      const offset = f.vault.calls.length;
      f.vault.emit({ kind: "modify", path: source });
      await until(() => f.notifications.some((event) => event.payload.kind === "external-file-rejected"));
      expect(f.notifications.find((event) => event.payload.kind === "external-file-rejected")?.payload).toMatchObject({ code: "failed", field: "source" });
      expect(value(await f.service.queryBook!(f.bookId, f.context)).diagnostics.some((item) => item.kind.startsWith("source-"))).toBe(false);
      expect(f.notifications.some((event) => ["source-missing", "source-changed", "source-verified"].includes(event.payload.kind as string))).toBe(false);
      expect(await documentOf(f)).toEqual(f.book);
      expect(writes(f, offset)).toEqual([]);
      f.vault.read = originalRead; f.vault.exists = originalExists;
      f.vault.emit({ kind: "modify", path: source });
      await until(() => f.notifications.some((event) => event.payload.kind === "source-verified"));
      expect(value(await f.service.queryBook!(f.bookId, f.context)).diagnostics.some((item) => item.kind.startsWith("source-"))).toBe(false);
      expect(await documentOf(f)).toEqual(f.book);
      expect(writes(f, offset)).toEqual([]);
    } finally { f.vault.read = originalRead; f.vault.exists = originalExists; f.unsubscribe(); f.stop(); f.service.dispose(); }
  });

  it.each(["pending-create-present", "pending-delete-absent"] as const)("reports source changed/missing without repairing %s", async (variant) => {
    const f = await setup(variant);
    try {
      const before = new Map([...f.vault.files].map(([path, raw]) => [path, Uint8Array.from(raw)]));
      const offset = f.vault.calls.length;
      const source = `ob-ebook/${f.book.source.path}`;
      const bytes = Uint8Array.from(f.vault.files.get(source)!); bytes[bytes.length - 1] ^= 1;
      value(await f.vault.write(source, bytes, f.context));
      await until(() => f.notifications.some((event) => event.payload.kind === "source-changed"));
      expect(value(await f.service.queryBook!(f.bookId, f.context)).diagnostics).toContainEqual({ kind: "source-changed" });
      value(await f.vault.delete(source, f.context));
      await until(() => f.notifications.some((event) => event.payload.kind === "source-missing"));
      expect(value(await f.service.queryBook!(f.bookId, f.context)).diagnostics).toContainEqual({ kind: "source-missing" });
      expect(await documentOf(f)).toEqual(f.book);
      for (const [path, raw] of before) if (path !== source) expect(Array.from(f.vault.files.get(path)!)).toEqual(Array.from(raw));
      expect(writes(f, offset).map((call) => call.method)).toEqual(["write", "delete"]);
      value(await f.vault.create(source, before.get(source)!, f.context));
      await until(() => f.notifications.some((event) => event.payload.kind === "source-verified"));
      expect(value(await f.service.queryBook!(f.bookId, f.context)).diagnostics.some((diagnostic) => diagnostic.kind.startsWith("source-"))).toBe(false);
      expect(await documentOf(f)).toEqual(f.book);
    } finally { f.unsubscribe(); f.stop(); f.service.dispose(); }
  });
});
