// @ts-ignore Isolated Node fixture; product does not have Node ambient types.
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
// @ts-ignore Isolated Node fixture.
import { tmpdir } from "node:os";
// @ts-ignore Isolated Node fixture.
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readPluginConfiguration } from "../src/plugin-configuration";

const directory = ".custom-config/plugins/manual-install";
const file = `${directory}/data.json`;
let root: string;
beforeEach(async () => {
  const job = (globalThis as any).process?.env?.CLAUDE_JOB_DIR;
  const temporary = job ? join(job, "tmp") : tmpdir();
  if (job) await mkdir(temporary, { recursive: true });
  root = await mkdtemp(join(temporary, "ob-ebook-plugin-configuration-"));
  await mkdir(join(root, directory), { recursive: true });
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const adapter = () => ({
  read: vi.fn((path: string) => readFile(join(root, path), "utf8")),
  list: vi.fn(async (path: string) => {
    const entries: { name: string; isDirectory(): boolean }[] = await readdir(join(root, path), { withFileTypes: true });
    return {
      files: entries.filter(entry => !entry.isDirectory()).map(entry => `${path}/${entry.name}`),
      folders: entries.filter(entry => entry.isDirectory()).map(entry => `${path}/${entry.name}`),
    };
  }),
});

describe("physical plugin configuration", () => {
  it("differentiates absence from an existing directory at exactly the configuration path", async () => {
    const host = adapter();
    await writeFile(join(root, directory, "manifest.json"), "{}");
    await expect(readPluginConfiguration(host, directory)).resolves.toBeNull();
    expect(host.list).toHaveBeenCalledExactlyOnceWith(directory);
    await mkdir(join(root, file));
    await expect(readPluginConfiguration(host, directory)).rejects.toMatchObject({ kind: "unreadable" });
  });

  it.each(["", '{"settings":', "null", "[]", "false"])("never takes malformed file contents %j as absent configuration", async raw => {
    const host = adapter();
    await writeFile(join(root, file), raw);
    await expect(readPluginConfiguration(host, directory)).rejects.toMatchObject({ kind: "invalid" });
    expect(host.list).not.toHaveBeenCalled();
    const repaired = { settings: { quoteTemplate: "引文 {text}" }, opaque: { a: [1, null] } };
    await writeFile(join(root, file), JSON.stringify(repaired));
    await expect(readPluginConfiguration(host, directory)).resolves.toEqual(repaired);
  });

  it("does not turn ambiguous adapter errors or an unreadable parent into absence", async () => {
    const host = adapter();
    const permission = Object.assign(new Error("permission denied"), { code: "EACCES" });
    host.read.mockRejectedValueOnce(permission);
    await expect(readPluginConfiguration(host, directory)).rejects.toMatchObject({ kind: "unreadable", cause: permission });
    expect(host.list).not.toHaveBeenCalled();
    await expect(readPluginConfiguration(host, `${directory}/missing-parent`)).rejects.toMatchObject({ kind: "unreadable" });
    host.read.mockRejectedValue(new Error("unstructured adapter error"));
    await expect(readPluginConfiguration(host, directory)).resolves.toBeNull();
    await writeFile(join(root, directory, "DATA.JSON"), "{}");
    await expect(readPluginConfiguration(host, directory)).rejects.toMatchObject({ kind: "unreadable" });
  });

  it.each([undefined, "../plugin", "/absolute/plugin"])("will not guess a missing or invalid installation path (%j)", async path => {
    const host = adapter();
    await expect(readPluginConfiguration(host, path)).rejects.toMatchObject({ kind: "unreadable" });
    expect(host.read).not.toHaveBeenCalled();
    expect(host.list).not.toHaveBeenCalled();
  });
});
