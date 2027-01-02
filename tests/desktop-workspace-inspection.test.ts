import { describe, expect, it, vi } from "vitest";
// @ts-ignore Isolated Node fixture; product does not have Node ambient types.
import * as fs from "node:fs/promises";
// @ts-ignore Isolated Node fixture.
import { constants } from "node:fs";
// @ts-ignore Isolated Node fixture.
import * as path from "node:path";
// @ts-ignore Isolated Node fixture.
import { tmpdir } from "node:os";
import { createDesktopWorkspaceInspection } from "../src/data/desktop-workspace-inspection";

const root = "Books/QA", marker = `${root}/workspace/workspace.json`, support = `${root}/workspace/artifacts`;
const activation = "ob-ebook-restore-activation-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const context = (signal = new AbortController().signal) => ({ operationId: "disk-inspection", generation: 0, signal });

async function fixture(run: (base: string, locate: (relative: string) => string, adapter: NonNullable<ReturnType<typeof createDesktopWorkspaceInspection>>, open: ReturnType<typeof vi.fn>) => Promise<void>) {
  // Prefer the job's isolated temp location; standalone test runs own a unique directory.
  const job = (globalThis as any).process?.env?.CLAUDE_JOB_DIR;
  const base = await fs.mkdtemp(path.join(job ? path.join(job, "tmp") : tmpdir(), "desktop-inspect-"));
  const locate = (relative: string) => path.resolve(base, relative);
  const open = vi.fn(fs.open), loads: string[] = [];
  const view = { require(module: string) {
    loads.push(module);
    if (module === "node:path") return path;
    if (module === "node:fs") return { constants, promises: { ...fs, open } };
    throw new Error("Unexpected fixture module");
  } } as unknown as Window;
  try {
    await fs.mkdir(locate(support), { recursive: true });
    const adapter = createDesktopWorkspaceInspection({ getBasePath: () => base, getFullPath: locate }, view, root);
    expect(adapter).toBeDefined();
    expect(loads).toEqual(["node:fs", "node:path"]);
    await run(base, locate, adapter!, open);
  } finally { await fs.rm(base, { recursive: true, force: true }); }
}

it("declines an incomplete desktop filesystem or path module before looking up the Vault", () => {
  const adapter = { getBasePath: vi.fn(), getFullPath: vi.fn() };
  for (const [native, paths] of [[undefined, path], [{ promises: fs }, path], [{ constants }, path],
    [{ constants, promises: { lstat: fs.lstat } }, path], [{ constants, promises: fs }, undefined]]) {
    const view = { require: (id: string) => id === "node:fs" ? native : paths } as unknown as Window;
    expect(createDesktopWorkspaceInspection(adapter, view, root)).toBeUndefined();
  }
  expect(adapter.getBasePath).not.toHaveBeenCalled();
  expect(adapter.getFullPath).not.toHaveBeenCalled();
});

describe.skipIf(!constants.O_NOFOLLOW || !constants.O_NONBLOCK)("selected desktop disk inspection", () => {
  it("sees only selected roles, rejects out-of-scope reads and cannot write", async () => fixture(async (_base, locate, adapter, open) => {
    const raw = new Uint8Array([1, 2, 3]);
    await fs.writeFile(locate(marker), raw);
    await fs.writeFile(locate("unrelated.md"), raw);
    await fs.mkdir(locate(activation));
    await fs.mkdir(locate(`${support}/${activation}`));
    await fs.symlink(locate("unrelated.md"), locate("unrelated-alias.md"));
    const operation = context(), duties = await adapter.listRestoreActivationRoots!(operation);
    expect(duties).toMatchObject({ ok: true, value: [{ path: activation, kind: "folder" }, { path: `${support}/${activation}`, kind: "folder" }] });
    for (const invalid of ["Books/Other/workspace/workspace.json", "Books/QA/../QA/workspace/workspace.json", "ob-ebook-staging-unrelated/workspace/books/x.json"]) {
      expect(await adapter.read(invalid, operation)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    }
    const aborted = new AbortController(); aborted.abort();
    expect(await adapter.read(marker, context(aborted.signal))).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(open).not.toHaveBeenCalled();
    expect(await adapter.write(marker, new Uint8Array([4]), operation)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await adapter.delete(marker, operation)).toMatchObject({ ok: false, error: { code: "security-rejected" } });
    expect(await adapter.read(marker, operation)).toMatchObject({ ok: true, value: raw });
    expect(open).toHaveBeenCalledExactlyOnceWith(locate(marker), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  }));

  it.each(["abort", "unlink"] as const)("closes the exact opened handle without reading bytes after %s", async cause => fixture(async (_base, locate, adapter, open) => {
    const payload = new Uint8Array([5, 6, 7]);
    await fs.writeFile(locate(marker), payload);
    const controller = new AbortController(), readFile = vi.fn(), close = vi.fn();
    open.mockImplementationOnce(async (full: string, flags: number) => {
      const handle = await fs.open(full, flags);
      close.mockImplementation(() => handle.close());
      readFile.mockImplementation(() => handle.readFile());
      if (cause === "abort") controller.abort();
      else {
        try { await fs.unlink(full); }
        catch (error) { await handle.close(); throw error; }
      }
      return { stat: handle.stat.bind(handle), readFile, close };
    });
    expect(await adapter.read(marker, context(controller.signal))).toMatchObject({ ok: false, error: { code: cause === "abort" ? "cancelled" : "failed" } });
    expect(open).toHaveBeenCalledExactlyOnceWith(locate(marker), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    expect(readFile).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    if (cause === "unlink") await fs.writeFile(locate(marker), payload);
    expect(await adapter.read(marker, context())).toMatchObject({ ok: true, value: payload });
  }));

  it("does not open symlinked ancestors, symlinked files, or hard-linked members", async () => fixture(async (_base, locate, adapter, open) => {
    const outside = locate("independent.json"); await fs.writeFile(outside, "private fixture");
    await fs.symlink(outside, locate(marker));
    const operation = context();
    expect(await adapter.read(marker, operation)).toMatchObject({ ok: false });
    expect(await adapter.list(`${root}/workspace`, operation)).toMatchObject({ ok: false });
    await fs.unlink(locate(marker)); await fs.link(outside, locate(marker));
    expect(await adapter.read(marker, operation)).toMatchObject({ ok: false });
    await fs.rename(locate(root), locate("other")); await fs.symlink(locate("other"), locate(root));
    expect(await adapter.exists(marker, operation)).toMatchObject({ ok: false });
    expect(await adapter.read(marker, operation)).toMatchObject({ ok: false });
    expect(open).not.toHaveBeenCalled();
  }));
});
