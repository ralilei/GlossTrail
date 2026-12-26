import { describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { combinedRuntimeSource as source } from "./helpers/runtime-sources";

const file = ts.createSourceFile("main.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function functionSource(name: string): string {
  const declaration = file.statements.find((item): item is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(item) && item.name?.text === name);
  if (!declaration) throw new Error(`missing production function ${name}`);
  return declaration.getText(file);
}

function harness() {
  let confirmation: { options: any; open: () => void } | undefined;
  const actions: Promise<unknown>[] = [];
  const closeBook = vi.fn(async () => false);
  const resolvePosition = vi.fn(async () => true);
  const statuses: string[] = [];
  class FakeConfirmModal {
    options: any;
    open = vi.fn<() => void>();
    constructor(_app: unknown, options: any) { this.options = options; confirmation = this; }
  }
  const invoke = (action: () => unknown) => {
    try {
      const result = action();
      if (result && typeof (result as Promise<unknown>).then === "function") actions.push(Promise.resolve(result));
    } catch (error) { actions.push(Promise.reject(error)); }
  };
  const globals = {
    ConfirmModal: FakeConfirmModal,
    v3HostIsCurrent: (_reader: any, hostToken: number, session: any, generation: number) =>
      _reader._v3Token === hostToken && _reader._v3Session === session
      && session.isCurrent(generation) === true && session.currentBookId === _reader._v3BookId,
    setV3ReaderStatus: (_reader: any, key: string) => statuses.push(key),
    g2Context: (operationId: string) => ({ operationId, generation: 0, signal: new AbortController().signal }),
    invokeV3UiAction: invoke,
    openV3ReadingPositionResolution: resolvePosition,
    requestV3ReaderClose: closeBook,
    console: { error: vi.fn() },
  };
  const names = ["v3DraftMap", "clearV3Draft", "clearV3ReadingDraft", "confirmV3ResumeUnavailable"];
  const runtime = Function(...Object.keys(globals), `${names.map(functionSource).join("\n")}; return confirmV3ResumeUnavailable;`)(
    ...Object.values(globals));
  let navigationToken = 17;
  const session: any = {
    currentBookId: "book-A", currentGeneration: 4,
    isCurrent: vi.fn((generation: number) => generation === 4),
    isNavigationCurrent: vi.fn((generation: number, token: number) => generation === 4 && token === navigationToken),
    recordNavigation: vi.fn(() => ++navigationToken),
    readingStateDraft: undefined,
    adoptReadingStateDraft: vi.fn(async () => ({ ok: false, error: { code: "unexpected" } })),
    resolveReadingStateDraft: vi.fn(async () => ({ ok: true, value: { kind: "discarded", draftId: "draft-A" } })),
  };
  const retainedDrafts = new Map<string, any>();
  const switchRequest = {};
  const reader: any = {
    app: {}, plugin: { app: {}, _v3RetainedDrafts: retainedDrafts },
    _v3SwitchRequest: switchRequest, _v3IntentToken: 9, _v3BookId: "book-A", _v3Token: 22, _v3Session: session,
  };
  const owner = { hostToken: 22, switchRequest, bookId: "book-A", intentToken: 9 };
  const unavailable = { kind: "resume-unavailable", reason: "corrupt-state", error: { code: "security-rejected" }, generation: 4, navigationToken };
  return {
    run: runtime as (...args: any[]) => Promise<boolean>, reader, session, owner, unavailable,
    retainedDrafts, closeBook, resolvePosition, statuses, actions,
    confirmation: () => confirmation,
    changeNavigation: (value: number) => { navigationToken = value; },
  };
}

async function confirmYes(f: ReturnType<typeof harness>) {
  const modal = f.confirmation();
  if (!modal) throw new Error("expected unavailable-position confirmation");
  modal.options.onYes();
  await Promise.all(f.actions);
}

describe("V3 resume-unavailable UI choice", () => {
  it("routes only the Session's typed unavailable result to the prompt and resumes only a resolved locator", () => {
    const opening = file.statements.find((item): item is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(item) && item.name?.text === "openV3ReaderHost");
    if (!opening) throw new Error("missing production openV3ReaderHost");
    const branches = new Map<string, ts.IfStatement>();
    const visit = (node: ts.Node) => {
      if (ts.isIfStatement(node)) branches.set(node.expression.getText(file), node);
      ts.forEachChild(node, visit);
    };
    visit(opening);
    expect(branches.get("!restored.ok")?.thenStatement.getText(file)).not.toContain("confirmV3ResumeUnavailable");
    expect(branches.get('restored.value.kind === "resume-unavailable"')?.thenStatement.getText(file))
      .toContain("confirmV3ResumeUnavailable");
    expect(branches.get('restored.value.kind === "resolved-resume"')?.thenStatement.getText(file))
      .toContain("applyV3LocatorResolution");
  });

  it("asks explicitly to continue without a position and never resolves or saves a locator", async () => {
    const f = harness();
    expect(await f.run(f.reader, f.session, { kind: "restore-error", error: { code: "conflict" } }, f.owner)).toBe(false);
    expect(f.confirmation()).toBeUndefined();

    const pending = f.run(f.reader, f.session, f.unavailable, f.owner);
    const modal = f.confirmation();
    expect(modal?.options).toMatchObject({
      titleKey: "Saved reading position is unavailable",
      bodyKey: "The saved reading position could not be read safely. Continue without restoring it? No position will be guessed or marked as restored.",
      okKey: "Continue without restoring position",
      cancelKey: "Close book",
    });
    modal?.open();
    await confirmYes(f);
    expect(await pending).toBe(true);
    expect(f.session.adoptReadingStateDraft).not.toHaveBeenCalled();
    expect(f.session.resolveReadingStateDraft).not.toHaveBeenCalled();
    expect(f.statuses).toEqual(["Continuing without restoring reading position"]);
    expect(f.closeBook).not.toHaveBeenCalled();
    expect(f.resolvePosition).not.toHaveBeenCalled();
  });

  it.each(["corrupt-state", "canonical-read-unavailable"] as const)("offers an explicit no-resume choice for classified %s and closes on cancel", async reason => {
    const f = harness();
    const pending = f.run(f.reader, f.session, { ...f.unavailable, reason }, f.owner);
    const modal = f.confirmation();
    expect(modal?.options.okKey).toBe("Continue without restoring position");
    expect(modal?.options.cancelKey).toBe("Close book");
    modal?.options.onNo();
    await Promise.all(f.actions);
    expect(await pending).toBe(false);
    expect(f.closeBook).toHaveBeenCalledWith(f.reader);
    expect(f.session.resolveReadingStateDraft).not.toHaveBeenCalled();
    expect(f.statuses).not.toContain("Continuing without restoring reading position");
  });

  it("adopts and discards only the retained reading-state ticket after the explicit choice", async () => {
    const f = harness();
    const retained = { kind: "reading-state", draftId: "draft-A", bookId: "book-A", workspaceId: "workspace-A", patch: { payload: {} } };
    const unrelatedNote = { kind: "note", draftId: "note-A", bookId: "book-A" };
    f.retainedDrafts.set("reading-state:book-A", retained);
    f.retainedDrafts.set("note:book-A:annotation-A", unrelatedNote);
    const adopted = { ...retained, generation: 4 };
    const calls: string[] = [];
    f.session.adoptReadingStateDraft.mockImplementation(async (draft: unknown, context: any) => {
      calls.push("adopt");
      expect(draft).toBe(retained);
      expect(context.operationId).toBe("v3-resume-unavailable-adopt");
      f.session.recordNavigation("explicit");
      return { ok: true, value: adopted };
    });
    f.session.resolveReadingStateDraft.mockImplementation(async (input: any, context: any) => {
      calls.push("discard");
      expect(input).toEqual({ draftId: "draft-A", choice: "discard" });
      expect(context.operationId).toBe("v3-resume-unavailable-discard");
      return { ok: true, value: { kind: "discarded", draftId: "draft-A" } };
    });
    const pending = f.run(f.reader, f.session, f.unavailable, f.owner);
    await confirmYes(f);
    expect(await pending).toBe(true);
    expect(calls).toEqual(["adopt", "discard"]);
    expect(f.retainedDrafts.has("reading-state:book-A")).toBe(false);
    expect(f.retainedDrafts.get("note:book-A:annotation-A")).toBe(unrelatedNote);
    expect(f.resolvePosition).not.toHaveBeenCalled();
  });

  it("rechecks host ownership after asynchronous retained-draft adoption before discarding", async () => {
    const f = harness();
    const retained = { kind: "reading-state", draftId: "draft-A", bookId: "book-A", workspaceId: "workspace-A", patch: { payload: {} } };
    f.retainedDrafts.set("reading-state:book-A", retained);
    let finishAdoption!: (result: unknown) => void;
    f.session.adoptReadingStateDraft.mockImplementation(() => new Promise(resolve => { finishAdoption = resolve; }));
    const pending = f.run(f.reader, f.session, f.unavailable, f.owner);
    const modal = f.confirmation();
    modal?.options.onYes();
    await vi.waitFor(() => expect(f.session.adoptReadingStateDraft).toHaveBeenCalledOnce());
    f.reader._v3Token += 1;
    f.session.recordNavigation("explicit");
    finishAdoption({ ok: true, value: { ...retained, generation: 4 } });
    await Promise.all(f.actions);
    expect(await pending).toBe(false);
    expect(f.session.resolveReadingStateDraft).not.toHaveBeenCalled();
    expect(f.retainedDrafts.get("reading-state:book-A")).toBe(retained);
  });

  it("does not discard a retained state draft after the host or navigation becomes stale", async () => {
    const f = harness();
    const retained = { kind: "reading-state", draftId: "draft-A", bookId: "book-A", workspaceId: "workspace-A", patch: { payload: {} } };
    f.retainedDrafts.set("reading-state:book-A", retained);
    const pending = f.run(f.reader, f.session, f.unavailable, f.owner);
    f.reader._v3Token += 1;
    await confirmYes(f);
    expect(await pending).toBe(false);
    expect(f.session.adoptReadingStateDraft).not.toHaveBeenCalled();
    expect(f.session.resolveReadingStateDraft).not.toHaveBeenCalled();
    expect(f.retainedDrafts.get("reading-state:book-A")).toBe(retained);

    const second = harness();
    second.retainedDrafts.set("reading-state:book-A", retained);
    const secondPending = second.run(second.reader, second.session, second.unavailable, second.owner);
    second.changeNavigation(18);
    await confirmYes(second);
    expect(await secondPending).toBe(false);
    expect(second.session.adoptReadingStateDraft).not.toHaveBeenCalled();
    expect(second.session.resolveReadingStateDraft).not.toHaveBeenCalled();
    expect(second.retainedDrafts.get("reading-state:book-A")).toBe(retained);
  });

  it("keeps failed or changed state drafts in the existing position resolver instead of claiming continuation", async () => {
    const f = harness();
    const retained = { kind: "reading-state", draftId: "draft-A", bookId: "book-A", workspaceId: "workspace-A", patch: { payload: {} } };
    f.retainedDrafts.set("reading-state:book-A", retained);
    f.session.adoptReadingStateDraft.mockResolvedValueOnce({ ok: false, error: { code: "conflict" } });
    const pending = f.run(f.reader, f.session, f.unavailable, f.owner);
    await confirmYes(f);
    expect(await pending).toBe(false);
    expect(f.resolvePosition).toHaveBeenCalledWith(f.reader);
    expect(f.statuses).toContain("Could not restore the retained position");
    expect(f.retainedDrafts.get("reading-state:book-A")).toBe(retained);
    expect(f.statuses).not.toContain("Continuing without restoring reading position");
  });
});
