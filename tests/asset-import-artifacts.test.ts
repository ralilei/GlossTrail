import { describe, expect, it } from "vitest";
import { createDomainError, type OperationContext, type Result } from "../src/data/contracts";
import { createAssetImportArtifacts } from "../src/data/workspace-artifacts-asset-import";
import { V3_ARTIFACTS, V3_ROOT } from "../src/data/v3-paths";
import { G3MemoryVault } from "./helpers/g3-memory-vault";

const id = "00000000-0000-0000-0000-000000000001", bookId = "fixed-book";
const legacy = `ob-ebook-asset-import-${id}`, root = `${V3_ARTIFACTS}/${legacy}`;
const book = `${V3_ROOT}/workspace/books/${bookId}.json`, state = `${V3_ROOT}/workspace/states/${bookId}.json`;
const context = (): OperationContext => ({ operationId: crypto.randomUUID(), bookId, generation: 0, signal: new AbortController().signal });
const output = [{ role: "state", targetPath: state }, { role: "book", targetPath: book }] as const;
const bytes = new Uint8Array([4, 2]);
const value = <T>(result: Result<T>): T => { if (!result.ok) throw Error(result.error.message); return result.value; };
const writes = (vault: G3MemoryVault) => vault.calls.filter(call => ["mkdir", "create", "rename", "delete"].includes(call.method));
function fixture() {
  const vault = new G3MemoryVault();
  for (const dir of [V3_ROOT, `${V3_ROOT}/workspace`, `${V3_ROOT}/workspace/books`, `${V3_ROOT}/workspace/states`, V3_ARTIFACTS]) vault.dirs.add(dir);
  return { vault, manager: createAssetImportArtifacts(vault) };
}

describe("P1 workspace artifact transport", () => {
  it("does not open foreign workspace roots or retarget one book's fixed role to another book", async () => {
    const { vault, manager } = fixture(), ctx = context();
    const foreign = `OtherVault/workspace/artifacts/${legacy}`;
    expect(manager.openRead(foreign, ctx)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await manager.prepareRetirementPreview({ root: foreign, files: [] }, ctx)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await manager.openNew(id, [output[0], { role: "book", targetPath: `${V3_ROOT}/workspace/books/foreign-book.json` }], ctx)).toMatchObject({ ok: false });
    expect(vault.calls).toEqual([]);
    const legacyRead = value(manager.openRead(legacy, ctx));
    expect(legacyRead.path("intent")).toBe(`${legacy}/intent.json`);
    expect(await legacyRead.read("terminal", ctx)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect("transfer" in legacyRead).toBe(false);
    expect(vault.calls).toEqual([]);
  });

  it("does not turn an unregistered candidate into an active transfer or let a role skip the verified prefix", async () => {
    const { vault, manager } = fixture(), ctx = context();
    const active = value(await manager.openNew(id, output, ctx));
    value(await active.initialize(bytes));
    value(await active.ensureCandidate());
    vault.files.set(`${root}/candidate/state.json`, bytes.slice());
    expect(await active.transfer("state")).toMatchObject({ ok: false });
    expect(await active.createCandidate("book", bytes)).toMatchObject({ ok: false });
    expect(vault.files.get(`${root}/candidate/state.json`)).toEqual(bytes);
    expect(writes(vault).map(call => call.method)).toEqual(["mkdir", "create", "mkdir"]);
    // It is not a resumable handle: a failed create must not adopt the already present file.
    expect(await active.createCandidate("state", bytes)).toMatchObject({ ok: false });
    expect(await active.transfer("state")).toMatchObject({ ok: false });
    active.release();
    expect(await active.createCandidate("book", bytes)).toMatchObject({ ok: false });
    expect(vault.files.has(state)).toBe(false);
    expect(vault.files.has(book)).toBe(false);
  });

  it("rejects a staged EPUB changed at the end of a subarray before it can be published", async () => {
    const { vault, manager } = fixture();
    const targetPath = `${V3_ROOT}/library/portable.epub`;
    vault.dirs.add(`${V3_ROOT}/library`);
    const active = value(await manager.openNew(id, [{ role: "source", targetPath }, ...output], context()));
    value(await active.initialize(bytes));
    value(await active.ensureCandidate());
    const source = new Uint8Array(65_539).subarray(1, -2);
    source[source.length - 1] = 17;
    vault.hook = (call, phase) => {
      if (phase === "after" && call.method === "create" && call.path === `${root}/candidate/source.epub`) {
        vault.files.get(call.path)![source.length - 1] = 18;
      }
    };
    expect(await active.createCandidate("source", source)).toMatchObject({
      ok: false, error: { code: "conflict", message: "Asset candidate readback failed" },
    });
    expect(await active.transfer("source")).toMatchObject({ ok: false });
    expect(vault.files.has(targetPath)).toBe(false);
    expect(source[source.length - 1]).toBe(17);
    active.release();
  });

  it("lets exact result metadata settle after Stop without consuming cleanup authority", async () => {
    const { vault, manager } = fixture(), stop = new AbortController();
    const ctx = { ...context(), signal: stop.signal };
    const active = value(await manager.openNew(id, output, ctx));
    value(await active.initialize(bytes));
    value(await active.ensureCandidate());
    value(await active.createCandidate("state", bytes));
    value(await active.createCandidate("book", bytes));
    value(await active.transfer("state"));
    value(await active.transfer("book"));
    // An untyped caller cannot poison the completed prefix by passing no successor.
    expect(await active.transfer(undefined as never)).toMatchObject({ ok: false, error: { code: "conflict" } });
    const metadata = new Uint8Array([8, 5]);
    const path = `${root}/result.json`;
    vault.hook = (call, phase) => {
      if (phase === "after" && call.method === "create" && call.path === path) {
        return createDomainError("failed", { message: "metadata was written before transport failed" });
      }
    };
    stop.abort();
    const verification = { ...ctx, signal: new AbortController().signal };
    let cleanupObservations = 0;
    const observe = async () => { cleanupObservations++; throw Error("cancelled cleanup must not inspect completion"); };
    expect(await active.settlePublished(metadata, observe, verification)).toEqual({
      confirmed: true, cleanup: { root, status: "retained", reason: "P1 process cleanup remains unconfirmed" },
    });
    expect(vault.files.get(path)).toEqual(metadata);
    expect(await active.settlePublished(metadata, observe, verification)).toEqual({ confirmed: false, cleanup: undefined });
    expect(cleanupObservations).toBe(0);
    expect(writes(vault).filter((call) => call.method === "create" && call.path === path)).toHaveLength(1);
  });

  it("uses the captured role targets and cannot settle or dispatch a successor after a late active move error", async () => {
    const { vault, manager } = fixture(), ctx = context();
    const mutable = output.map(item => ({ role: item.role, targetPath: String(item.targetPath) }));
    const active = value(await manager.openNew(id, mutable, ctx));
    mutable[0]!.targetPath = `${V3_ROOT}/workspace/states/foreign-book.json`;
    value(await active.initialize(bytes));
    value(await active.ensureCandidate());
    value(await active.createCandidate("state", bytes));
    value(await active.createCandidate("book", bytes));
    vault.hook = (call, phase) => {
      if (phase === "after" && call.method === "rename") return createDomainError("failed", { message: "late SDK move" });
    };
    expect(await active.transfer("state")).toMatchObject({ ok: false, error: { code: "failed" } });
    expect(vault.files.get(state)).toEqual(bytes);
    expect(await active.transfer("book")).toMatchObject({ ok: false });
    expect(await active.settleUnpublished(bytes, ctx)).toBe(false);
    expect(await active.settlePublished(bytes, () => { throw Error("completion must not be observed"); }, ctx)).toEqual({ confirmed: false, cleanup: undefined });
    expect(writes(vault).filter(call => call.method === "rename")).toHaveLength(1);
    expect(vault.files.has(book)).toBe(false);
    expect(vault.files.get(`${root}/candidate/book.json`)).toEqual(bytes);
    expect(vault.files.get(`${root}/intent.json`)).toEqual(bytes);
    expect(vault.files.has(`${root}/result.json`)).toBe(false);
  });
});
