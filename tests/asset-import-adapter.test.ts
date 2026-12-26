import { describe, expect, it, vi } from "vitest";
import type { Vault } from "obsidian";
import { ObsidianVaultAdapter } from "../src/data/obsidian-vault-adapter";
import { captureBackupDirectoryPath } from "../src/data/backup-package";
import { okResult, type OperationContext } from "../src/data/contracts";
import { captureAssetImportObjectWitness } from "../src/data/asset-import-witness";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";
import type { AssetImportWitnessRequest } from "../src/data/adapter-contracts";
import { V3_ARTIFACTS, V3_MARKER, isAssetImportRoot, isV3ManagedPath, validateV3PhysicalPath } from "../src/data/v3-paths";

const id = "123e4567-e89b-12d3-a456-426614174099";
const bookId = "123e4567-e89b-12d3-a456-426614174001";
const root = `ob-ebook-asset-import-${id}`;
const context = (scope: string | undefined = bookId): OperationContext => ({
  operationId: "asset-adapter", generation: 0, signal: new AbortController().signal,
  ...(scope === undefined ? {} : { bookId: scope }),
});
const bytes = new TextEncoder().encode("fixture");
const file = (path: string) => ({ path, stat: { size: bytes.length }, extension: path.split(".").pop()! });
const folder = (path: string) => ({ path, children: [] });

/** SDK-shaped I/O contract tests only; these do not establish Native filesystem guarantees. */
function fixture() {
  const files = new Map<string, ReturnType<typeof file>>();
  const content = new Map<string, Uint8Array>();
  const host = {
    getRoot: vi.fn(() => ({ children: [folder(root), file(`${root}-foreign`), folder("unrelated"), folder(root.toUpperCase())] })),
    getAbstractFileByPath: vi.fn((path: string) => files.get(path) ?? null),
    createFolder: vi.fn(async () => undefined),
    createBinary: vi.fn(async (path: string, value: ArrayBuffer) => {
      if (files.has(path)) throw Error("occupied");
      const created = file(path); files.set(path, created); content.set(path, new Uint8Array(value)); return created;
    }),
    modifyBinary: vi.fn(async () => undefined),
    readBinary: vi.fn(async (entry: ReturnType<typeof file>) => content.get(entry.path)!.slice().buffer),
    rename: vi.fn(async (entry: ReturnType<typeof file>, next: string) => {
      if (files.has(next)) throw Error("occupied");
      const value = content.get(entry.path)!;
      files.delete(entry.path); content.delete(entry.path); entry.path = next;
      files.set(next, entry); content.set(next, value);
    }),
    trash: vi.fn(async () => undefined),
  };
  return { files, content, host, adapter: new ObsidianVaultAdapter(host as unknown as Vault) };
}

async function publicationFixture(desktopApp = false, owned = false) {
  const f = retirementDiskVault({ desktopApp });
  const operationRoot = `${V3_ARTIFACTS}/${root}`;
  for (const directory of ["ob-ebook/library", "ob-ebook/notes", "ob-ebook/workspace/books", "ob-ebook/workspace/states", V3_ARTIFACTS]) f.mkdir(directory);
  const outputs = [{ role: "source" as const, targetPath: "ob-ebook/library/witness.epub" }, { role: "note" as const, targetPath: "ob-ebook/notes/witness.md" },
    { role: "state" as const, targetPath: `ob-ebook/workspace/states/${bookId}.json` }, { role: "book" as const, targetPath: `ob-ebook/workspace/books/${bookId}.json` }];
  const request: AssetImportWitnessRequest = { operationRoot, bookId, outputs, vacantPaths: [] };
  if (owned) {
    expect((await f.adapter.mkdir(operationRoot, context())).ok).toBe(true);
    expect((await f.adapter.mkdir(`${operationRoot}/candidate`, context())).ok).toBe(true);
  } else f.mkdir(`${operationRoot}/candidate`);
  f.write(V3_MARKER, bytes);
  for (const path of [`${operationRoot}/intent.json`, ...["source.epub", "note.md", "state.json", "book.json"].map(name => `${operationRoot}/candidate/${name}`)]) {
    if (owned) expect((await f.adapter.create(path, bytes, context())).ok).toBe(true);
    else f.write(path, bytes);
  }
  return { ...f, request, operationRoot };
}

describe("selected single-book SDK publication witness", () => {
  it("requires a complete child enumeration even when the candidate directory has no claimed files", async () => {
    type Node = { path: string; kind: "folder" | "file"; children?: Node[] };
    const operationRoot = `${V3_ARTIFACTS}/${root}`;
    const candidate: Node = { path: `${operationRoot}/candidate`, kind: "folder", children: [] };
    const intent: Node = { path: `${operationRoot}/intent.json`, kind: "file" };
    const nodes = new Map<string, Node>();
    for (const path of ["ob-ebook", "ob-ebook/workspace", V3_ARTIFACTS, "ob-ebook/workspace/states", "ob-ebook/workspace/books"]) {
      nodes.set(path, { path, kind: "folder", children: [] });
    }
    nodes.set(operationRoot, { path: operationRoot, kind: "folder", children: [intent, candidate] });
    for (const node of [candidate, intent, { path: V3_MARKER, kind: "file" as const }]) nodes.set(node.path, node);
    const unsupportedWrite = vi.fn(async () => { throw Error("fixture only permits verification"); });
    const host = { lookup: (path: string) => nodes.get(path) ?? null, describe: (node: object) => node as Node,
      physical: async (_paths: readonly string[], ctx: OperationContext) => okResult(ctx.operationId, undefined),
      mkdir: unsupportedWrite, create: unsupportedWrite, rename: unsupportedWrite };
    const request: AssetImportWitnessRequest = { operationRoot, bookId, vacantPaths: [], outputs: [
      { role: "state", targetPath: `ob-ebook/workspace/states/${bookId}.json` },
      { role: "book", targetPath: `ob-ebook/workspace/books/${bookId}.json` },
    ] };
    const owned = captureAssetImportObjectWitness(request, host);
    expect(await owned.verify(context())).toMatchObject({ ok: true });
    delete candidate.children;
    expect(() => captureAssetImportObjectWitness(request, host)).toThrow("Unknown or changed single-book envelope member");
    expect(await owned.verify(context())).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(unsupportedWrite).not.toHaveBeenCalled();
  });

  it("reports unsupported SDK capability instead of granting a weaker publication witness", async () => {
    const f = await publicationFixture();
    try {
      f.host.rename = undefined as unknown as typeof f.host.rename;
      expect(await f.adapter.captureAssetImportPublicationWitness(f.request, context())).toMatchObject({ ok: false, error: { code: "unsupported" } });
      expect(f.calls.filter(call => ["create", "rename", "write", "trash"].includes(call.method))).toHaveLength(0);
    } finally { f.dispose(); }
  });

  it.each(["candidate", "formal-absence", "marker", "intent", "root", "candidate-folder"])("refuses %s object replacement/arrival after capture", async slot => {
    const f = await publicationFixture();
    try {
      const captured = await f.adapter.captureAssetImportPublicationWitness(f.request, context()); expect(captured.ok).toBe(true); if (!captured.ok) return;
      const source = `${f.operationRoot}/candidate/source.epub`;
      if (slot === "root" || slot === "candidate-folder") f.replaceDirectoryIndex(slot === "root" ? f.operationRoot : `${f.operationRoot}/candidate`);
      else if (slot === "formal-absence") f.write(f.request.outputs[0].targetPath, bytes);
      else f.replaceIdentity(slot === "candidate" ? source : slot === "marker" ? V3_MARKER : `${f.operationRoot}/intent.json`, bytes);
      const before = f.calls.filter(call => call.method === "rename").length;
      expect((await captured.value.rename(source, f.request.outputs[0].targetPath, context())).ok).toBe(false);
      expect(f.calls.filter(call => call.method === "rename")).toHaveLength(before); captured.value.release();
    } finally { f.dispose(); }
  });

  it("observes the original late-error move independently but poisons further dispatch until a fresh selection", async () => {
    const f = await publicationFixture();
    try {
      const selected = await f.adapter.captureAssetImportPublicationWitness(f.request, context()); if (!selected.ok) throw Error(JSON.stringify(selected.error));
      const originalMove = f.host.rename;
      f.host.rename = async (...args) => { await originalMove(...args); throw Error("late SDK response loss"); };
      expect((await selected.value.rename(`${f.operationRoot}/candidate/source.epub`, f.request.outputs[0].targetPath, context())).ok).toBe(false);
      expect((await selected.value.verify(context())).ok).toBe(true);
      expect((await selected.value.rename(`${f.operationRoot}/candidate/note.md`, f.request.outputs[1].targetPath, context())).ok).toBe(false);
      expect(f.calls.filter(call => call.method === "rename")).toHaveLength(1);
      f.host.rename = originalMove; selected.value.release();
      const fresh = await f.adapter.captureAssetImportPublicationWitness(f.request, context()); if (!fresh.ok) throw Error(JSON.stringify(fresh.error));
      expect((await fresh.value.rename(`${f.operationRoot}/candidate/note.md`, f.request.outputs[1].targetPath, context())).ok).toBe(true);
      fresh.value.release();
      expect(f.state.moduleLoads).toEqual([]);
    } finally { f.dispose(); }
  });

  it("does not recapture a same-byte replacement of a known original moved object", async () => {
    const f = await publicationFixture(false, true);
    try {
      expect((await f.adapter.rename(`${f.operationRoot}/candidate/source.epub`, f.request.outputs[0].targetPath, context())).ok).toBe(true);
      f.replaceIdentity(f.request.outputs[0].targetPath, bytes);
      expect((await f.adapter.captureAssetImportPublicationWitness(f.request, context())).ok).toBe(false);
    } finally { f.dispose(); }
  });

  it.each(["capture", "dispatch"] as const)("refuses unprovable physical directories at %s without dispatch", async phase => {
    const f = await publicationFixture(true);
    try {
      const failure = () => { throw Error("fixture lstat unavailable after physical capability was established"); };
      if (phase === "capture") f.state.beforeDirectoryStat = failure;
      const selected = await f.adapter.captureAssetImportPublicationWitness(f.request, context());
      if (phase === "capture") expect(selected.ok).toBe(false);
      else {
        if (!selected.ok) throw Error(JSON.stringify(selected.error));
        f.state.beforeDirectoryStat = failure;
        expect((await selected.value.rename(`${f.operationRoot}/candidate/source.epub`, f.request.outputs[0].targetPath, context())).ok).toBe(false);
        selected.value.release();
      }
      expect(f.calls.filter(call => call.method === "rename")).toHaveLength(0);
    } finally { f.dispose(); }
  });

  it("pins actual returned create objects and does not adopt a late-error result by matching bytes", async () => {
    const f = await publicationFixture();
    try {
      const selected = await f.adapter.captureAssetImportPublicationWitness(f.request, context()); if (!selected.ok) throw Error(JSON.stringify(selected.error));
      const originalCreate = f.host.createBinary;
      f.host.createBinary = async (...args) => { await originalCreate(...args); throw Error("late create loss"); };
      expect((await selected.value.create(`${f.operationRoot}/result.json`, bytes, context())).ok).toBe(false);
      expect((await selected.value.verify(context())).ok).toBe(false);
      expect((await selected.value.rename(`${f.operationRoot}/candidate/source.epub`, f.request.outputs[0].targetPath, context())).ok).toBe(false);
      selected.value.release(); expect(f.calls.filter(call => call.method === "rename")).toHaveLength(0);
    } finally { f.dispose(); }
  });
});

describe("P1 asset import adapter boundary", () => {
  it.each(["", "/candidate", "/intent.json", "/result.json", "/candidate/source.epub", "/candidate/note.md", "/candidate/state.json", "/candidate/book.json"])("permits only the fixed member layout: %s", suffix => {
    expect(validateV3PhysicalPath(`${root}${suffix}`)).toBeNull();
    expect(isV3ManagedPath(`${root}${suffix}`)).toBe(true);
  });

  it.each(["/phase.json", "/candidate/other.json", "/candidate/source.pdf", "/workspace/workspace.json", "/candidate/book.json/child", "/../ob-ebook/workspace/workspace.json"])("rejects unknown or escaping member: %s", suffix => {
    expect(validateV3PhysicalPath(`${root}${suffix}`)?.code).toBe("security-rejected");
  });

  it("requires a lowercase generated root and excludes operation evidence as backup input", () => {
    expect(isAssetImportRoot(root)).toBe(true);
    expect(isAssetImportRoot(root.toUpperCase())).toBe(false);
    expect(isAssetImportRoot(`${root}/candidate`)).toBe(false);
    expect(validateV3PhysicalPath("ob-ebook-asset-import-not-a-uuid/intent.json")?.code).toBe("security-rejected");
    expect(isV3ManagedPath("ob-ebook-asset-import-not-a-uuid/intent.json")).toBe(true);
    expect(captureBackupDirectoryPath(root)).toBeUndefined();
    expect(captureBackupDirectoryPath(`copies/${root}`)).toBeUndefined();
  });

  it("discovers exact root names only without reading any contents", async () => {
    const f = fixture();
    expect(await f.adapter.listAssetImportRoots(context())).toMatchObject({ ok: true, value: [{ path: root, kind: "folder" }] });
    expect(f.host.getAbstractFileByPath).toHaveBeenCalledExactlyOnceWith(V3_ARTIFACTS);
    expect(f.host.readBinary).not.toHaveBeenCalled();
  });

  it.each(["intent.json", "result.json", "candidate/source.epub", "candidate/note.md", "candidate/state.json", "candidate/book.json"])("keeps %s create-only", async member => {
    const f = fixture(), path = `${root}/${member}`;
    expect((await f.adapter.create(path, bytes, context())).ok).toBe(true);
    expect((await f.adapter.create(path, bytes, context())).ok).toBe(false);
    expect(await f.adapter.write(path, bytes, context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(f.host.modifyBinary).not.toHaveBeenCalled();
    expect(Array.from(f.content.get(path)!)).toEqual(Array.from(bytes));
  });

  it("does not confuse directories with record or candidate files", async () => {
    const f = fixture();
    for (const path of [root, `${root}/candidate`]) expect((await f.adapter.create(path, bytes, context())).ok).toBe(false);
    for (const path of [`${root}/intent.json`, `${root}/result.json`, `${root}/candidate/book.json`]) {
      expect((await f.adapter.mkdir(path, context())).ok).toBe(false);
    }
    expect(f.host.createBinary).not.toHaveBeenCalled();
    expect(f.host.createFolder).not.toHaveBeenCalled();
  });

  it.each([
    [root, "ob-ebook"],
    [`${root}/candidate`, "ob-ebook/workspace"],
    [`${root}/intent.json`, `ob-ebook/workspace/books/${bookId}.json`],
    [`${root}/result.json`, `ob-ebook/workspace/books/${bookId}.json`],
    [`${root}/candidate/book.json`, "ob-ebook/workspace/books/other.json"],
    [`${root}/candidate/state.json`, `ob-ebook/workspace/books/${bookId}.json`],
    [`${root}/candidate/note.md`, "ob-ebook/library/other.epub"],
    [`${root}/candidate/source.epub`, "ob-ebook/notes/other.md"],
    ["ob-ebook/notes/other.md", `${root}/candidate/note.md`],
    [`${root}/candidate/book.json`, `${root}/result.json`],
  ])("refuses non-role or evidence moves: %s → %s", async (from, to) => {
    const f = fixture();
    expect(await f.adapter.rename(from, to, context())).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(f.host.rename).not.toHaveBeenCalled();
    expect(f.host.getAbstractFileByPath).not.toHaveBeenCalled();
  });

  it.each([
    ["book.json", `ob-ebook/workspace/books/${bookId}.json`],
    ["state.json", `ob-ebook/workspace/states/${bookId}.json`],
    ["note.md", "ob-ebook/notes/imported.md"],
    ["source.epub", "ob-ebook/library/imported.epub"],
  ])("moves only a scoped %s candidate", async (member, target) => {
    const f = fixture(), candidate = `${root}/candidate/${member}`;
    expect((await f.adapter.create(candidate, bytes, context())).ok).toBe(true);
    const unscoped = { operationId: "unscoped", generation: 0, signal: new AbortController().signal };
    expect((await f.adapter.rename(candidate, target, unscoped)).ok).toBe(false);
    expect(await f.adapter.rename(candidate, target, context())).toMatchObject({ ok: true, value: { path: target } });
    expect(Array.from(f.content.get(target)!)).toEqual(Array.from(bytes));
    expect(f.files.has(candidate)).toBe(false);
  });

  it("refuses an occupied target without calling host rename", async () => {
    const f = fixture(), candidate = `${root}/candidate/note.md`, target = "ob-ebook/notes/occupied.md";
    await f.adapter.create(candidate, bytes, context());
    await f.adapter.create(target, bytes, context());
    expect((await f.adapter.rename(candidate, target, context())).ok).toBe(false);
    expect(f.host.rename).not.toHaveBeenCalled();
    expect(Array.from(f.content.get(candidate)!)).toEqual(Array.from(bytes));
    expect(Array.from(f.content.get(target)!)).toEqual(Array.from(bytes));
  });

  it("refuses a directory or stale lookup at the candidate file path", async () => {
    for (const entry of [folder(`${root}/candidate/book.json`), file("ob-ebook/notes/foreign.md")]) {
      const f = fixture(), candidate = `${root}/candidate/book.json`;
      f.host.getAbstractFileByPath.mockImplementation(path => path === candidate ? entry as ReturnType<typeof file> : null);
      expect(await f.adapter.rename(candidate, `ob-ebook/workspace/books/${bookId}.json`, context()))
        .toMatchObject({ ok: false, error: { code: "security-rejected" } });
      expect(f.host.rename).not.toHaveBeenCalled();
    }
  });

  it("preserves a target arriving at the modeled host commit instead of falling back to overwrite", async () => {
    const f = fixture(), candidate = `${root}/candidate/note.md`, target = "ob-ebook/notes/arrived.md";
    const foreign = new TextEncoder().encode("foreign content");
    await f.adapter.create(candidate, bytes, context());
    const move = f.host.rename.getMockImplementation()!;
    f.host.rename.mockImplementationOnce(async (...args) => {
      f.files.set(target, file(target)); f.content.set(target, foreign); await move(...args);
    });
    expect((await f.adapter.rename(candidate, target, context())).ok).toBe(false);
    expect(Array.from(f.content.get(target)!)).toEqual(Array.from(foreign));
    expect(Array.from(f.content.get(candidate)!)).toEqual(Array.from(bytes));
    expect(f.host.modifyBinary).not.toHaveBeenCalled();
  });

  it("does not promote a host error to a commit receipt merely because bytes moved", async () => {
    const f = fixture(), candidate = `${root}/candidate/book.json`, target = `ob-ebook/workspace/books/${bookId}.json`;
    await f.adapter.create(candidate, bytes, context());
    const move = f.host.rename.getMockImplementation()!;
    f.host.rename.mockImplementationOnce(async (...args) => { await move(...args); throw Error("late response loss"); });
    expect(await f.adapter.rename(candidate, target, context())).toMatchObject({ ok: false, error: { code: "failed" } });
    expect(Array.from(f.content.get(target)!)).toEqual(Array.from(bytes));
    expect(f.files.has(candidate)).toBe(false);
  });

  it("never deletes or trashes the operation evidence", async () => {
    const f = fixture();
    expect((await f.adapter.delete(`${root}/intent.json`, context())).ok).toBe(false);
    expect((await f.adapter.cleanupTemporaryRoot(root, context())).ok).toBe(false);
    expect(f.host.trash).not.toHaveBeenCalled();
  });
});
