import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { combinedRuntimeSource as source, extractRuntimeClassMethod } from "./helpers/runtime-sources";
import { readingStateCopyProtectionDetail } from "../src/data/reader-data-contracts";

const file = ts.createSourceFile("main.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const names = ["v3NoteRequestOwner", "v3HostIsCurrent", "v3PositionAttemptSettled", "g2Context", "v3StateCopyOwner",
  "v3StateCopyOwnerIsCurrent", "v3BeginStateCopyCanonicalCheck", "v3ObserveStateCopyCanonicalResult",
  "v3CurrentStateCopyProtection", "v3StateCopyNoticeDetails", "v3ReaderReadingStateNotice", "refreshV3ReadingStateCopies"];
function functionSource(name: string): string {
  const node = file.statements.find((item): item is ts.FunctionDeclaration => ts.isFunctionDeclaration(item) && item.name?.text === name);
  if (!node) throw new Error(`missing production function ${name}`);
  return node.getText(file);
}
function methodSource(name: string): string {
  return extractRuntimeClassMethod(file, "LibraryView", name);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function snapshot(bookId = "book-A", total = 1) {
  return { workspaceId: "workspace-A", copies: total ? [{ bookId, canonicalPath: `workspace/states/${bookId}.json`,
    copyPaths: [`workspace/states/${bookId} 3.json`], total, truncated: total > 1 }] : [], total, truncated: total > 1 };
}
function protectedResult(bookId = "book-A", workspaceId = "workspace-A") {
  return { ok: false, operationId: "protected", error: { code: "conflict", retryable: false, userAction: "resolve",
    cause: { ...snapshot(bookId).copies[0], kind: "reading-state-copy-protection", workspaceId, reason: "canonical-missing",
      originalError: { code: "missing", retryable: false } } } };
}
function harness() {
  let locale = "en";
  const resolvePosition = vi.fn(async () => true), warn = vi.fn();
  const globals = { Modal: class Modal {}, readingStateCopyProtectionDetail, console: { warn },
    uiText: (key: string, ...args: unknown[]) => `${locale}:${key.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)]))}`,
    invokeV3UiAction: (action: () => unknown) => action(), openV3ReadingPositionResolution: resolvePosition };
  const runtime = Function(...Object.keys(globals), `${names.map(functionSource).join("\n")}\nreturn { ${names.join(", ")},
    libraryQuery: ({${methodSource("_refreshV3LibraryStateCopies")}})._refreshV3LibraryStateCopies };`)(...Object.values(globals));
  const session: any = { currentBookId: "book-A", currentGeneration: 2, readingStateDraft: null,
    isCurrent(generation: number) { return generation === this.currentGeneration; },
    queryReadingStateCopies: vi.fn(async () => ({ ok: true, value: snapshot() })),
    queryReadingState: vi.fn(async () => ({ ok: true, value: { revision: 4 } })),
    captureLocator: vi.fn(), markReadingStateDirty: vi.fn(), recordNavigation: vi.fn() };
  const plugin: any = { settings: { v3DataEnabled: true }, _v3WorkspaceId: "workspace-A", _dataDisposed: false };
  const reader: any = { plugin, _v3Session: session, _v3BookId: "book-A", _v3Token: 7,
    _readerUi: { refresh: vi.fn() }, pager: { currentPage: 8, pages: [1, 2, 3] }, _v3IntentToken: 13,
    _v3StatusKey: "Note saved", _v3StatusArgs: ["kept"] };
  reader.leaf = { view: reader };
  return { runtime, reader, session, plugin, resolvePosition, warn, locale: (value: string) => { locale = value; } };
}

describe("production state-copy runtime ownership and pause evidence", () => {
  it("observes names without creating protection, drafts, navigation or status feedback", async () => {
    const { runtime, reader, session, plugin } = harness();
    const pager = reader.pager, pages = pager.pages;
    expect(await runtime.refreshV3ReadingStateCopies(reader)).toBe(true);
    const notice = runtime.v3ReaderReadingStateNotice(reader);
    expect(notice.text).toContain("Extra reading-state copies: 1");
    expect(notice.details).toContain("workspace/states/book-A 3.json");
    expect(notice.action).toBeUndefined();
    expect(runtime.v3CurrentStateCopyProtection(reader)).toBeNull();
    expect(session.queryReadingState).not.toHaveBeenCalled();
    for (const method of [session.captureLocator, session.markReadingStateDirty, session.recordNavigation]) expect(method).not.toHaveBeenCalled();
    expect(plugin._v3RetainedDrafts).toBeUndefined();
    expect(reader.pager).toBe(pager); expect(reader.pager.pages).toBe(pages); expect(reader.pager.currentPage).toBe(8);
    expect(reader._v3IntentToken).toBe(13); expect(reader._v3StatusKey).toBe("Note saved"); expect(reader._v3StatusArgs).toEqual(["kept"]);
  });

  it("establishes pause only from a matching typed Store error and keeps it after names disappear or a plain missing result", async () => {
    const { runtime, reader, session } = harness();
    for (const result of [protectedResult("book-B"), protectedResult("book-A", "workspace-B"),
      { ok: false, error: { code: "conflict" } }]) {
      const check = runtime.v3BeginStateCopyCanonicalCheck(reader);
      expect(runtime.v3ObserveStateCopyCanonicalResult(reader, result, check)).toBe(false);
      expect(runtime.v3CurrentStateCopyProtection(reader)).toBeNull();
    }
    const check = runtime.v3BeginStateCopyCanonicalCheck(reader);
    expect(runtime.v3ObserveStateCopyCanonicalResult(reader, protectedResult(), check)).toBe(true);
    const protection = runtime.v3CurrentStateCopyProtection(reader);
    expect(protection.detail.reason).toBe("canonical-missing");
    session.queryReadingStateCopies.mockResolvedValue({ ok: true, value: snapshot("book-A", 0) });
    expect(await runtime.refreshV3ReadingStateCopies(reader)).toBe(true);
    expect(runtime.v3CurrentStateCopyProtection(reader)).toBe(protection);
    session.queryReadingState.mockResolvedValue({ ok: false, error: { code: "missing" } });
    expect(await runtime.refreshV3ReadingStateCopies(reader, true)).toBe(true);
    expect(runtime.v3CurrentStateCopyProtection(reader)).toBe(protection);
    expect(runtime.v3ReaderReadingStateNotice(reader).text).toContain("saving is paused");
  });

  it("allows only newer verified canonical success to clear protection without clearing retained obligations or replaying navigation", async () => {
    const { runtime, reader, session, plugin } = harness();
    const oldCheck = runtime.v3BeginStateCopyCanonicalCheck(reader);
    runtime.v3ObserveStateCopyCanonicalResult(reader, protectedResult(), oldCheck);
    const draft = { draftId: "local-A" }, retained = { draftId: "retained-A" }, attempt = { outcome: "pending", saved: false };
    session.readingStateDraft = draft; reader._v3PositionAttempt = attempt;
    plugin._v3RetainedDrafts = new Map([["reading-state:book-A", retained]]);
    expect(await runtime.refreshV3ReadingStateCopies(reader, true)).toBe(true);
    expect(runtime.v3CurrentStateCopyProtection(reader)).toBeNull();
    expect(runtime.v3ObserveStateCopyCanonicalResult(reader, protectedResult(), oldCheck)).toBe(false);
    expect(session.readingStateDraft).toBe(draft); expect(reader._v3PositionAttempt).toBe(attempt);
    expect(plugin._v3RetainedDrafts.get("reading-state:book-A")).toBe(retained);
    expect(session.captureLocator).not.toHaveBeenCalled(); expect(session.recordNavigation).not.toHaveBeenCalled();
    expect(reader.pager.currentPage).toBe(8);
  });

  it("does not discard real mutation protection merely because a newer canonical query has started", () => {
    const { runtime, reader } = harness();
    const saving = runtime.v3BeginStateCopyCanonicalCheck(reader);
    expect(runtime.v3ObserveStateCopyCanonicalResult(reader, { ok: true, value: { revision: 4 } }, saving)).toBe(true);
    const refreshing = runtime.v3BeginStateCopyCanonicalCheck(reader);
    expect(runtime.v3ObserveStateCopyCanonicalResult(reader, protectedResult(), saving)).toBe(true);
    expect(runtime.v3CurrentStateCopyProtection(reader)?.detail.reason).toBe("canonical-missing");
    expect(runtime.v3ObserveStateCopyCanonicalResult(reader, { ok: true, value: { revision: 5 } }, refreshing)).toBe(true);
    expect(runtime.v3CurrentStateCopyProtection(reader)).toBeNull();
    expect(runtime.v3ObserveStateCopyCanonicalResult(reader, protectedResult(), saving)).toBe(false);
  });

  it("does not let passive post-save inspection cancel an explicit canonical verification", async () => {
    const { runtime, reader, session } = harness();
    const canonical = deferred<unknown>(); session.queryReadingState.mockReturnValueOnce(canonical.promise);
    const explicit = runtime.refreshV3ReadingStateCopies(reader, true);
    await vi.waitFor(() => expect(session.queryReadingState).toHaveBeenCalledTimes(1));
    const request = reader._v3StateCopyQuery;
    expect(await runtime.refreshV3ReadingStateCopies(reader)).toBe(false);
    expect(reader._v3StateCopyQuery).toBe(request); expect(request.controller.signal.aborted).toBe(false);
    expect(session.queryReadingStateCopies).toHaveBeenCalledTimes(1);
    canonical.resolve(protectedResult());
    expect(await explicit).toBe(true);
    expect(runtime.v3CurrentStateCopyProtection(reader)?.detail.reason).toBe("canonical-missing");
  });

  it("preserves the latest warning on failed and thrown inspection rather than reporting absence", async () => {
    const { runtime, reader, session, warn } = harness();
    await runtime.refreshV3ReadingStateCopies(reader);
    const previous = reader._v3StateCopies;
    session.queryReadingStateCopies.mockResolvedValueOnce({ ok: false, error: { code: "failed" } });
    expect(await runtime.refreshV3ReadingStateCopies(reader)).toBe(false);
    expect(reader._v3StateCopies).toBe(previous);
    expect(runtime.v3ReaderReadingStateNotice(reader).details.join("\n")).toContain("Could not inspect extra reading-state copies: failed");
    session.queryReadingStateCopies.mockRejectedValueOnce(new Error("inspection failed"));
    expect(await runtime.refreshV3ReadingStateCopies(reader)).toBe(false);
    expect(reader._v3StateCopies).toBe(previous); expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each(["book", "generation", "workspace", "host", "leaf", "dispose", "close"])("does not publish a pending inspection after %s ownership changes", async (kind) => {
    const { runtime, reader, session, plugin } = harness();
    const pending = deferred<unknown>(); session.queryReadingStateCopies.mockReturnValueOnce(pending.promise);
    const querying = runtime.refreshV3ReadingStateCopies(reader);
    if (kind === "book") { reader._v3BookId = "book-B"; session.currentBookId = "book-B"; }
    if (kind === "generation") session.currentGeneration += 1;
    if (kind === "workspace") plugin._v3WorkspaceId = "workspace-B";
    if (kind === "host") reader._v3Token += 1;
    if (kind === "leaf") reader.leaf.view = {};
    if (kind === "dispose") plugin._dataDisposed = true;
    if (kind === "close") reader._v3Closing = true;
    pending.resolve({ ok: true, value: snapshot() });
    expect(await querying).toBe(false); expect(reader._v3StateCopies).toBeUndefined();
    expect(reader._readerUi.refresh).not.toHaveBeenCalled();
  });

  it("rejects an older metadata completion without clearing the newer query pointer or snapshot", async () => {
    const { runtime, reader, session } = harness();
    const older = deferred<unknown>(), newer = deferred<unknown>();
    session.queryReadingStateCopies.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const first = runtime.refreshV3ReadingStateCopies(reader), oldRequest = reader._v3StateCopyQuery;
    const second = runtime.refreshV3ReadingStateCopies(reader), newRequest = reader._v3StateCopyQuery;
    expect(oldRequest.controller.signal.aborted).toBe(true);
    older.resolve({ ok: true, value: snapshot("book-A", 7) });
    expect(await first).toBe(false); expect(reader._v3StateCopyQuery).toBe(newRequest);
    newer.resolve({ ok: true, value: snapshot("book-A", 2) });
    expect(await second).toBe(true); expect(reader._v3StateCopies.snapshot.total).toBe(2);
    expect(reader._v3StateCopyQuery).toBeNull();
  });

  it("ignores a superseded canonical refresh completion after newer valid canonical evidence", async () => {
    const { runtime, reader, session } = harness();
    const pending = deferred<unknown>(); session.queryReadingState.mockReturnValueOnce(pending.promise);
    const query = runtime.refreshV3ReadingStateCopies(reader, true);
    await vi.waitFor(() => expect(session.queryReadingState).toHaveBeenCalledTimes(1));
    const newer = runtime.v3BeginStateCopyCanonicalCheck(reader);
    runtime.v3ObserveStateCopyCanonicalResult(reader, { ok: true, value: { revision: 8 } }, newer);
    pending.resolve(protectedResult()); await query;
    expect(runtime.v3CurrentStateCopyProtection(reader)).toBeNull();
  });

  it.each(["attempt", "session-draft", "retained-draft"])("keeps the existing %s resolution reachable without creating a second draft", async (kind) => {
    const { runtime, reader, session, plugin, resolvePosition } = harness();
    await runtime.refreshV3ReadingStateCopies(reader);
    if (kind === "attempt") reader._v3PositionAttempt = { outcome: "pending", saved: false };
    if (kind === "session-draft") session.readingStateDraft = { draftId: "draft-A" };
    if (kind === "retained-draft") plugin._v3RetainedDrafts = new Map([["reading-state:book-A", { draftId: "retained-A" }]]);
    const action = runtime.v3ReaderReadingStateNotice(reader).action;
    expect(action).toBeDefined(); expect(runtime.v3ReaderReadingStateNotice(reader).action.run).toBe(action.run);
    expect(action.run()).toBe(true); expect(resolvePosition).toHaveBeenCalledWith(reader);
    const previousGeneration = session.currentGeneration++;
    expect(action.run()).toBe(false); expect(resolvePosition).toHaveBeenCalledTimes(1);
    session.currentGeneration = previousGeneration;
    if (kind !== "retained-draft") expect(plugin._v3RetainedDrafts).toBeUndefined();
  });

  it("renders observations in the current locale and bounds diagnostic paths without changing the underlying total", async () => {
    const { runtime, reader, session, locale } = harness();
    session.queryReadingStateCopies.mockResolvedValue({ ok: true, value: { ...snapshot("book-A", 20),
      copies: [{ ...snapshot().copies[0], total: 20, truncated: true, copyPaths: Array.from({ length: 12 }, (_, i) => `workspace/states/book-A ${i + 1}.json`) }] } });
    await runtime.refreshV3ReadingStateCopies(reader);
    const english = runtime.v3ReaderReadingStateNotice(reader);
    expect(english.details.filter((line: string) => line.startsWith("workspace/"))).toHaveLength(8);
    expect(english.details.at(-1)).toBe("en:More state copies are not shown here.");
    locale("zh"); const translated = runtime.v3ReaderReadingStateNotice(reader);
    expect(translated.text).toMatch(/^zh:/); expect(translated.details[0]).toMatch(/^zh:/);
    expect(reader._v3StateCopies.snapshot.total).toBe(20); expect(session.queryReadingStateCopies).toHaveBeenCalledTimes(1);
  });

  it("rejects a Library workspace mismatch while retaining an earlier diagnostic and rejects stale generation publication", async () => {
    const { runtime, plugin } = harness();
    const prior = { snapshot: snapshot() }, render = vi.fn(), controller = new AbortController();
    const service = { queryReadingStateCopies: vi.fn(async () => ({ ok: true, value: { ...snapshot(), workspaceId: "workspace-B" } })) };
    const library: any = { plugin, _g2Controller: controller, _g2Service: service, _g2ListGeneration: 5,
      _g2StateCopies: prior, _renderV3LibraryStateCopies: render };
    expect(await runtime.libraryQuery.call(library, 5)).toBe(false);
    expect(library._g2StateCopies).toBe(prior); expect(library._g2StateCopyQueryError.error.code).toBe("security-rejected");
    expect(render).toHaveBeenCalledTimes(1);
    const pending = deferred<any>(); service.queryReadingStateCopies.mockReturnValueOnce(pending.promise);
    const query = runtime.libraryQuery.call(library, 5); library._g2ListGeneration = 6;
    pending.resolve({ ok: true, value: snapshot() });
    expect(await query).toBe(false); expect(library._g2StateCopies).toBe(prior); expect(render).toHaveBeenCalledTimes(1);
  });
});
