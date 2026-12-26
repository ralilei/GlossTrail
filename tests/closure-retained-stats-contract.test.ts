import { expect, it, vi } from "vitest";
import type { VaultAdapter } from "../src/data/adapter-contracts";
import { okResult, type OperationContext } from "../src/data/contracts";
import { classifyReadingStatsArtifactMember, validateReadingStatsArtifactMember } from "../src/data/reading-stats-artifact";
import { verifyNoRetainedBookWork } from "../src/data/retained-book-work";

it("stops at an ambiguous Note slot before inspecting the next retained staging root", async () => {
  const first = "ob-ebook-staging-10000000-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
  const next = "ob-ebook-staging-20000000-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
  const noteDirectory = `${first}/notes`;
  const context: OperationContext = { operationId: "retained-observe", generation: 0, signal: new AbortController().signal };
  const folder = (path: string) => ({ kind: "folder" as const, path });
  const vault = {
    listJsonStagingRoots: vi.fn(async () => okResult(context.operationId, [folder(first), folder(next)])),
    list: vi.fn(async (path: string) => {
      if (path === first) return okResult(context.operationId, [folder(noteDirectory)]);
      if (path === noteDirectory) return okResult(context.operationId, [folder(`${noteDirectory}/previous.md`)]);
      throw new Error("the next root should not be touched");
    }),
    read: vi.fn(),
  };
  await expect(verifyNoRetainedBookWork(vault as unknown as VaultAdapter, ["selected-book"], context)).resolves.toMatchObject({
    ok: false, operationId: context.operationId, error: { code: "conflict", message: "A retained Note working-copy slot is ambiguous" },
  });
  expect(vault.list.mock.calls).toEqual([[first, context], [noteDirectory, context]]);
  expect(vault.read).not.toHaveBeenCalled();
});

it("preserves the fixed control name and rejects escaped duplicate statistics keys", () => {
  expect(classifyReadingStatsArtifactMember("shared/group.json")).toEqual({ kind: "control", group: "shared" });
  expect(classifyReadingStatsArtifactMember("shared/shared.json")).toBeUndefined();
  expect(classifyReadingStatsArtifactMember("AUTO-V1/epoch-3-lane.json")).toBeUndefined();
  const path = "auto-v1/epoch-3-lane.json";
  const raw = '{"format":"ob-ebook-stats-v1","workspaceId":"workspace-test","payload":{"groupId":"auto-v1","deviceId":"lane","sourceId":"source","epoch":3}}';
  const encoder = new TextEncoder();
  expect(validateReadingStatsArtifactMember(path, "workspace-test", encoder.encode(raw))).toBe(true);
  const duplicate = raw.replace('"epoch":3', '"epoch":2,"\\u0065poch":3');
  expect(validateReadingStatsArtifactMember(path, "workspace-test", encoder.encode(duplicate))).toBe(false);
});
