import { Platform } from "obsidian";
import { positionHighlightPopup } from "../src/reader-actions/v3-bridge";
import { ConfirmModal } from "../src/reader-actions/dialogs";
/// <reference types="vite/client" />

import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { combinedRuntimeSource as mainSource, findRuntimeClass } from "./helpers/runtime-sources";
import { RU_UI_CATALOG } from "../src/i18n/locales/ru";
import { ZH_CN_UI_CATALOG } from "../src/i18n/locales/zh-cn";

const mainFile = ts.createSourceFile(
  "src/main.js",
  mainSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.JS,
);

function findFunction(name: string): ts.FunctionDeclaration {
  let found: ts.FunctionDeclaration | undefined;
  function visit(node: ts.Node): void {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
    if (!found) ts.forEachChild(node, visit);
  }
  visit(mainFile);
  if (!found) throw new Error(`Function not found: ${name}`);
  return found;
}

function findClassExpression(name: string): ts.ClassDeclaration | ts.ClassExpression {
  return findRuntimeClass(mainFile, name);
}

describe("highlight note actions", () => {
  it.each(["accept", "cancel", "external"])("settles the production confirmation once through %s, including a synchronous host close", choice => {
    const accept = vi.fn(), cancel = vi.fn();
    const options = { onYes: accept, onNo: cancel };
    const modal = new ConfirmModal({}, options);
    const yes = modal.contentEl.querySelector<HTMLButtonElement>(".obe-confirm-modal__confirm")!;
    const no = modal.contentEl.querySelector<HTMLButtonElement>(".obe-confirm-modal__cancel")!;
    const close = vi.spyOn(modal, "close").mockImplementation(() => modal.onClose());
    modal.onOpen();
    if (choice === "external") modal.close();
    else if (choice === "accept") yes.click();
    else no.click();
    expect(close).toHaveBeenCalledOnce();
    modal.onClose();
    yes.click();
    no.click();
    expect(accept).toHaveBeenCalledTimes(choice === "accept" ? 1 : 0);
    expect(cancel).toHaveBeenCalledTimes(choice === "accept" ? 0 : 1);
    expect((choice === "accept" ? accept : cancel).mock.contexts[0]).toBe(options);
  });

  it("positions the desktop popup below a top-edge selection and preserves its precise horizontal point", () => {
    const root = document.createElement("div"), popup = document.createElement("div");
    root.append(popup);
    vi.spyOn(root, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 50, 300, 240));
    Object.defineProperty(root, "clientWidth", { value: 300 });
    popup.classList.add("obe-hl-popup-docked");
    popup.style.bottom = "17px";
    positionHighlightPopup({ contentEl: root, hlPopup: popup }, new DOMRect(170.25, 56.25, 20.5, 15), 100, 60);
    expect(popup.style.left).toBe("30.5px");
    expect(popup.style.top).toBe("31.25px");
    expect(popup.style.bottom).toBe("17px");
    expect(popup.classList.contains("obe-hl-popup-docked")).toBe(false);
    positionHighlightPopup({ contentEl: root, hlPopup: popup }, new DOMRect(440, 310, 30, 20), 100, 60);
    expect(popup.style.left).toBe("194px");
    expect(popup.style.top).toBe("174px");
  });

  it("rounds the mobile popup relative to the Reader and clears stale desktop constraints", () => {
    const wasMobile = Platform.isMobile;
    Platform.isMobile = true;
    try {
      const root = document.createElement("div"), popup = document.createElement("div");
      root.append(popup);
      vi.spyOn(root, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 20, 300, 400));
      popup.style.bottom = "5px"; popup.style.right = "6px";
      positionHighlightPopup({ contentEl: root, hlPopup: popup }, new DOMRect(111.2, 100.2, 40.5, 30.4), 100.25, 50.25);
      expect(popup.style.left).toBe("71px");
      expect(popup.style.top).toBe("159px");
      expect(popup.style.bottom).toBe("");
      expect(popup.style.right).toBe("");
      expect(popup.classList.contains("obe-hl-popup-docked")).toBe(true);
    } finally { Platform.isMobile = wasMobile; }
  });

  it("always chooses yellow for the Note shortcut and distinguishes note presence", () => {
    const colorSource = findFunction("noteDefaultHighlightColor").getText(mainFile);
    const noteColor = new Function(
      "hlColors",
      `${colorSource}; return noteDefaultHighlightColor;`,
    )([
      { id: "blue" },
      { id: "yellow" },
    ]) as () => string;
    expect(noteColor()).toBe("yellow");

    const presenceSource = findFunction("highlightHasNote").getText(mainFile);
    const hasNote = new Function(`${presenceSource}; return highlightHasNote;`)() as (
      value: unknown,
    ) => boolean;
    expect(hasNote("  ")).toBe(true);
    expect(hasNote("")).toBe(true);
    expect(hasNote("a short thought")).toBe(true);
    expect(hasNote(undefined)).toBe(false);
  });

  it("uses the Note label and note-specific modal copy", () => {
    const modal = findClassExpression("ReaderNoteEditor").getText(mainFile);
    const adapter = findClassExpression("HighlightCommentModal").getText(mainFile);
    expect(adapter).toContain("new V3NoteEditor(initial, onDone, readerTheme, closeOptions)");
    expect(adapter).toContain("this.editor.onOpen()");
    expect(mainSource).toContain('uiText("Note")');
    expect(modal).toContain('uiText("Edit note")');
    expect(modal).toContain('uiText("Note")');
    expect(modal).toContain('uiText("Comments stay with highlights; clearing one removes only the comment.")');
    expect(modal).toContain("this._submitting");
    expect(modal).toContain("shouldClose === false");
    expect(modal).toContain("this._submit(textarea.value, false)");
    expect(modal).toContain("this.onDone(raw.trim())");
    expect(modal).toContain("applyReaderOverlayTheme(this.modalEl, this.readerTheme)");
    const popup = findFunction("addSelectionMoreButton").getText(mainFile);
    const noteFlow = findFunction("openAttachedNoteForView").getText(mainFile);
    expect(popup).not.toContain("openAttachedNoteForView(view, cur, editId, pending)");
    expect(noteFlow).toContain("openV3OriginalNote(");
    expect(noteFlow).toContain("saveV3OriginalSelection(view, pending, noteDefaultHighlightColor(), true)");
    expect(noteFlow).not.toContain("erRefreshHlPanel(view);\n        erOpenHlPanel(view);");
    const bar = findFunction("addSelectionBarButtons").getText(mainFile);
    expect(bar).toContain('addAction("obe-hl-note", "note", uiText("Note")');
    expect(bar).toContain("openAttachedNoteForView(view, current, editId, pending, opening)");
    expect(bar.indexOf("captureV3NoteOpening(view, current?.entry)")).toBeLessThan(bar.indexOf("view._hideHlPopup?.({ preservePending"));
    expect(popup).not.toContain('uiText("Create note")');
    expect(popup).not.toContain('uiText("As text into the book note")');
    expect(mainSource).not.toContain('setTitle(uiText("Comment on a highlight"))');
  });

  it("defers reader overlay commits and scopes reader themes to reader confirmations", () => {
    const confirm = findFunction("confirmHighlightAction").getText(mainFile);
    const defer = findFunction("deferReaderOverlayCommit").getText(mainFile);
    const noteRemoval = findFunction("removeNoteForView").getText(mainFile);
    const highlightRemoval = findFunction("removeHighlightForView").getText(mainFile);
    const noteModal = findClassExpression("ReaderNoteEditor").getText(mainFile);
    const confirmModal = findClassExpression("ConfirmModal").getText(mainFile);
    const themeHelper = findFunction("applyReaderOverlayTheme").getText(mainFile);

    expect(defer).toContain("requestAnimationFrame");
    expect(defer).toContain("readerMutationIsCurrent(view, state)");
    for (const token of ["--obe-bg", "--obe-text", "--obe-ui", "--obe-border", "--obe-accent", "--obe-muted"]) {
      expect(themeHelper).toContain(`\"${token}\"`);
    }
    expect(themeHelper).toContain("--modal-background");
    expect(themeHelper).toContain("modalEl.style.background");
    expect(noteModal).toContain("applyReaderOverlayTheme(this.modalEl, this.readerTheme)");
    expect(noteModal).not.toContain("this.contentEl.empty();");
    expect(confirm).toContain("readerTheme: resolveReaderTheme(view.plugin.settings)");
    expect(confirm).toContain("afterCommit: (commit, state) => deferReaderOverlayCommit(view, state, commit)");
    expect(confirm).toContain("options.action(actionOptions)");
    expect(noteRemoval).toContain('mutateV3OriginalHighlight(view, annotationId, "remove-note", options)');
    expect(highlightRemoval).toContain('presentSingleRemoval: true');
    expect(confirmModal).toContain("setDialogTheme(this.modalEl, options.readerTheme)");
    expect(confirmModal).toMatch(/if\s*\(this\.settled\)\s*return;/);
  });

  it("offers exactly two confirmed removal actions when a note exists", () => {
    const removal = findFunction("addHighlightRemovalItems").getText(mainFile);
    const noteStart = removal.indexOf("if (hasNote)");
    const noNoteStart = removal.indexOf("} else {", noteStart);
    const withNote = removal.slice(noteStart, noNoteStart);
    const withoutNote = removal.slice(noNoteStart);

    expect(withNote.match(/menu\.addItem/g)).toHaveLength(2);
    expect(withNote).toContain('uiText("Remove note")');
    expect(withNote).toContain('uiText("Remove highlight and note")');
    expect(withNote).toContain('titleKey: "Remove note?"');
    expect(withNote).toContain('titleKey: "Remove highlight and note?"');
    expect(withNote).toContain("removeNoteForView(view, annotationId, { entry, state, ...actionOptions })");
    expect(withNote).toContain("removeHighlightForView(view, annotationId, { combined: true, entry, state, ...actionOptions })");
    expect(withNote).not.toContain('uiText("Remove highlight")');

    expect(withoutNote.match(/menu\.addItem/g)).toHaveLength(1);
    expect(withoutNote).toContain('uiText("Remove highlight")');
    expect(withoutNote).not.toContain("ConfirmModal");
  });

  it("routes note-only and combined removal through V3 original highlight mutations", () => {
    const noteRemoval = findFunction("removeNoteForView").getText(mainFile);
    const highlightRemoval = findFunction("removeHighlightForView").getText(mainFile);
    expect(noteRemoval).toContain('mutateV3OriginalHighlight(view, annotationId, "remove-note", options)');
    expect(highlightRemoval).toContain('options.combined === true ? "remove-highlight-and-note" : "remove-highlight"');
    expect(highlightRemoval).toContain("presentSingleRemoval: true");
  });

  it("executes the two note removal actions and the direct no-note action", async () => {
    const calls: string[] = [];
    const confirmations: Array<Record<string, unknown>> = [];
    const removal = new Function(
      "isV3ReaderMode", "readerMutationState", "readerMutationIsCurrent", "highlightRowsForView",
      "uiText",
      "confirmHighlightAction",
      "runHighlightAction",
      "removeNoteForView",
      "removeHighlightForView",
      `${findFunction("addHighlightRemovalItems").getText(mainFile)}; return addHighlightRemovalItems;`,
    )(
      () => false, () => ({}), () => true, () => [],
      (key: string) => key,
      (_view: unknown, _id: string, options: Record<string, unknown>) => {
        confirmations.push(options);
        return Promise.resolve(true);
      },
      (_view: unknown, _id: string, action: () => Promise<unknown>) => Promise.resolve().then(action),
      () => {
        calls.push("note");
        return Promise.resolve({ status: "saved" });
      },
      (_view: unknown, _id: string, options?: { combined?: boolean }) => {
        calls.push(options?.combined ? "combined" : "highlight");
        return Promise.resolve({ status: "saved" });
      },
    ) as (
      menu: Record<string, unknown>,
      view: Record<string, unknown>,
      annotationId: string,
      hasNote: boolean,
    ) => boolean;

    const makeMenu = () => {
      const items: Array<{ title: string; click: () => void }> = [];
      const menu = {
        addSeparator: () => undefined,
        addItem: (build: (item: Record<string, unknown>) => void) => {
          const item = {
            title: "",
            click: () => undefined,
            setTitle(title: string) { this.title = title; return this; },
            setIcon() { return this; },
            setWarning() { return this; },
            onClick(click: () => void) {
              this.click = click;
              items.push(this);
              return this;
            },
          } as Record<string, unknown> & { title: string; click: () => void };
          build(item);
        },
      };
      return { menu: menu as Record<string, unknown>, items };
    };

    const withNote = makeMenu();
    expect(removal(withNote.menu, { app: {} }, "ann-1", true)).toBe(true);
    expect(withNote.items.map((item) => item.title)).toEqual(["Remove note", "Remove highlight and note"]);
    withNote.items[0]?.click();
    expect(confirmations[0]?.okKey).toBe("Remove note");
    await (confirmations[0]?.action as () => Promise<unknown>)();
    withNote.items[1]?.click();
    expect(confirmations[1]?.okKey).toBe("Remove highlight and note");
    await (confirmations[1]?.action as () => Promise<unknown>)();
    expect(calls).toEqual(["note", "combined"]);

    const withoutNote = makeMenu();
    expect(removal(withoutNote.menu, { app: {} }, "ann-2", false)).toBe(true);
    expect(withoutNote.items.map((item) => item.title)).toEqual(["Remove highlight"]);
    withoutNote.items[0]?.click();
    await Promise.resolve();
    expect(calls).toEqual(["note", "combined", "highlight"]);
  });

  it("rejects a removal query that no longer matches the clicked highlight and note", async () => {
    const bookId = "12345678-1234-4234-8234-123456789abc";
    const annotationId = "11111111-1234-4234-8234-123456789abc";
    const locator = { kind: "epub-text", payload: { href: "OPS/chapter.xhtml", range: { unit: "codepoint", start: 0, end: 5 },
      quote: { normalization: "nfc", exact: "quote", prefix: "", suffix: "" } } };
    const originalHash = `sha256:${"a".repeat(64)}`;
    const clicked = { annotationId, state: "consistent", entryHash: originalHash, locator, noteMarkdown: "clicked note" };
    const runRemoval = (clickedEntry: Record<string, unknown>, currentEntry: Record<string, unknown>, combined: boolean,
      capturedScope: Record<string, unknown> | null = null) => {
      const events: unknown[] = [];
      const matcherSource = ["v3EntryHasNote", "v3SameSelector", "v3RemovalTargetMatches"]
        .map((name) => findFunction(name).getText(mainFile)).join("\n");
      const remove = new Function(
        "captureV3StoredActionScope", "v3CurrentHighlightPresentation", "readCurrentV3Entry", "v3HostIsCurrent",
        "confirmV3Action", "applyV3Mutation", "g2Context", "setV3ReaderStatus", "clearV3Draft",
        `${matcherSource};${findFunction("removeV3Highlight").getText(mainFile)}; return removeV3Highlight;`,
      )(
        () => capturedScope, () => null,
        async () => { events.push("query"); return { ok: true, value: { projection: { book: { bookId } }, entry: currentEntry } }; },
        () => true,
        async () => { events.push("confirm"); return true; },
        async (_reader: unknown, _session: unknown, intent: Record<string, unknown>) => { events.push(["apply", intent]); return { ok: true }; },
        () => ({}),
        (_reader: unknown, message: string) => events.push(["status", message]),
        () => undefined,
      ) as (reader: Record<string, unknown>, entry: Record<string, unknown>, combined: boolean) => Promise<boolean>;
      const session = { currentGeneration: 1 };
      const reader = { _v3Session: session, _v3Closing: false, _v3Token: "host", _v3BookId: bookId };
      return { result: remove(reader, clickedEntry, combined), events };
    };

    const changed = runRemoval(clicked, { ...clicked, entryHash: `sha256:${"b".repeat(64)}`, noteMarkdown: "new note" }, true);
    await expect(changed.result).resolves.toBe(false);
    expect(changed.events).toEqual(["query", ["status", "Highlight changed; refresh and try again"]]);

    const unchanged = runRemoval(clicked, clicked, true);
    await expect(unchanged.result).resolves.toBe(true);
    expect(unchanged.events).toEqual(["query", "confirm", ["apply", expect.objectContaining({ kind: "remove-highlight-and-note",
      bookId, annotationId, expectedEntryHash: originalHash, confirmed: true })], ["status", "Highlight and note removed"]]);
    expect((unchanged.events[2] as [string, Record<string, unknown>])[1]).not.toHaveProperty("expectedBookHash");

    const capturedIntent = { kind: "remove-highlight-and-note", bookId, annotationId, expectedEntryHash: originalHash,
      expectedBookHash: `sha256:${"c".repeat(64)}`, confirmed: true };
    const captured = runRemoval(clicked, clicked, true, { projection: { book: { bookId } }, entry: clicked, intent: capturedIntent });
    await expect(captured.result).resolves.toBe(true);
    expect(captured.events).toEqual(["confirm", ["apply", capturedIntent], ["status", "Highlight and note removed"]]);

    const singleEntry = { ...clicked, noteMarkdown: null };
    const single = runRemoval(singleEntry, singleEntry, false);
    await expect(single.result).resolves.toBe(true);
    expect(single.events[1]).toEqual(["apply", expect.objectContaining({ kind: "remove-highlight", expectedEntryHash: originalHash })]);
    expect(single.events).not.toContain("confirm");
  });

  it("captures full Book proof for confirmed deletion from the painted click-time entry", () => {
    const bookId = "12345678-1234-4234-8234-123456789abc";
    const annotationId = "11111111-1234-4234-8234-123456789abc";
    const entryHash = `sha256:${"a".repeat(64)}`;
    const bookHash = `sha256:${"b".repeat(64)}`;
    const locator = { kind: "epub-text", payload: { href: "OPS/chapter.xhtml", range: { unit: "codepoint", start: 0, end: 5 },
      quote: { normalization: "nfc", exact: "quote", prefix: "", suffix: "" } } };
    const entry = { annotationId, state: "consistent", entryHash, color: "yellow", locator, noteMarkdown: "clicked note" };
    const projection = { book: { bookId, revision: 3, annotations: [{ annotationId, projectionState: "consistent", color: "yellow" }], tombstones: [] },
      entries: [entry], diagnostics: [], coverage: { bookHash } };
    const flow = { querySelector: () => null };
    const presentation = { projection, flow, paintedIds: new Set([annotationId]) };
    const reader = { _v3Session: { currentGeneration: 4 }, _v3Closing: false, _v3Projection: projection,
      pager: { flow }, plugin: { _v3BufferedHighlightViews: new Map() }, _v3Token: "host",
      _v3ProjectionRequest: 7, _v3HighlightPaintProof: {}, _v3HighlightNotificationVersion: 3 };
    const captureSource = ["v3EntryHasNote", "v3SameSelector", "captureV3StoredActionScope"]
      .map((name) => findFunction(name).getText(mainFile)).join("\n");
    const capture = new Function("V3_HIGHLIGHT_COLORS", "isProjectionCoverageV1",
      `${captureSource}; return captureV3StoredActionScope;`)({}, () => true) as (
        host: Record<string, unknown>, target: Record<string, unknown>, kind: string, color: unknown, shown: Record<string, unknown>,
      ) => { intent: Record<string, unknown> } | null;

    const stored = capture(reader, entry, "remove-highlight-and-note", undefined, presentation);
    expect(stored?.intent).toEqual({ kind: "remove-highlight-and-note", bookId, annotationId,
      confirmed: true, expectedBookHash: bookHash, expectedEntryHash: entryHash });
    expect(capture(reader, { ...entry, noteMarkdown: null }, "remove-highlight-and-note", undefined, presentation)).toBeNull();
    expect(capture(reader, entry, "remove-highlight", undefined, presentation)).toBeNull();
  });

  it("resolves confirmation cancellation and acceptance distinctly", async () => {
    let lastOptions: Record<string, (() => void) | undefined> = {};
    class FakeConfirmModal {
      opts: Record<string, (() => void) | undefined>;
      constructor(_app: unknown, opts: Record<string, (() => void) | undefined>) {
        this.opts = opts;
        lastOptions = opts;
      }
      open() {}
    }
    const confirm = new Function(
      "isV3ReaderMode", "ConfirmModal",
      "runHighlightAction",
      "resolveReaderTheme",
      `${findFunction("confirmHighlightAction").getText(mainFile)}; return confirmHighlightAction;`,
    )(
      () => false, FakeConfirmModal,
      (_view: unknown, _id: string, action: () => Promise<unknown>) => Promise.resolve().then(action),
      () => ({}),
    ) as (view: unknown, id: string, options: Record<string, unknown>) => Promise<boolean>;

    const cancelled = confirm({ app: {}, plugin: { settings: {} } }, "ann-1", {
      titleKey: "Remove note?",
      bodyKey: "The highlight will stay in the book.",
      okKey: "Remove note",
      action: () => Promise.resolve({ status: "saved" }),
      errorKey: "Could not remove the note",
    });
    lastOptions.onNo?.();
    await expect(cancelled).resolves.toBe(false);

    const accepted = confirm({ app: {}, plugin: { settings: {} } }, "ann-2", {
      titleKey: "Remove note?",
      bodyKey: "The highlight will stay in the book.",
      okKey: "Remove note",
      action: () => Promise.resolve({ status: "saved" }),
      errorKey: "Could not remove the note",
    });
    lastOptions.onYes?.();
    await expect(accepted).resolves.toBe(true);
  });

  it("preserves selection when More opens and avoids cleanup on direct highlight clicks", () => {
    const popup = findFunction("addSelectionMoreButton").getText(mainFile);
    expect(popup).toContain("clearNativeSelection: false, clearSelectionPaint: false");
    expect(popup).toContain("preservePending: Boolean(pending)");
    expect(popup).not.toContain("selOf(view.areaEl)?.removeAllRanges()");
    expect(findFunction("openHighlightEdit").getText(mainFile)).toContain("openStoredHighlightEditWhenReady(host, id)");
    expect(findFunction("hidePopupImpl").getText(mainFile)).toContain("clearNativeSelection = true, clearSelectionPaint = true, preservePending = false");
  });

  it("shares the removal menu between both reader panels and the popup", () => {
    const highlightsList = findFunction("buildHighlightsList").getText(mainFile);
    expect(highlightsList).toContain("addHighlightRemovalItems(menu, host, row.id, highlightHasNote(row.comment))");
    expect(highlightsList).toContain("showHighlightRemovalMenu(host, row.id, true, event)");
    expect(highlightsList).toContain("openAttachedNoteForView(host, row, row.id, null)");
    expect(findFunction("addSelectionMoreButton").getText(mainFile)).toContain("addHighlightRemovalItems(menu, view, editId, highlightHasNote(current.comment))");
    expect(findClassExpression("ReaderView").getText(mainFile)).not.toContain('uiText("Create new note")');
    expect(findClassExpression("ReaderModal").getText(mainFile)).not.toContain('uiText("Create note")');
  });

  it("keeps the new labels translated in both production UI catalogs", () => {
    expect(RU_UI_CATALOG.Note).toBe("Заметка");
    expect(ZH_CN_UI_CATALOG.Note).toBe("札记");
    expect(RU_UI_CATALOG["Remove note"]).toBe("Удалить заметку");
    expect(ZH_CN_UI_CATALOG["Remove note"]).toBe("移除札记");
    expect(RU_UI_CATALOG["Remove highlight and note"]).toBe("Снять выделение и заметку");
    expect(ZH_CN_UI_CATALOG["Remove highlight and note"]).toBe("移除高亮和札记");
    expect(RU_UI_CATALOG["The highlight will stay in the book."]).toBe("Выделение останется в книге.");
    expect(ZH_CN_UI_CATALOG["The highlight will stay in the book."]).toBe("高亮将保留在书中。");
    expect(RU_UI_CATALOG["Could not save the note"]).toBe("Не удалось сохранить заметку");
    expect(ZH_CN_UI_CATALOG["Could not save the note"]).toBe("无法保存札记");
  });

  it("retires standalone highlight-note writers and legacy AI/export modals", () => {
    expect(mainSource).not.toContain("NoteTitleModal");
    expect(mainSource).not.toContain("createNoteFromSelection");
    expect(mainSource).not.toContain("exportHighlightsSeparate");
    expect(mainSource).not.toContain("AiExplainModal");
    expect(mainSource).not.toContain("HighlightExportModal");
    expect(mainSource).not.toContain("createNoteFromPdfPage");

    const translate = findClassExpression("TranslateModal").getText(mainFile);
    expect(translate).not.toContain("To a note");
    expect(translate).not.toContain("createNoteFromSelection");
    expect(translate).toContain("Copy translation");
  });

  it("keeps desktop actions flat and gives mobile popup its own layers", () => {
    const bar = findFunction("addSelectionBarButtons").getText(mainFile);
    expect(bar).toContain("for (const color of hlColors)");
    expect(bar).toContain('addAction("obe-hl-copy", "copy", uiText("Copy text")');
    expect(bar).toContain('addAction("obe-hl-note", "note", uiText("Note")');

    const desktopMore = findFunction("addSelectionMoreButton").getText(mainFile);
    expect(desktopMore).not.toContain('uiText("Copy text")');
    expect(desktopMore).not.toContain("for (const color of hlColors)");
    expect(desktopMore).toContain('uiText("Copy as quote")');
    expect(desktopMore).not.toContain('Break this passage down');
    expect(desktopMore).toContain('uiText("Translate")');
    expect(bar).not.toContain("addAiBtn");

    const mobilePopup = findFunction("renderMobileHighlightPopup").getText(mainFile);
    const mobilePrimary = findFunction("addMobileHighlightPrimaryActions").getText(mainFile);
    expect(mobilePopup).toContain('level === "root"');
    expect(mobilePopup).toContain('level === "colors"');
    expect(mobilePopup).toContain('level === "removal"');
    expect(mobilePopup).toContain('level === "more"');
    expect(mobilePrimary).toContain('uiText("Highlight")');
    expect(mobilePrimary).toContain('uiText("Remove")');
    expect(mobilePrimary).toContain('uiText("More")');
    expect(mobilePopup).toContain('uiText("Copy text")');
    expect(mobilePopup).toContain('uiText("Copy as quote")');
    expect(mobilePopup).not.toContain('uiText("Back")');

    const readerFrame = findFunction("createReaderFrame").getText(mainFile);
    expect(readerFrame).toContain("bindMobileHighlightPopupKeyboard");
  });

  it("uses valid icon names in the mobile popup without changing desktop menu icons", () => {
    const mobilePrimary = findFunction("addMobileHighlightPrimaryActions").getText(mainFile);
    const mobilePopup = findFunction("renderMobileHighlightPopup").getText(mainFile);
    const desktopMore = findFunction("addSelectionMoreButton").getText(mainFile);
    const desktopRemoval = findFunction("addHighlightRemovalItems").getText(mainFile);

    expect(mobilePrimary).toContain('uiText(target.hasNote ? "Edit note" : "Note"), "note"');
    expect(mobilePrimary).toContain('uiText("Remove"), "trash"');
    expect(mobilePrimary).toContain('uiText("More"), "more"');
    expect(mobilePrimary).not.toContain('"message-square"');
    expect(mobilePrimary).not.toContain('"trash-2"');
    expect(mobilePrimary).not.toContain('"chevron-right"');

    expect(mobilePopup).toContain('uiText("Remove note"), "trash"');
    expect(mobilePopup).toContain('uiText("Remove highlight and note"), "trash"');
    expect(mobilePopup).toContain('uiText("Remove highlight"), "trash"');
    expect(mobilePopup).toContain('uiText("Translate"), "translate"');
    expect(mobilePopup).not.toContain('"eraser"');
    expect(mobilePopup).not.toContain('"trash-2"');
    expect(mobilePopup).not.toContain('"languages"');

    expect(desktopMore).toContain('setIcon("languages")');
    expect(desktopRemoval).toContain('setIcon("eraser")');
    expect(desktopRemoval).toContain('setIcon("trash-2")');
  });

  it("keeps four mobile color choices semantic and accessible", () => {
    const colorsStart = mainSource.indexOf("const hlColors =");
    const colorsEnd = mainSource.indexOf("]);", colorsStart);
    if (colorsStart < 0 || colorsEnd < 0) throw new Error("highlight colors missing");
    const colorDefinitions = mainSource.slice(colorsStart, colorsEnd);
    const mobilePopup = findFunction("renderMobileHighlightPopup").getText(mainFile);
    const button = findFunction("mobileHighlightPopupButton").getText(mainFile);

    expect(colorDefinitions.split("{ id: ").length - 1).toBe(4);
    expect(mobilePopup).toContain("for (const color of hlColors)");
    expect(mobilePopup).toContain('colorId: color.id, checked: next.color === color.id, showLabel: false');
    expect(button).toContain('options.colorId ? "menuitemradio" : "menuitem"');
    expect(button).toContain('dot.style.background = resolveHighlightCss(options.colorId)');
    expect(button).toContain('button.setAttribute("aria-checked", options.checked ? "true" : "false")');
    expect(button).toContain('button.addClass("is-checked")');
  });
});
