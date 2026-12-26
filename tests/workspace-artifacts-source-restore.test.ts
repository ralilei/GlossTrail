import type { Vault } from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import { okResult, type OperationContext } from "../src/data/contracts";
import { captureDesktopBookSourceRestoration, type DesktopBookSourceRestoreHost } from "../src/data/desktop-book-source-restore";
import { createWorkspacePaths } from "../src/data/v3-paths";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";

const paths = createWorkspacePaths();
const { V3_ROOT: root, V3_ARTIFACTS: artifacts, V3_MARKER: marker } = paths;
const book = `${root}/workspace/books/book-a.json`, library = `${root}/library`, target = `${library}/Original.epub`;
const uuid = "b292dcb0-779c-48c2-807b-acce03164770", basename = `ob-ebook-source-recovery-${uuid}`;
const candidate = `${artifacts}/${basename}.bin`, probe = `${artifacts}/${basename}-probe.bin`;
const workspaceMarker = Uint8Array.of(1, 2), canonicalBook = Uint8Array.of(3, 4, 5);
const expected = Uint8Array.of(0, 2, 10, 4, 253, 12), probeBytes = Uint8Array.of(255), different = Uint8Array.of(6, 5, 4, 3, 2, 1);
const foreign = [
  [`${basename}.bin`, expected], // Old Vault-root location, same name and bytes.
  [`${root}/workspace/${basename}-probe.bin`, probeBytes],
  [`.trash/${basename}.bin`, expected],
  [`${library}/Other.epub`, different],
] as const;
const neighbors = [
  [`${artifacts}/ob-ebook-source-recovery-0a008d82-1dea-4a36-b28e-5243417463e9.bin`, expected],
  [`${artifacts}/unrelated/keep.bin`, different],
] as const;
const disposers: (() => void)[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const dispose of disposers.splice(0)) dispose(); });

function fixture(withArtifacts = true, sourceCopy: "exclusive" | "overwrite" = "exclusive") {
  const f = retirementDiskVault({ sourceCopy });
  disposers.push(f.dispose);
  f.mkdir(`${root}/workspace/books`); f.mkdir(library); f.mkdir(".trash");
  f.write(book, canonicalBook); f.write(marker, workspaceMarker);
  const preserved: readonly (readonly [string, Uint8Array])[] = withArtifacts ? [...foreign, ...neighbors] : foreign;
  if (withArtifacts) f.mkdir(`${artifacts}/unrelated`);
  for (const [path, raw] of preserved) f.write(path, raw);
  const evidence = { desktopApp: true, FileSystemAdapter: f.fileSystemAdapter } as unknown as DesktopBookSourceRestoreHost;
  const capture = () => captureDesktopBookSourceRestoration(f.host as unknown as Vault, evidence, paths)!;
  vi.spyOn(crypto, "randomUUID").mockReturnValue(uuid);
  const controller = new AbortController();
  const context: OperationContext = { operationId: "source-restore-copy-disk", generation: 1, bookId: "book-a", signal: controller.signal };
  const input = { path: target, bytes: expected, verifyScope: async (context: OperationContext) => okResult(context.operationId, undefined), isCurrent: () => true };
  const baseline = f.measure();
  const delta = () => {
    const end = f.measure();
    return { directories: end.directories - baseline.directories, bytes: end.bytes - baseline.bytes, trashBytes: end.trashBytes - baseline.trashBytes };
  };
  const retirements = () => f.calls.filter(call => ["retire-file", "delete", "rmdir", "native-rmdir", "trash", "trash-local"].includes(call.method));
  const verifyPreserved = () => {
    for (const [path, bytes] of [...preserved, [book, canonicalBook] as const, [marker, workspaceMarker] as const]) expect(f.read(path)).toEqual(bytes);
    expect(f.localTrashEntries).toEqual([]); expect(f.listenerCount()).toBe(0);
  };
  return { ...f, capture, controller, context, input, delta, retirements, verifyPreserved };
}

const deletion = (path: string) => ({ method: "retire-file", path, recursive: false });

describe("compatibility restoration in a disposable physical Vault", () => {
  it.each([true, false])("releases only its own candidate and probe bytes without touching .trash (A existed: %s)", async withArtifacts => {
    const f = fixture(withArtifacts);
    await expect(f.capture()(f.input, f.context)).resolves.toMatchObject({ ok: true, value: { path: target, staging: "cleared" } });
    expect(f.read(target)).toEqual(expected);
    expect(f.exists(artifacts)).toBe(true); expect(f.exists(candidate)).toBe(false); expect(f.exists(probe)).toBe(false);
    expect(f.delta()).toEqual({ directories: withArtifacts ? 0 : 1, bytes: expected.length, trashBytes: 0 });
    expect(f.retirements()).toEqual([deletion(probe), deletion(candidate)]);
    expect(f.calls.filter(call => call.method === "mkdir")).toEqual(withArtifacts ? [] : [{ method: "mkdir", path: artifacts }]);
    f.verifyPreserved();
  });

  it("keeps the old mobile workspace at zero artifacts when refilling the original path", async () => {
    const f = fixture(false, "overwrite");
    const evidence = { desktopApp: false, CapacitorAdapter: f.fileSystemAdapter } as unknown as DesktopBookSourceRestoreHost;
    const place = captureDesktopBookSourceRestoration(f.host as unknown as Vault, evidence, paths)!;
    await expect(place(f.input, f.context)).resolves.toMatchObject({ ok: true, value: { path: target, staging: "cleared" } });
    expect(f.read(target)).toEqual(expected);
    expect(f.exists(artifacts)).toBe(false);
    expect(f.delta()).toEqual({ directories: 0, bytes: expected.length, trashBytes: 0 });
    expect(f.calls).toEqual([{ method: "create", path: target }]);
    expect(crypto.randomUUID).not.toHaveBeenCalled();
    f.verifyPreserved();
  });

  it("keeps the two private members when permanent deletion is unavailable, even though local trash exists", async () => {
    const f = fixture();
    Object.defineProperty(f.host, "delete", { value: undefined });
    await expect(f.capture()(f.input, f.context)).resolves.toMatchObject({ ok: true, value: { path: target, staging: "retained" } });
    expect(f.read(target)).toEqual(expected); expect(f.read(candidate)).toEqual(expected); expect(f.read(probe)).toEqual(probeBytes);
    expect(f.delta()).toEqual({ directories: 0, bytes: expected.length * 2 + probeBytes.length, trashBytes: 0 });
    expect(f.retirements()).toEqual([]);
    f.verifyPreserved();
  });

  it("preserves the actual residue when the exclusive-copy probe discovers an overwriting SDK", async () => {
    const f = fixture(true, "overwrite");
    await expect(f.capture()(f.input, f.context)).resolves.toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(f.exists(target)).toBe(false); expect(f.read(candidate)).toEqual(probeBytes); expect(f.read(probe)).toEqual(probeBytes);
    expect(f.delta()).toEqual({ directories: 0, bytes: probeBytes.length * 2, trashBytes: 0 });
    expect(f.retirements()).toEqual([]);
    f.verifyPreserved();
  });

  it.each(["candidate", "probe"] as const)("preserves a same-name same-byte %s replacement without a create event", async role => {
    const f = fixture(), path = role === "candidate" ? candidate : probe, bytes = role === "candidate" ? expected : probeBytes;
    let replacement: unknown;
    f.state.beforeSourceRead = checked => {
      if (checked === path && f.exists(target) && !replacement) replacement = f.replaceIdentity(path, bytes);
    };
    await expect(f.capture()(f.input, f.context)).resolves.toMatchObject({ ok: true, value: { path: target, staging: "retained" } });
    expect(replacement).toBeDefined(); expect(f.lookup(path)).toBe(replacement); expect(f.read(path)).toEqual(bytes);
    expect(f.read(target)).toEqual(expected);
    expect(f.delta()).toEqual({ directories: 0, bytes: expected.length + bytes.length, trashBytes: 0 });
    expect(f.retirements()).toEqual([deletion(role === "candidate" ? probe : candidate)]);
    f.verifyPreserved();
  });

  it("does not dispatch a second delete after Stop occurs after the first unlink", async () => {
    const f = fixture();
    f.state.afterFile = () => f.controller.abort();
    await expect(f.capture()(f.input, f.context)).resolves.toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.read(target)).toEqual(expected); expect(f.read(candidate)).toEqual(expected); expect(f.exists(probe)).toBe(false);
    expect(f.delta()).toEqual({ directories: 0, bytes: expected.length * 2, trashBytes: 0 });
    expect(f.retirements()).toEqual([deletion(probe)]);
    f.verifyPreserved();
  });

  it("rechecks exact canonical bytes after each retirement even when its indexed object did not change", async () => {
    const f = fixture();
    f.state.afterFile = () => f.write(target, different);
    await expect(f.capture()(f.input, f.context)).resolves.toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.read(target)).toEqual(different); expect(f.read(candidate)).toEqual(expected); expect(f.exists(probe)).toBe(false);
    expect(f.delta()).toEqual({ directories: 0, bytes: expected.length + different.length, trashBytes: 0 });
    expect(f.retirements()).toEqual([deletion(probe)]);
    f.verifyPreserved();
  });

  it.each(["lost reply", "same-byte reoccupation"] as const)("keeps the candidate after uncertain probe retirement: %s", async mode => {
    const f = fixture(), place = f.capture();
    f.state.afterFile = path => {
      if (path !== probe) throw new Error("unexpected second cleanup");
      if (mode === "lost reply") throw new Error("confirmation lost after unlink");
      f.write(probe, probeBytes);
    };
    await expect(place(f.input, f.context)).resolves.toMatchObject({ ok: true, value: { path: target, staging: "retained" } });
    await expect(place(f.input, { ...f.context, operationId: "second" })).resolves.toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(f.read(target)).toEqual(expected); expect(f.read(candidate)).toEqual(expected);
    expect(f.delta()).toEqual({ directories: 0, bytes: expected.length * 2 + (mode === "lost reply" ? 0 : probeBytes.length), trashBytes: 0 });
    expect(f.retirements()).toEqual([deletion(probe)]);
    f.verifyPreserved();
  });

  it("keeps the original stage and probe on lost formal copy acknowledgment and fences the target", async () => {
    const f = fixture();
    f.state.beforeCopy = path => {
      if (path !== target) return;
      f.write(target, f.read(candidate)); f.emit("create", f.lookup(target));
      throw new Error("copy reply lost after write");
    };
    await expect(f.capture()(f.input, f.context)).resolves.toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.read(target)).toEqual(expected); expect(f.read(candidate)).toEqual(expected); expect(f.read(probe)).toEqual(probeBytes);
    expect(f.delta()).toEqual({ directories: 0, bytes: expected.length * 2 + probeBytes.length, trashBytes: 0 });
    f.removeFile(target);
    await expect(f.capture()(f.input, { ...f.context, operationId: "retry" })).resolves.toMatchObject({ ok: false, error: { code: "partial" } });
    expect(f.exists(target)).toBe(false); expect(f.retirements()).toEqual([]);
    f.verifyPreserved();
  });
});
