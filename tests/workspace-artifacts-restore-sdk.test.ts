import { describe, expect, it } from "vitest";
import { retirementDiskVault } from "./helpers/retirement-disk-vault";
import { V3_ARTIFACTS } from "../src/data/v3-paths";
import { freezeWorkingCopyEvidence } from "../src/data/working-copy-retirement";
import { decodeRestoreCleanupTerminal, encodeRestoreCleanupTerminal, matchesRestoreCleanupSuffix, restoreCleanupPath } from "../src/data/restore-cleanup";
import { settleSelectedRestoreArtifacts } from "../src/data/workspace-artifacts-restore";
import { createDomainError, errorResult, okResult } from "../src/data/contracts";
import { sha256Hex } from "../src/data/source-bytes";
import type { VaultAdapter } from "../src/data/adapter-contracts";

const root = `${V3_ARTIFACTS}/ob-ebook-restore-activation-4edb25ad-b59b-4266-91e9-a8077ca2c3e3`;
const files = ["activation.json", "settled.json"], terminalName = "cleanup-complete.json";

it.each([
  { label: "legacy", selectedRoot: root.split("/").at(-1)!, otherRoot: root, count: 2 },
  { label: "internal", selectedRoot: root, otherRoot: root.split("/").at(-1)!, count: 4 },
])("binds the $label restore terminal to the exact physical root and deletion suffix", ({ selectedRoot, otherRoot, count }) => {
  const included = ["backup-manifest.json", "marker.json", "activation.json", "settled.json"].slice(-count);
  const fingerprint = included.map((name, index) => ({ path: `${selectedRoot}/${name}`, byteSize: index, sha256: "f".repeat(64) }));
  const bytes = encodeRestoreCleanupTerminal(selectedRoot, fingerprint);
  const expected = { kind: "restore-cleanup-complete", version: 1, activationId: "4edb25ad-b59b-4266-91e9-a8077ca2c3e3", files: fingerprint };
  expect(restoreCleanupPath(selectedRoot)).toBe(`${selectedRoot}/cleanup-complete.json`);
  expect(new TextDecoder().decode(bytes)).toBe(JSON.stringify(expected));
  expect(decodeRestoreCleanupTerminal(bytes, selectedRoot)).toEqual(expected);
  expect(decodeRestoreCleanupTerminal(bytes, otherRoot)).toBeUndefined();
  expect(decodeRestoreCleanupTerminal(encodeRestoreCleanupTerminal(selectedRoot, [...fingerprint].reverse()), selectedRoot)).toBeUndefined();
  const terminal = decodeRestoreCleanupTerminal(bytes, selectedRoot)!;
  for (let removed = 0; removed <= fingerprint.length; removed += 1) {
    expect(matchesRestoreCleanupSuffix(terminal, fingerprint.slice(removed))).toBe(true);
  }
  expect(matchesRestoreCleanupSuffix(terminal, [fingerprint[0]])).toBe(false);
});

describe("restore cleanup SDK dispatch on disposable disk", () => {
  it.each(["existing terminal", "new terminal", "pending second file", "new marker"] as const)(
    "keeps edited restore evidence through the final asynchronous check (%s)", async scenario => {
      const f = retirementDiskVault({ desktopApp: true, observedRm: true });
      try {
        f.mkdir(root);
        const ctx = { operationId: "cleanup", generation: 1, signal: new AbortController().signal };
        const members = await Promise.all(files.map(async (name, i) => {
          const path = `${root}/${name}`, bytes = Uint8Array.of(i + 1);
          f.write(path, bytes); return freezeWorkingCopyEvidence(path, bytes);
        }));
        const terminalPath = `${root}/${terminalName}`, terminalRaw = encodeRestoreCleanupTerminal(root, members);
        if (scenario === "existing terminal") f.write(terminalPath, terminalRaw);
        const witness = await f.adapter.captureRestoreCleanupSelection(root, ctx);
        if (!witness.ok) throw new Error(witness.error.code);
        const attackAfterFirst = scenario === "pending second file";
        const target = members[attackAfterFirst ? 1 : 0]!.path, original = f.lookup(target);
        const other = Uint8Array.of(77, 78, 79);
        let settledReads = 0, changed = false;
        f.state.beforeSourceRead = path => {
          if (changed) return;
          if (attackAfterFirst) {
            if (path !== terminalPath || f.exists(members[0]!.path)) return;
          } else if (path !== members[1]!.path || ++settledReads !== 3) return;
          changed = true;
          if (scenario === "new marker") {
            const marker = "ob-ebook/workspace/workspace.json";
            f.write(marker, other); f.emit("create", f.lookup(marker));
          } else {
            f.write(target, other);
            expect(f.lookup(target)).toBe(original);
            f.emit("modify", original);
          }
        };
        const result = await f.adapter.removeCompletedRestoreArtifacts(
          { root, files: members, terminalRaw, authorization: "selected" }, ctx, witness.value.current,
        );
        expect(changed).toBe(true);
        expect(f.calls.filter(c => c.method === "retire-file").map(c => c.path)).toEqual(attackAfterFirst ? [members[0]!.path] : []);
        expect(result.ok).toBe(false);
        expect([...f.read(target)]).toEqual(scenario === "new marker" ? [1] : [...other]);
        expect([...f.read(terminalPath)]).toEqual([...terminalRaw]);
        expect(f.listenerCount()).toBe(0);
      } finally { f.dispose(); }
    },
  );
  it.each(["terminal", "delete"] as const)("does not dispatch %s after Stop wins the inspection-return microtask", async target => {
    const f = retirementDiskVault({ desktopApp: true, observedRm: true });
    try {
      f.mkdir(root);
      const controller = new AbortController(), ctx = { operationId: "cleanup", generation: 1, signal: controller.signal };
      const members = await Promise.all(files.map(async (name, i) => {
        const path = `${root}/${name}`, bytes = Uint8Array.of(i + 1);
        f.write(path, bytes); return freezeWorkingCopyEvidence(path, bytes);
      }));
      const terminalPath = `${root}/${terminalName}`, terminalRaw = encodeRestoreCleanupTerminal(root, members);
      if (target === "delete") f.write(terminalPath, terminalRaw);
      const lookup = f.host.getAbstractFileByPath.bind(f.host), expected = [root, ...members.map(m => m.path), ...(target === "delete" ? [terminalPath] : [])];
      let turn: string[] = [], reset = false, checks = 0, read = false;
      const readBinary = f.host.readBinary.bind(f.host);
      f.host.readBinary = async node => { const bytes = await readBinary(node); read = true; return bytes; };
      f.host.getAbstractFileByPath = path => {
        const node = lookup(path);
        if (!reset) { reset = true; queueMicrotask(() => { turn = []; reset = false; }); }
        turn = [...turn, path].slice(-expected.length);
        if (read && turn.length === expected.length && expected.every((v, i) => v === turn[i])
          && ++checks === (target === "terminal" ? 1 : 3)) queueMicrotask(() => controller.abort());
        return node;
      };
      const result = await f.adapter.removeCompletedRestoreArtifacts({ root, files: members, terminalRaw, authorization: "selected" }, ctx);
      expect(controller.signal.aborted).toBe(true); expect(result).toMatchObject({ ok: false });
      for (const [i, member] of members.entries()) expect([...f.read(member.path)]).toEqual([i + 1]);
      expect(f.exists(terminalPath)).toBe(target === "delete");
      expect(f.calls.filter(c => c.method === "retire-file" || c.method === "trash")).toEqual([]);
    } finally { f.dispose(); }
  });
});

it("observes an absent legacy empty root before queued cancellation when neither removal capability exists", async () => {
  const legacyRoot = "ob-ebook-empty-4edb25ad-b59b-4266-91e9-a8077ca2c3e3";
  const controller = new AbortController();
  const context = { operationId: "settlement", generation: 1, signal: new AbortController().signal };
  const retirement = { ...context, signal: controller.signal };
  const intent = Uint8Array.of(1, 2, 3);
  const receipt = Uint8Array.from(new TextEncoder().encode(JSON.stringify({
    kind: "restore-activation-settled", version: 1, intentSha256: await sha256Hex(intent),
  })));

  const calls: boolean[] = [];
  const vault: Pick<VaultAdapter, "read" | "exists" | "removeEmptyTemporaryDirectory"> = {
    async read(path, ctx) {
      expect([`${root}/activation.json`, `${root}/settled.json`]).toContain(path);
      return okResult(ctx.operationId, path === `${root}/activation.json` ? intent : receipt);
    },
    async exists(path, ctx) {
      if (path === `${root}/settled.json`) return okResult(ctx.operationId, true);
      expect(path).toBe(legacyRoot);
      expect(ctx).toBe(retirement);
      calls.push(ctx.signal.aborted);
      return ctx.signal.aborted ? errorResult(ctx.operationId, createDomainError("cancelled")) : okResult(ctx.operationId, false);
    },
    get removeEmptyTemporaryDirectory() {
      queueMicrotask(() => controller.abort());
      return undefined;
    },
  };
  const settled = await settleSelectedRestoreArtifacts(vault as VaultAdapter, root, intent,
    undefined, legacyRoot, context, retirement,
    async () => { throw new Error("no process cleanup authority"); },
    () => { throw new Error("receipt already confirmed"); });
  expect(controller.signal.aborted).toBe(true);
  expect(calls).toEqual([false]);
  expect(settled.retainedEmptyRoot).toBeUndefined();
});
