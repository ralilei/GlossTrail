// @ts-ignore Vitest runs on Node; this project does not include Node ambient types.
import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { captureRestoreNewRequest, previewRestoreNew, stageRestoreNew, verifyStagedRestoreNew } from "../src/data/backup-restore";
import { inspectBackupPackageContents, verifyBackupPackage } from "../src/data/backup-package";
import { createDomainError, EPUB_TEXT_NORMALIZATION, errorResult, okResult, validateEpubTextLocator, type LocatorResolution, type OperationContext, type Result } from "../src/data/contracts";
import type { BackupInventoryFile, BackupManifest, BackupProfile } from "../src/data/reader-data-contracts";
import type { PublicationService } from "../src/data/publication-contracts";
import { validateBookDocumentV3, type BookDocumentV3 } from "../src/data/v3-models";
import { EpubPublicationAdapter } from "../src/publication/epub-publication-adapter";
import { G3MemoryVault } from "./helpers/g3-memory-vault";
import type { BackupProgress } from "../src/data/backup-progress";
import { backupRootName, V3_ARTIFACTS } from "../src/data/v3-paths";

const backupId = "123e4567-e89b-12d3-a456-426614174090", restoreId = "123e4567-e89b-12d3-a456-426614174091";
const root = `ob-ebook-backup-${backupId}`, stage = `${V3_ARTIFACTS}/ob-ebook-staging-restore-${restoreId}`;
const bookId = "123e4567-e89b-12d3-a456-426614174000", timestamp = "2026-10-26T00:00:00.000Z";
const encoder = new TextEncoder(), decoder = new TextDecoder();
const raw = (value: unknown) => encoder.encode(JSON.stringify(value, null, 2));
const context = (signal = new AbortController().signal): OperationContext => ({ operationId: "restore-test", generation: 0, signal });
const hash = async (bytes: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(byte => byte.toString(16).padStart(2, "0")).join("");
function value<T>(result: Result<T>): T { if (!result.ok) throw new Error(JSON.stringify(result.error)); return result.value; }
const mutations = (vault: G3MemoryVault) => vault.calls.filter(call => ["mkdir", "create", "write", "rename", "delete", "cleanup"].includes(call.method));
const bootstrapParents = ["ob-ebook", "ob-ebook/workspace", V3_ARTIFACTS];
const snapshot = (vault: G3MemoryVault) => [...vault.files].map(([path, bytes]) => [path, [...bytes]]);
const locator = (start = 0, end = start) => ({ kind: "epub-text" as const, href: "OEBPS/chapter-1.xhtml", range: { unit: "utf16" as const, start, end },
  quote: { normalization: EPUB_TEXT_NORMALIZATION, exact: end === start ? "" : "Test", prefix: "", suffix: "" } });
function publication(resolve?: PublicationService["resolveSourceLocators"], inspect?: PublicationService["inspectBytes"]): PublicationService {
  return { ...(resolve ? { resolveSourceLocators: resolve } : {}), ...(inspect ? { inspectBytes: inspect } : {}),
    open: vi.fn(async () => { throw new Error("live open forbidden"); }), inspect: vi.fn(async () => { throw new Error("Vault inspection forbidden"); }) };
}
function typedLocator(value: unknown) { const checked = validateEpubTextLocator(value); if (!checked.ok) throw Error("invalid test locator"); return checked.value; }
const exact = () => publication(async (request, ctx) => okResult(ctx.operationId, request.locators.map(typedLocator).map(item => ({ status: "exact" as const,
  payload: { href: item.payload.href, start: item.payload.range.start, end: item.payload.range.end, sectionIndex: 0 } }))));

async function fixture(profile: BackupProfile = "full", positions = true, source = encoder.encode("Synthetic bytes: byte-only fake provider used explicitly")) {
  const vault = new G3MemoryVault(), manifest: BackupManifest = { format: "ob-ebook-backup", formatVersion: 1, backupId,
    createdAt: timestamp, workspaceId: "restore-workspace", profile, dataModel: "ob-ebook-v3", sourceIncluded: profile === "full", files: [] };
  vault.dirs.add(root);
  const put = (path: string, kind: BackupInventoryFile["kind"], bytes: Uint8Array) => {
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index++) vault.dirs.add(`${root}/${parts.slice(0, index).join("/")}`);
    vault.files.set(`${root}/${path}`, bytes.slice());
    if (!manifest.files.some(file => file.path === path)) manifest.files.push({ path, kind, bytes: 0, sha256: "0".repeat(64) });
  };
  const book: BookDocumentV3 = { kind: "ob-ebook-book", schemaVersion: 1, bookId, revision: 7,
    metadata: { title: "Same title", authors: ["作者"], format: "epub" },
    source: { path: "library/book.epub", sha256: await hash(source), byteSize: source.length }, note: { path: "notes/book.md", format: "reading-notes-v3" },
    annotations: positions ? [{ annotationId: "annotation-1", type: "highlight", color: "yellow", locator: locator(0, 4),
      sectionPath: ["Chapter"], excerpt: "Test", projectionState: "pending", createdAt: timestamp, updatedAt: timestamp }] : [],
    ...(positions ? { bookmarks: [{ bookmarkId: "bookmark-1", locator: locator(5), createdAt: timestamp }],
      tombstones: [{ annotationId: "deleted", status: "finalized", expectedEntryHash: `sha256:${"a".repeat(64)}`, createdAt: timestamp, finalizedAt: timestamp }] } : {}),
    createdAt: timestamp, updatedAt: timestamp };
  const validatedBook = validateBookDocumentV3(book);
  expect(validatedBook.ok, JSON.stringify(validatedBook.issues)).toBe(true);
  const bookPath = `workspace/books/${bookId}.json`, statePath = `workspace/states/${bookId}.json`;
  put(book.note.path, "note", encoder.encode(`---\r\nkind: ob-ebook-markdown-book-note\r\nschemaVersion: 1\r\nbookId: ${bookId}\r\n---\r\n\r\n# 自由区\r\n﻿é é [[link]]\r\nKeep exact original text.\r\n`));
  if (profile !== "knowledge") {
    put("workspace/workspace.json", "marker", raw({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3", schemaVersion: 1, workspaceId: manifest.workspaceId, createdAt: timestamp }));
    put(bookPath, "workspace", raw(book));
    put(statePath, "state", raw({ kind: "ob-ebook-reading-state", schemaVersion: 1, bookId, revision: 8,
      ...(positions ? { resume: { locator: locator(9), progress: 0.2, updatedAt: timestamp, deviceId: "original-device" } } : {}) }));
  }
  if (profile === "full") put(book.source.path, "source", source);
  async function refresh() {
    for (const file of manifest.files) { const bytes = vault.files.get(`${root}/${file.path}`)!; file.bytes = bytes.length; file.sha256 = await hash(bytes); }
    // Deliberately retain noncanonical formatting and a trailing newline.
    vault.files.set(`${root}/backup-manifest.json`, encoder.encode(`\n${JSON.stringify(manifest, null, 3)}\r\n`));
  }
  await refresh();
  vault.dirs.add("ob-ebook"); vault.dirs.add("ob-ebook/notes");
  vault.files.set("ob-ebook/notes/user.md", encoder.encode("Existing live user data: never touch"));
  const request = async () => ({ root, manifestSha256: await hash(vault.files.get(`${root}/backup-manifest.json`)!) });
  const dependencies = (service: PublicationService | undefined = exact()) => ({ vault, publicationService: service, newRestoreId: () => restoreId });
  const run = async (service?: PublicationService, ctx = context()) => stageRestoreNew(dependencies(service), await request(), ctx);
  return { vault, manifest, book, bookPath, statePath, put, refresh, request, dependencies, run };
}

function freshStage(source: G3MemoryVault) {
  const fresh = new G3MemoryVault();
  for (const path of source.dirs) if (path === stage || path.startsWith(`${stage}/`)) fresh.dirs.add(path);
  for (const [path, bytes] of source.files) if (path.startsWith(`${stage}/`)) fresh.files.set(path, bytes.slice());
  return fresh;
}

describe("restore progress remains presentation-only", () => {
  it("previews and stages a readable timestamp-named package without touching active assets", async () => {
    const f = await fixture(), readableRoot = backupRootName(backupId, timestamp)!;
    for (const path of [...f.vault.dirs]) if (path === root || path.startsWith(`${root}/`)) {
      f.vault.dirs.delete(path); f.vault.dirs.add(path.replace(root, readableRoot));
    }
    for (const [path, bytes] of [...f.vault.files]) if (path.startsWith(`${root}/`)) {
      f.vault.files.delete(path); f.vault.files.set(path.replace(root, readableRoot), bytes.slice());
    }
    const active = [...f.vault.files.get("ob-ebook/notes/user.md")!];
    const preview = value(await previewRestoreNew(f.vault, readableRoot, context()));
    expect(await stageRestoreNew(f.dependencies(), { root: readableRoot, manifestSha256: preview.manifestSha256 }, context()))
      .toMatchObject({ ok: true, value: { root: stage, activated: false, manifest: f.manifest } });
    expect([...f.vault.files.get("ob-ebook/notes/user.md")!]).toEqual(active);
    expect(mutations(f.vault).every(call => bootstrapParents.includes(call.path) ? call.method === "mkdir"
      : call.path === stage || call.path.startsWith(`${stage}/`))).toBe(true);
    expect(mutations(f.vault).filter(call => bootstrapParents.includes(call.path)).map(call => call.path)).toEqual(["ob-ebook/workspace", V3_ARTIFACTS]);
  });

  it("reports exact sequential copy and per-book locator counts and isolates observer failures", async () => {
    const f = await fixture(), progress: BackupProgress[] = [], frozen: boolean[] = [], ctx = context();
    const onProgress = (item: BackupProgress) => {
      progress.push({ ...item }); frozen.push(Object.isFrozen(item)); throw new Error("UI observer failed");
    };
    expect(await previewRestoreNew(f.vault, root, ctx, onProgress)).toMatchObject({ ok: true });
    progress.length = 0;
    const staged = value(await stageRestoreNew({ ...f.dependencies(), onProgress }, await f.request(), ctx));
    expect(staged).toMatchObject({ activated: false, identityPolicy: "pending", root: stage });
    expect(staged.activationBlockers).toContain("awaiting-explicit-activation");
    const copies = progress.filter(item => item.phase === "copying"), total = f.manifest.files.length;
    expect(copies.map(item => item.completed)).toEqual(Array.from({ length: total + 1 }, (_, i) => i));
    expect(copies.at(-1)).toMatchObject({ total, completed: total, bytes: f.manifest.files.reduce((sum, file) => sum + file.bytes, 0) });
    expect(progress.filter(item => item.phase === "locators").map(item => item.completed)).toEqual([0, 1]);
    expect(progress.some(item => item.phase === "settling")).toBe(true);
    expect(frozen.every(Boolean)).toBe(true);
    expect(progress.every(item => Object.keys(item).every(key => ["phase", "completed", "total", "bytes", "totalBytes"].includes(key)))).toBe(true);
    const fresh = freshStage(f.vault);
    expect(await verifyStagedRestoreNew({ vault: fresh, publicationService: exact(), onProgress }, stage, context()))
      .toMatchObject({ ok: true, value: { activated: false, identityPolicy: "pending", manifestSha256: staged.manifestSha256 } });
  });

  it.each(["abort", "error", "throw"])("progress does not cancel or replay post-dispatch settlement after %s", async mode => {
    const f = await fixture(), controller = new AbortController(), progress: BackupProgress[] = [];
    f.vault.hook = (call, phase) => {
      if (call.method !== "create" || call.path !== `${stage}/backup-manifest.json` || phase !== "after") return;
      if (mode === "abort") controller.abort();
      else if (mode === "throw") throw new Error("committed dispatch threw");
      else return createDomainError("failed");
    };
    const result = await stageRestoreNew({ ...f.dependencies(), onProgress: item => { progress.push({ ...item }); throw Error("UI failed"); } },
      await f.request(), { ...context(), signal: controller.signal });
    expect(result).toMatchObject({ ok: true, value: { activated: false } });
    expect(progress.some(item => item.phase === "locators")).toBe(true);
    expect(f.vault.calls.filter(call => call.method === "create" && call.path === `${stage}/backup-manifest.json`)).toHaveLength(1);
    expect(f.vault.calls.filter(call => call.method === "read" && call.path.startsWith(`${stage}/`)).at(-1)?.context.signal.aborted).toBe(false);
  });

  it("does not mark a cancelled member readback as copied or publish an incomplete stage", async () => {
    const f = await fixture(), controller = new AbortController(), progress: BackupProgress[] = [];
    f.vault.hook = (call, phase) => {
      if (call.method === "create" && call.path.startsWith(`${stage}/`) && phase === "after") controller.abort();
    };
    expect(await stageRestoreNew({ ...f.dependencies(), onProgress: item => progress.push({ ...item }) }, await f.request(),
      { ...context(), signal: controller.signal })).toMatchObject({ ok: false, error: { code: "partial" } });
    expect(progress.filter(item => item.phase === "copying").map(item => item.completed)).toEqual([0]);
    expect(progress.some(item => item.phase === "settling")).toBe(false);
    expect(f.vault.files.has(`${stage}/backup-manifest.json`)).toBe(false);
  });
});

describe("restore-new boundary and preview", () => {
  it("captures only exact descriptor DTOs without executing getters or retaining caller references", () => {
    const request = { root, manifestSha256: "a".repeat(64) }, getter = vi.fn(() => root);
    const captured = captureRestoreNewRequest(request)!;
    request.root = "ob-ebook"; expect(captured.root).toBe(root);
    const good = { root, manifestSha256: "a".repeat(64) };
    for (const bad of [null, [], {}, Object.create(good), { ...good, extra: true }, { ...good, [Symbol("extra")]: true },
      Object.defineProperty({ ...good }, "root", { enumerable: true, get: getter }),
      Object.defineProperty({ ...good }, "root", { enumerable: false, value: root }),
      { ...good, manifestSha256: "A".repeat(64) }, { ...good, root: stage }, { ...good, root: "ob-ebook" },
      { ...good, root: `${root}/notes` }, new Proxy({}, { ownKeys() { throw Error("reflection failed"); } })]) expect(captureRestoreNewRequest(bad)).toBeUndefined();
    expect(getter).not.toHaveBeenCalled();
  });
  it.each(["knowledge", "workspace", "full"] as const)("fresh %s preview is package-only and does not promise activation", async profile => {
    const f = await fixture(profile), before = snapshot(f.vault), report = value(await previewRestoreNew(f.vault, root, context()));
    expect(report).toMatchObject({ kind: "restore-preview", canStage: profile !== "knowledge", targetRoot: "ob-ebook", manifest: f.manifest });
    expect(report.blockers.length).toBe(profile === "knowledge" ? 1 : 0);
    expect(snapshot(f.vault)).toEqual(before); expect(mutations(f.vault)).toHaveLength(0);
    expect(f.vault.calls.every(call => call.path === root || call.path.startsWith(`${root}/`))).toBe(true);
    f.vault.files.set(`${root}/${f.book.note.path}`, encoder.encode("changed"));
    expect((await previewRestoreNew(f.vault, root, context())).ok).toBe(false);
  });
  it("rejects invalid, scoped and aborted contexts before any I/O", async () => {
    const f = await fixture(), request = await f.request(), controller = new AbortController(); controller.abort();
    for (const ctx of [{ ...context(), generation: -1 }, { ...context(), bookId }, context(controller.signal)]) {
      expect((await previewRestoreNew(f.vault, root, ctx)).ok).toBe(false);
      expect((await stageRestoreNew(f.dependencies(), request, ctx)).ok).toBe(false);
      expect((await verifyStagedRestoreNew(f.dependencies(), stage, ctx)).ok).toBe(false);
    }
    expect(f.vault.calls).toHaveLength(0);
  });
  it.each(["invalid", "stale", "knowledge", "unknown", "injected-manifest"])("%s confirmation rejects with zero writes", async mode => {
    const f = await fixture(mode === "knowledge" ? "knowledge" : "full"), request = await f.request();
    if (mode === "invalid") request.root = "ob-ebook";
    if (mode === "stale") { f.manifest.createdAt = "2026-10-26T01:00:00.000Z"; await f.refresh(); }
    if (mode === "unknown") f.vault.files.set(`${root}/notes/injected.md`, encoder.encode("unknown"));
    if (mode === "injected-manifest") { f.manifest.files[0].path = "../escape.md"; f.vault.files.set(`${root}/backup-manifest.json`, raw(f.manifest)); }
    const before = snapshot(f.vault);
    expect((await stageRestoreNew(f.dependencies(), request, context())).ok).toBe(false);
    expect(mutations(f.vault)).toHaveLength(0); expect(snapshot(f.vault)).toEqual(before);
  });
});

describe("create-only restore staging and independent proof", () => {
  it.each(["workspace", "full"] as const)("stages %s exact original bytes, pending/tombstone/IDs intact and manifest LAST", async profile => {
    const f = await fixture(profile), before = snapshot(f.vault), report = value(await f.run());
    expect(report).toMatchObject({ kind: "restore-staged", root: stage, activated: false, identityPolicy: "pending", manifest: f.manifest });
    expect(report.activationBlockers).toContain("awaiting-explicit-activation");
    expect(report.locatorChecks).toHaveLength(4);
    expect(report.locatorChecks.every(item => item.status === (profile === "workspace" ? "source-missing" : "exact"))).toBe(true);
    if (profile === "workspace") expect(report.activationBlockers).toContain(`resume:${bookId}:source-missing`);
    for (const [path, bytes] of before) expect([...f.vault.files.get(path as string)!]).toEqual(bytes);
    for (const file of [...f.manifest.files, { path: "backup-manifest.json" }]) expect([...f.vault.files.get(`${stage}/${file.path}`)!]).toEqual([...f.vault.files.get(`${root}/${file.path}`)!]);
    expect(mutations(f.vault).every(call => ["mkdir", "create"].includes(call.method)
      && (bootstrapParents.includes(call.path) ? call.method === "mkdir" : call.path === stage || call.path.startsWith(`${stage}/`)))).toBe(true);
    expect(mutations(f.vault).at(-1)?.path).toBe(`${stage}/backup-manifest.json`);
    const fresh = freshStage(f.vault), independent = value(await verifyStagedRestoreNew({ vault: fresh, publicationService: exact() }, stage, context()));
    expect(independent.manifestSha256).toBe(report.manifestSha256); expect(independent.locatorChecks).toEqual(report.locatorChecks);
    expect(fresh.calls.every(call => ["read", "list"].includes(call.method) && (call.path === stage || call.path.startsWith(`${stage}/`)))).toBe(true);
    expect(fresh.files.has(`${root}/backup-manifest.json`)).toBe(false);
    // Neither backup API acquires restore-root authority through verifier reuse.
    fresh.calls.splice(0);
    expect((await verifyBackupPackage(fresh, stage, context())).ok).toBe(false);
    expect((await inspectBackupPackageContents(fresh, stage, f.manifest, context())).ok).toBe(false);
    expect(fresh.calls).toHaveLength(0);
  });
  it.each(["old-folder", "old-file", "late-folder", "late-file"])("preserves %s destination and never adopts or writes members", async mode => {
    const f = await fixture(), old = encoder.encode("old destination, leave intact");
    const occupy = () => { if (mode.endsWith("folder")) { f.vault.dirs.add(stage); f.vault.files.set(`${stage}/notes/old.md`, old); }
      else f.vault.files.set(stage, old); };
    if (mode.startsWith("old")) occupy();
    else f.vault.hook = (call, phase) => { if (phase === "before" && call.method === "mkdir" && call.path === stage) occupy(); };
    const result = await f.run();
    expect(result).toMatchObject({ ok: false, error: { code: mode.startsWith("late") ? "partial" : "conflict" } });
    expect(f.vault.files.get(mode.endsWith("folder") ? `${stage}/notes/old.md` : stage)).toEqual(old);
    expect(f.vault.calls.some(call => call.method === "create")).toBe(false);
    expect(f.vault.calls.filter(call => call.method === "mkdir")).toHaveLength(mode.startsWith("late") ? 3 : 0);
  });
  it.each(["bytes", "manifest", "unknown", "book-schema", "note-identity"])("independent verification rejects changed %s without writing", async mode => {
    const f = await fixture(); value(await f.run()); const fresh = freshStage(f.vault);
    if (mode === "bytes") fresh.files.get(`${stage}/${f.book.source.path}`)![0] ^= 1;
    if (mode === "manifest") fresh.files.set(`${stage}/backup-manifest.json`, raw({ ...f.manifest, formatVersion: 2 }));
    if (mode === "unknown") fresh.files.set(`${stage}/notes/unknown.md`, encoder.encode("injected"));
    if (["book-schema", "note-identity"].includes(mode)) {
      const path = mode === "book-schema" ? f.bookPath : f.book.note.path;
      const bytes = mode === "book-schema" ? raw({ ...f.book, schemaVersion: 999 }) : encoder.encode("---\nkind: untrusted\n---\n");
      fresh.files.set(`${stage}/${path}`, bytes);
      const manifest = structuredClone(f.manifest), file = manifest.files.find(item => item.path === path)!;
      file.bytes = bytes.length; file.sha256 = await hash(bytes); fresh.files.set(`${stage}/backup-manifest.json`, raw(manifest));
    }
    const before = snapshot(fresh);
    expect((await verifyStagedRestoreNew({ vault: fresh, publicationService: exact() }, stage, context())).ok).toBe(false);
    expect(mutations(fresh)).toHaveLength(0); expect(snapshot(fresh)).toEqual(before);
  });
  it("rejects all nonstage roots without I/O and snapshots context/request before yielding", async () => {
    const f = await fixture();
    for (const path of [root, "ob-ebook", `${stage}/notes`, `${stage}.old`, `../${stage}`, "ob-ebook-staging-restore-bad"]) expect((await verifyStagedRestoreNew(f.dependencies(), path, context())).ok).toBe(false);
    expect(f.vault.calls).toHaveLength(0);
    const request = await f.request(), ctx = context();
    const pending = stageRestoreNew(f.dependencies(), request, ctx); request.root = "ob-ebook"; ctx.operationId = "caller-mutated";
    expect(value(await pending).manifestSha256).toBe(await hash(f.vault.files.get(`${stage}/backup-manifest.json`)!));
    expect(f.vault.calls.every(call => call.context.operationId === "restore-test")).toBe(true);
  });
});

describe("interruption, source races and manifest settlement", () => {
  it.each(["pre-io", "pre-throw", "pre-abort", "member-io", "member-throw", "member-abort", "readback", "source-change", "manifest-change", "late-extra"])("classifies %s and retains without rollback/replay", async mode => {
    const f = await fixture(), controller = new AbortController(); let fired = false;
    f.vault.hook = (call, phase) => {
      const pre = mode.startsWith("pre-") && call.method === "read" && call.path === `${root}/backup-manifest.json` && phase === "before";
      const during = mode.startsWith("member-") && call.method === "create" && phase === "after";
      if (!fired && (pre || during)) {
        fired = true;
        if (mode.endsWith("io")) return createDomainError("failed", { message: "denied" });
        if (mode.endsWith("throw")) throw Error("provider throw");
        controller.abort();
      }
      if (!fired && call.method === "create" && phase === "after") {
        if (mode === "readback") { fired = true; f.vault.files.get(call.path)![0] ^= 1; }
        if (mode === "source-change") { fired = true; f.vault.files.get(`${root}/${f.book.source.path}`)![0] ^= 1; }
        if (mode === "manifest-change") { fired = true; f.vault.files.set(`${root}/backup-manifest.json`, raw(f.manifest)); }
        if (mode === "late-extra") { fired = true; f.vault.files.set(`${stage}/notes/extra.md`, encoder.encode("unknown")); }
      }
    };
    const result = await f.run(undefined, context(controller.signal));
    expect(result).toMatchObject({ ok: false, error: { code: mode.startsWith("pre-") ? mode === "pre-abort" ? "cancelled" : "failed" : "partial" } });
    if (!result.ok && !mode.startsWith("pre-")) expect(result.error.cause).toMatchObject({ kind: "restore-new-interrupted", root: stage });
    if (mode.startsWith("pre-")) expect(mutations(f.vault)).toHaveLength(0);
    else expect(f.vault.dirs.has(stage)).toBe(true);
    expect(f.vault.files.has(`${stage}/backup-manifest.json`)).toBe(false);
    expect(f.vault.calls.some(call => ["write", "rename", "delete", "cleanup"].includes(call.method))).toBe(false);
  });
  it.each(["error", "throw", "abort", "throw-abort"])("observes committed manifest after late %s with a fresh signal, no replay", async mode => {
    const f = await fixture(), controller = new AbortController();
    f.vault.hook = (call, phase) => {
      if (call.method !== "create" || call.path !== `${stage}/backup-manifest.json` || phase !== "after") return;
      if (mode.includes("abort")) controller.abort();
      if (mode.includes("throw")) throw Error("late host throw");
      if (mode === "error") return createDomainError("failed", { message: "late host error" });
    };
    const report = value(await f.run(undefined, context(controller.signal)));
    expect(report).toMatchObject({ activated: false, root: stage });
    expect(f.vault.calls.filter(call => call.method === "create" && call.path.endsWith("backup-manifest.json"))).toHaveLength(1);
    const settled = f.vault.calls.slice(f.vault.calls.findIndex(call => call.method === "create" && call.path.endsWith("backup-manifest.json")) + 1);
    expect(settled.length).toBeGreaterThan(0); expect(settled.every(call => !call.context.signal.aborted)).toBe(true);
  });
  it.each(["refused", "changed-manifest", "locator-failed"])("retains partial when manifest settlement %s cannot prove completion", async mode => {
    const f = await fixture();
    f.vault.hook = (call, phase) => {
      if (call.method !== "create" || call.path !== `${stage}/backup-manifest.json`) return;
      if (mode === "refused" && phase === "before") return createDomainError("failed");
      if (mode === "changed-manifest" && phase === "after") f.vault.files.set(call.path, raw(f.manifest));
    };
    const service = mode === "locator-failed" ? publication(async (_request, ctx) => errorResult(ctx.operationId, createDomainError("failed"))) : exact();
    expect(await f.run(service)).toMatchObject({ ok: false, error: { code: "partial", cause: { kind: "restore-new-interrupted", root: stage, phase: "manifest" } } });
    expect(f.vault.dirs.has(stage)).toBe(true);
    expect(f.vault.calls.filter(call => call.method === "create" && call.path.endsWith("backup-manifest.json"))).toHaveLength(1);
  });
});

describe("read-only staged source and saved-location reports", () => {
  it("uses one batch per book with owned bytes, correct source path/id, stable annotation/bookmark/resume order", async () => {
    const f = await fixture(), resolve = vi.fn<NonNullable<PublicationService["resolveSourceLocators"]>>(async (request, ctx) => {
      expect(request.source).toEqual({ sourceId: bookId, format: "epub", relativePath: f.book.source.path });
      expect(request.bytes).toEqual(f.vault.files.get(`${stage}/${f.book.source.path}`));
      expect(request.bytes).not.toBe(f.vault.files.get(`${stage}/${f.book.source.path}`));
      expect(request.expectedSha256).toBe(f.book.source.sha256); expect(request.expectedByteSize).toBe(f.book.source.byteSize);
      expect(request.locators.map(typedLocator).map(item => item.payload.range.start)).toEqual([0, 5, 9]);
      return okResult(ctx.operationId, [{ status: "approximate", payload: { href: "other.xhtml", start: 1, end: 5 }, reason: "relocated" },
        { status: "ambiguous", candidates: [{ start: 1 }, { start: 2 }] }, { status: "missing", reason: "not found" }]);
    });
    const service = publication(resolve), report = value(await f.run(service));
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(report.locatorChecks.map(item => [item.kind, item.id, item.status])).toEqual([
      ["annotation", "annotation-1", "approximate"], ["bookmark", "bookmark-1", "ambiguous"], ["resume", undefined, "missing"], ["source", undefined, "exact"]]);
    expect(report.activationBlockers).toEqual(expect.arrayContaining([`annotation:${bookId}:annotation-1:approximate`, `bookmark:${bookId}:bookmark-1:ambiguous`, `resume:${bookId}:missing`]));
    expect(service.open).not.toHaveBeenCalled(); expect(service.inspect).not.toHaveBeenCalled();
    expect([...f.vault.files.get(`${stage}/${f.bookPath}`)!]).toEqual([...f.vault.files.get(`${root}/${f.bookPath}`)!]);
  });
  it("preserves schema-valid uppercase source binding bytes and compares digests with backup-compatible semantics", async () => {
    const f = await fixture(); f.book.source.sha256 = f.book.source.sha256.toUpperCase();
    f.vault.files.set(`${root}/${f.bookPath}`, raw(f.book)); await f.refresh();
    const report = value(await f.run());
    expect(report.locatorChecks.every(item => item.status === "exact")).toBe(true);
    expect(decoder.decode(f.vault.files.get(`${stage}/${f.bookPath}`))).toContain(f.book.source.sha256);
    expect([...f.vault.files.get(`${stage}/${f.bookPath}`)!]).toEqual([...f.vault.files.get(`${root}/${f.bookPath}`)!]);
  });
  it.each(["source-missing", "source-changed"] as const)("keeps provider %s observations explicit on every saved location and source", async status => {
    const f = await fixture(), service = publication(async (request, ctx) => okResult(ctx.operationId, request.locators.map(() => ({ status, reason: "source proof unavailable" }))));
    const report = value(await f.run(service));
    expect(report.locatorChecks).toHaveLength(4);
    expect(report.locatorChecks.every(item => item.status === status)).toBe(true);
    expect(report.activationBlockers).toContain(`source:${bookId}:${status}`);
    expect(report.activationBlockers).toContain(`resume:${bookId}:${status}`);
  });
  it.each(["absent", "parse-only", "no-positions"])("missing batch capability yields explicitly incomplete %s report, never live open", async mode => {
    const f = await fixture("full", mode !== "no-positions"), inspect = vi.fn<NonNullable<PublicationService["inspectBytes"]>>(async (_bytes, _format, ctx) => okResult(ctx.operationId, { title: "Parsed", authors: [], format: "epub" }));
    const service = mode === "absent" ? undefined : publication(undefined, inspect);
    const report = value(await stageRestoreNew({ ...f.dependencies(), publicationService: service }, await f.request(), context()));
    expect(report.activationBlockers).toContain("locator-verification-unavailable");
    expect(report.locatorChecks.find(item => item.kind === "source")?.status).toBe(mode === "absent" ? "unavailable" : "exact");
    expect(report.locatorChecks.filter(item => item.kind !== "source").every(item => item.status === "unavailable")).toBe(true);
    if (service) { expect(inspect).toHaveBeenCalledTimes(1); expect(service.open).not.toHaveBeenCalled(); }
  });
  it.each(["bad-count", "hole", "bad-value", "reordered-exact", "bad-result", "wrong-operation", "provider-error", "throw", "abort", "mutated-request", "mutated-context", "bad-capability", "parse-error", "parse-malformed"])("%s provider never becomes source-missing or a successful verified report", async mode => {
    const f = await fixture(); value(await f.run()); const fresh = freshStage(f.vault), controller = new AbortController();
    const resolve: NonNullable<PublicationService["resolveSourceLocators"]> = async (request, ctx) => {
      if (mode === "provider-error") return errorResult(ctx.operationId, createDomainError("failed"));
      if (mode === "throw") throw Error("provider crash");
      if (mode === "abort") controller.abort();
      if (mode === "mutated-request") request.bytes[0] ^= 1;
      if (mode === "mutated-context") ctx.generation++;
      if (mode === "bad-result") return { ok: true } as never;
      if (mode === "wrong-operation") return okResult("other-operation", []);
      if (mode === "hole") return okResult(ctx.operationId, new Array(3));
      if (mode === "bad-value") return okResult(ctx.operationId, [{ status: "made-up" }, {}, {}] as never);
      if (mode === "bad-count") return okResult(ctx.operationId, []);
      const results: LocatorResolution[] = request.locators.map(typedLocator).map(item => ({ status: "exact", payload: { href: item.payload.href, start: item.payload.range.start, end: item.payload.range.end, sectionIndex: 0 } }));
      if (mode === "reordered-exact") results.reverse();
      return okResult(ctx.operationId, results);
    };
    const service = mode.startsWith("parse-") ? publication(undefined, async (_bytes, _format, ctx) => mode === "parse-error"
      ? errorResult(ctx.operationId, createDomainError("failed")) : okResult(ctx.operationId, {} as never)) : publication(resolve);
    if (mode === "bad-capability") service.resolveSourceLocators = true as never;
    const result = await verifyStagedRestoreNew({ vault: fresh, publicationService: service }, stage, context(controller.signal));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).not.toBe("missing");
    expect(mutations(fresh)).toHaveLength(0);
  });
  it("binds provider observations back to a final independent read rather than stale parsed projections", async () => {
    const f = await fixture(); value(await f.run()); const fresh = freshStage(f.vault);
    const service = publication(async (request, ctx) => {
      fresh.files.get(`${stage}/${f.book.note.path}`)![0] ^= 1;
      return exact().resolveSourceLocators!(request, ctx);
    });
    expect((await verifyStagedRestoreNew({ vault: fresh, publicationService: service }, stage, context())).ok).toBe(false);
  });
  it("runs real EPUB batch parsing without accessing a Vault source or live workspace", async () => {
    const bytes = new Uint8Array(await readFile("tests/fixtures/epub-basic-zh-en.epub")), f = await fixture("full", true, bytes);
    const forbidden = new G3MemoryVault(), adapter = new EpubPublicationAdapter(forbidden), service = publication(adapter.resolveSourceLocators.bind(adapter));
    // Missing semantic text is a valid read-only location diagnosis, not a parser/IO failure.
    const report = value(await f.run(service));
    expect(report.locatorChecks.find(item => item.kind === "source")?.status).toBe("exact");
    expect(report.locatorChecks.some(item => item.status !== "exact")).toBe(true);
    expect(forbidden.calls).toHaveLength(0);
    const invalid = await fixture("full", false, new Uint8Array([1, 2, 3]));
    expect(await invalid.run(service)).toMatchObject({ ok: false, error: { code: "partial" } });
  });
});
