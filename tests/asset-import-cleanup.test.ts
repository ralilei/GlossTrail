import { describe, expect, it } from "vitest";
import { AssetImports, encodeAssetImportIntent, encodeAssetImportResult, inspectAssetImportResponsibility, readCompletedAssetImportArtifacts, type AssetImportCleanupMember } from "../src/data/asset-import";
import { decodeAssetImportCleanupTerminal, encodeAssetImportCleanupTerminal } from "../src/data/asset-import-cleanup";
import { V3_ARTIFACTS } from "../src/data/v3-paths";
import { okResult, type OperationContext, type Result } from "../src/data/contracts";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";

const id = "123e4567-e89b-12d3-a456-426614174099", bookId = "asset-cleanup-book";
const root = `${V3_ARTIFACTS}/ob-ebook-asset-import-${id}`, terminalPath = `${root}/cleanup-complete.json`;
const raw = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const context = (signal = new AbortController().signal): OperationContext => ({ operationId: "asset-cleanup-owned", bookId, signal, generation: 0 });
const value = <T>(result: Result<T>): T => { if (!result.ok) throw Error(JSON.stringify(result.error)); return result.value; };
async function hash(bytes: Uint8Array) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(byte => byte.toString(16).padStart(2, "0")).join(""); }

async function fixture(observedRm = false, desktopApp = true) {
  const disk = retirementDiskVault({ observedRm, desktopApp }), operation = context();
  for (const path of ["ob-ebook", "ob-ebook/workspace", V3_ARTIFACTS, root, `${root}/candidate`]) value(await disk.adapter.mkdir(path, operation));
  const intent = encodeAssetImportIntent({ kind: "ob-ebook-asset-import-intent", schemaVersion: 1, operationId: id, bookId,
    source: { workspaceId: "source", backupId: "123e4567-e89b-12d3-a456-426614174088", profile: "workspace", bookRevision: 4,
      manifestSha256: "1".repeat(64), packagePath: "ob-ebook-backup-123e4567-e89b-12d3-a456-426614174088",
      members: [
        { role: "marker", path: "workspace/workspace.json", bytes: 12, sha256: "2".repeat(64) },
        { role: "book", path: `workspace/books/${bookId}.json`, bytes: 12, sha256: "3".repeat(64) },
        { role: "state", path: `workspace/states/${bookId}.json`, bytes: 12, sha256: "4".repeat(64) },
      ] },
    target: { workspaceId: "target", markerSha256: "5".repeat(64), sourceMode: "missing", noteMode: "absent", outputs: [
      { role: "state", targetPath: `ob-ebook/workspace/states/${bookId}.json`, bytes: 12, sha256: "6".repeat(64) },
      { role: "book", targetPath: `ob-ebook/workspace/books/${bookId}.json`, bytes: 12, sha256: "7".repeat(64) },
    ] } });
  const receipt = encodeAssetImportResult({ kind: "ob-ebook-asset-import-result", schemaVersion: 1, operationId: id, bookId,
    intentSha256: await hash(intent), outcome: "published", observedAt: "2026-11-06T00:00:00.000Z" });
  value(await disk.adapter.create(`${root}/intent.json`, intent, operation));
  value(await disk.adapter.create(`${root}/result.json`, receipt, operation));
  const observed = value(await readCompletedAssetImportArtifacts(disk.adapter, root, operation));
  const prepare = async (authorization: "owned" | "selected" = "owned", op = operation) => value(await disk.adapter.prepareCompletedAssetImportArtifacts({
    ...value(await readCompletedAssetImportArtifacts(disk.adapter, root, op)), authorization,
  }, op));
  return { ...disk, operation, intent, receipt, observed, prepare };
}

function cleanupService(f: Awaited<ReturnType<typeof fixture>>) {
  const unexpected = async () => { throw new Error("Cleanup preview must not read or mutate published book assets"); };
  return new AssetImports({ vault: f.adapter,
    ready: async operation => okResult(operation.operationId, { kind: "ob-ebook-workspace" as const,
      schemaVersion: 1 as const, dataModel: "ob-ebook-v3" as const, workspaceId: "target", createdAt: "2026-11-06T00:00:00.000Z" }),
    store: { readBook: unexpected, readState: unexpected, queryImports: unexpected, queryJsonReplacements: unexpected } });
}

describe("P1 completed process retirement using production adapter and disposable disk", () => {
  it("previews exact process members without retiring them and does not turn display data into authority", async () => {
    const f = await fixture();
    try {
      const protectedPath = "ob-ebook/workspace/protected.json";
      f.write(protectedPath, raw({ retained: true }));
      const service = cleanupService(f), before = f.calls.length;
      const preview = value(await service.previewCompletedCleanup(root, f.operation));
      expect(preview.members?.map(member => `${member.kind}:${member.path}:${member.action}:${member.phase}`).sort()).toEqual([
        `file:${root}/intent.json:remove:existing`, `file:${root}/result.json:remove:existing`,
        `file:${terminalPath}:remove:cleanup-record`, `folder:${root}/candidate:remove-if-empty:existing`,
        `folder:${root}:remove-if-empty:existing`,
      ].sort());
      expect(f.calls.slice(before).some(call => call.method === "retire-file" || call.method === "native-rmdir")).toBe(false);
      expect([...f.read(`${root}/intent.json`)]).toEqual([...f.intent]);
      expect([...f.read(`${root}/result.json`)]).toEqual([...f.receipt]);
      (preview.members as AssetImportCleanupMember[]).push({ path: protectedPath, kind: "file", action: "remove", phase: "existing" });
      expect(value(await service.cleanupCompleted(preview.previewId, f.operation)).status).toBe("removed");
      expect(f.exists(protectedPath)).toBe(true);
      expect(f.calls.filter(call => call.method === "retire-file").map(call => call.path)).not.toContain(protectedPath);
    } finally { f.dispose(); }
  });

  it("a stale cleanup confirmation cannot retire or revoke a newer preview", async () => {
    const f = await fixture();
    try {
      const service = cleanupService(f);
      const older = value(await service.previewCompletedCleanup(root, f.operation));
      const current = value(await service.previewCompletedCleanup(root, f.operation));
      expect(older.previewId).not.toBe(current.previewId);
      expect(await service.cleanupCompleted(older.previewId, f.operation)).toMatchObject({ ok: false, error: { code: "stale" } });
      expect(f.calls.filter(call => call.method === "retire-file")).toHaveLength(0);
      expect(Array.from(f.read(`${root}/intent.json`))).toEqual(Array.from(f.intent));
      expect(value(await service.cleanupCompleted(current.previewId, f.operation)).status).toBe("removed");
      expect(f.calls.filter(call => call.method === "retire-file").map(call => call.path)).toEqual([`${root}/intent.json`, `${root}/result.json`, terminalPath]);
    } finally { f.dispose(); }
  });

  it("does not grant a preview when unknown members must be retained", async () => {
    const f = await fixture();
    try {
      const foreign = `${root}/foreign.txt`; f.write(foreign, raw({ retained: true }));
      const preview = await cleanupService(f).previewCompletedCleanup(root, f.operation);
      expect(preview).toMatchObject({ ok: false, error: { code: "conflict" } });
      expect(f.exists(foreign)).toBe(true); expect(f.exists(`${root}/intent.json`)).toBe(true);
      expect(f.calls.some(call => call.method === "retire-file")).toBe(false);
    } finally { f.dispose(); }
  });
  it("uses a strict internal self-contained terminal and rejects altered wire layouts", async () => {
    const f = await fixture();
    try {
      const bytes = f.observed.terminalRaw!, terminal = decodeAssetImportCleanupTerminal(bytes, root)!;
      expect(terminal).toMatchObject({ operationId: id, bookId, files: [{ path: `${root}/intent.json` }, { path: `${root}/result.json` }] });
      expect(encodeAssetImportCleanupTerminal(terminal)).toEqual(bytes);
      expect(decodeAssetImportCleanupTerminal(bytes, `ob-ebook-asset-import-${id}`)).toBeUndefined();
      for (const altered of [raw({ ...terminal, extra: true }), raw({ ...terminal, bookId: "../escape" }), raw({ ...terminal, files: terminal.files.slice(1) }), raw({ ...terminal, operationId: "wrong" })]) {
        expect(decodeAssetImportCleanupTerminal(altered, root)).toBeUndefined();
      }
      expect(decodeAssetImportCleanupTerminal(raw({ ...terminal, files: [...terminal.files].reverse() }), root)).toBeUndefined();
    } finally { f.dispose(); }
  });

  it("removes candidate, both records, terminal and root with exact EISDIR empty-only fallback", async () => {
    const f = await fixture(true);
    try {
      const lease = await f.prepare();
      expect((await lease.retire(f.operation)).ok).toBe(true);
      expect(f.exists(root)).toBe(false);
      expect(f.calls.filter(call => call.method === "retire-file").map(call => call.path)).toEqual([`${root}/intent.json`, `${root}/result.json`, terminalPath]);
      expect(f.calls.filter(call => call.method === "native-rmdir").map(call => call.path)).toEqual([`${root}/candidate`, root]);
      expect(f.calls.some(call => call.method === "trash" || call.recursive === true)).toBe(false);
      for (const stable of ["ob-ebook", "ob-ebook/workspace", V3_ARTIFACTS]) expect(f.exists(stable)).toBe(true);
      expect(f.measure().trashBytes).toBe(0);
    } finally { f.dispose(); }
  });

  it.each([0, 1, 2])("recognizes every interrupted deletion suffix and requires fresh explicit scope after file %i", async index => {
    const f = await fixture(), abort = new AbortController();
    try {
      const op = context(abort.signal), lease = await f.prepare("owned", op);
      f.state.afterFile = (_path, current) => { if (current === index) abort.abort(); };
      expect((await lease.retire(op)).ok).toBe(false);
      const fresh = context();
      expect(value(await inspectAssetImportResponsibility(f.adapter, root, fresh)).pending).toBe(false);
      expect((await lease.retire(fresh)).ok).toBe(false);
      const before = f.calls.filter(call => call.method === "retire-file").length;
      value(await readCompletedAssetImportArtifacts(f.adapter, root, fresh));
      expect(f.calls.filter(call => call.method === "retire-file")).toHaveLength(before);
      f.state.afterFile = undefined;
      const selected = await f.prepare("selected", fresh);
      expect((await selected.retire(fresh)).ok).toBe(true);
      expect(f.exists(root)).toBe(false);
      expect(new Set(f.calls.filter(call => call.method === "retire-file").map(call => call.path)).size).toBe(3);
    } finally { f.dispose(); }
  });

  it.each(["file", "root", "parent"])('rejects same-content replacement of selected %s across confirmation', async kind => {
    const f = await fixture();
    try {
      const lease = await f.prepare("selected");
      if (kind === "file") f.replaceIdentity(`${root}/intent.json`, f.intent);
      else f.replaceDirectoryIndex(kind === "root" ? root : "ob-ebook/workspace");
      expect((await lease.retire(context())).ok).toBe(false);
      expect(f.calls.filter(call => call.method === "retire-file")).toHaveLength(0);
      expect([...f.read(`${root}/intent.json`)]).toEqual([...f.intent]);
      expect([...f.read(`${root}/result.json`)]).toEqual([...f.receipt]);
    } finally { f.dispose(); }
  });

  it.each(["unknown", "candidate", "changed-record"])('preserves a late %s without any process deletion', async arrival => {
    const f = await fixture();
    try {
      const lease = await f.prepare("selected");
      f.write(arrival === "unknown" ? `${root}/foreign.txt` : arrival === "candidate" ? `${root}/candidate/book.json` : `${root}/intent.json`, raw({ foreign: true }));
      expect((await lease.retire(context())).ok).toBe(false);
      expect(f.calls.filter(call => call.method === "retire-file")).toHaveLength(0);
      expect(f.exists(`${root}/result.json`)).toBe(true);
    } finally { f.dispose(); }
  });

  it.each(["owned", "selected"] as const)("rejects an SDK-visible arrival during the last asynchronous %s preflight", async authorization => {
    const f = await fixture();
    try {
      const lease = await f.prepare(authorization), read = f.host.readBinary;
      let terminalReads = 0;
      f.host.readBinary = async file => {
        const bytes = await read(file);
        if (file.path === terminalPath && ++terminalReads === (authorization === "owned" ? 4 : 2)) {
          f.write(`${root}/foreign-arrival.txt`, raw({ foreign: true }));
          f.lookup(`${root}/foreign-arrival.txt`);
        }
        return bytes;
      };
      expect((await lease.retire(f.operation)).ok).toBe(false);
      expect(f.exists(`${root}/foreign-arrival.txt`)).toBe(true);
      expect(f.calls.filter(call => call.method === "retire-file")).toHaveLength(0);
      expect([...f.read(`${root}/intent.json`)]).toEqual([...f.intent]);
      expect([...f.read(`${root}/result.json`)]).toEqual([...f.receipt]);
    } finally { f.dispose(); }
  });

  it.each(["owned", "selected"] as const)("keeps an in-place import edit when %s cleanup is reading the terminal", async authorization => {
    const f = await fixture(), path = `${root}/intent.json`, edit = raw({ changed: true });
    try {
      const lease = await f.prepare(authorization);
      let terminalReads = 0, edited = false;
      f.state.beforeSourceRead = name => {
        if (name !== terminalPath || ++terminalReads !== (authorization === "owned" ? 4 : 2)) return;
        const existing = f.lookup(path);
        f.write(path, edit);
        edited = f.lookup(path) === existing;
        f.emit("modify", existing);
      };
      const result = await lease.retire(f.operation);
      expect(edited).toBe(true);
      expect(f.calls.filter(call => call.method === "retire-file")).toHaveLength(0);
      expect(result.ok).toBe(false);
      expect([...f.read(path)]).toEqual([...edit]);
      expect([...f.read(`${root}/result.json`)]).toEqual([...f.receipt]);
      expect(f.exists(terminalPath)).toBe(true);
      expect(f.listenerCount()).toBe(0);
    } finally { f.dispose(); }
  });

  it("never retries a deletion that completed then threw", async () => {
    const f = await fixture();
    try {
      const lease = await f.prepare();
      f.state.afterFile = () => { throw Error("late host failure"); };
      expect((await lease.retire(f.operation)).ok).toBe(false);
      expect(f.exists(`${root}/intent.json`)).toBe(false);
      expect(value(await inspectAssetImportResponsibility(f.adapter, root, context())).pending).toBe(false);
      expect((await lease.retire(context())).ok).toBe(false);
      expect(f.calls.filter(call => call.method === "retire-file")).toHaveLength(1);
    } finally { f.dispose(); }
  });

  it("does not delete original records before terminal create/independent readback succeeds", async () => {
    const f = await fixture();
    try {
      const create = f.host.createBinary;
      f.host.createBinary = async (path, bytes) => { const created = await create(path, bytes); if (path === terminalPath) throw Error("terminal late error"); return created; };
      expect((await (await f.prepare()).retire(f.operation)).ok).toBe(false);
      expect(f.calls.filter(call => call.method === "retire-file")).toHaveLength(0);
      expect([...f.read(`${root}/intent.json`)]).toEqual([...f.intent]);
      expect(value(await inspectAssetImportResponsibility(f.adapter, root, context())).pending).toBe(false);
    } finally { f.dispose(); }
  });

  it("keeps a real pending operation and never grants it a cleanup lease", async () => {
    const f = await fixture();
    try {
      f.removeFile(`${root}/result.json`);
      expect((await readCompletedAssetImportArtifacts(f.adapter, root, context())).ok).toBe(false);
      expect(value(await inspectAssetImportResponsibility(f.adapter, root, context())).pending).toBe(true);
      expect(f.calls.filter(call => call.method === "retire-file")).toHaveLength(0);
    } finally { f.dispose(); }
  });

  it("keeps known completion when a cleanup terminal is damaged but the original pair remains", async () => {
    const f = await fixture();
    try {
      f.write(terminalPath, raw({ invalid: true }));
      expect((await readCompletedAssetImportArtifacts(f.adapter, root, context())).ok).toBe(false);
      expect(value(await inspectAssetImportResponsibility(f.adapter, root, context())).pending).toBe(false);
      expect(f.calls.filter(call => call.method === "retire-file")).toHaveLength(0);
    } finally { f.dispose(); }
  });

  it("reports only the surviving fingerprint when a valid terminal covers an already removed intent", async () => {
    const f = await fixture();
    try {
      f.write(terminalPath, f.observed.terminalRaw!);
      const candidate = `${root}/candidate`;
      value(await f.adapter.removeEmptyTemporaryDirectory(candidate, f.operation));
      f.reconcileDirectoryIndex(candidate);
      f.removeFile(`${root}/intent.json`);
      const observation = value(await readCompletedAssetImportArtifacts(f.adapter, root, context()));
      expect(observation.files).toEqual(f.observed.files.filter(file => file.path === `${root}/result.json`));
      expect(Array.from(observation.terminalRaw!)).toEqual(Array.from(f.observed.terminalRaw!));
      expect(value(await inspectAssetImportResponsibility(f.adapter, root, context())).pending).toBe(false);
      expect(f.calls.filter(call => call.method === "retire-file")).toHaveLength(0);
    } finally { f.dispose(); }
  });

  it("rejects an unreachable cleanup suffix and never classifies it as completed", async () => {
    const f = await fixture();
    try {
      f.write(terminalPath, f.observed.terminalRaw!); f.removeFile(`${root}/result.json`);
      expect((await readCompletedAssetImportArtifacts(f.adapter, root, context())).ok).toBe(false);
      expect((await inspectAssetImportResponsibility(f.adapter, root, context())).ok).toBe(false);
    } finally { f.dispose(); }
  });

  it("never loads Node in a mobile-shaped SDK failure", async () => {
    const f = await fixture(true, false);
    try {
      expect((await (await f.prepare()).retire(f.operation)).ok).toBe(false);
      expect(f.state.moduleLoads).toEqual([]);
      expect(f.calls.filter(call => call.method === "retire-file")).toHaveLength(0);
      expect(f.exists(`${root}/candidate`)).toBe(true);
    } finally { f.dispose(); }
  });
});
