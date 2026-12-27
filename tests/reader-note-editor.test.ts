import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { combinedRuntimeSource as source } from "./helpers/runtime-sources";
import * as readerUi from "../src/reader-ui";
import { setSdkIcon } from "./helpers/obsidian-icons";
import { activeTocItemIndex } from "../src/epub-toc";
import { isComposingKey } from "../src/keyboard-composition";
import { createEl } from "../src/document-elements";

const file = ts.createSourceFile("main.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function statement(name: string): string {
  const found = file.statements.find(node => (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node))
    ? node.name?.text === name
    : ts.isVariableStatement(node) && node.declarationList.declarations.some(value => value.name.getText(file) === name));
  if (!found) throw new Error(`missing actual main implementation ${name}`);
  return found.getText(file);
}
const descriptors = new Map<string, PropertyDescriptor | undefined>();
const cleanups: Array<() => void> = [];
function drag(header: HTMLElement, distance = 90): void {
  const pointer = (type: string, y: number) => Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 20, clientY: y }), { pointerId: 4, isPrimary: true });
  header.dispatchEvent(pointer("pointerdown", 20));
  document.dispatchEvent(pointer("pointermove", 20 + distance));
  document.dispatchEvent(pointer("pointerup", 20 + distance));
}
beforeEach(() => {
  const helpers: Record<string, (this: HTMLElement, ...args: any[]) => any> = {
    empty() { this.replaceChildren(); }, setText(text) { this.textContent = text; return this; },
    addClass(...names) { this.classList.add(...names); }, removeClass(...names) { this.classList.remove(...names); },
    createDiv(options = "") { return helpers.createEl.call(this, "div", typeof options === "string" ? { cls: options } : options); },
    createSpan(options = {}) { return helpers.createEl.call(this, "span", typeof options === "string" ? { cls: options } : options); },
    createEl(tag, options = {}) {
      const child = this.ownerDocument.createElement(tag);
      if (options.cls) child.className = options.cls;
      if (options.text !== undefined) child.textContent = options.text;
      if (options.type) child.setAttribute("type", options.type);
      this.append(child); return child;
    },
  };
  for (const [name, value] of Object.entries(helpers)) {
    descriptors.set(name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name));
    Object.defineProperty(HTMLElement.prototype, name, { configurable: true, value });
  }
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  for (const [name, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
    else delete (HTMLElement.prototype as any)[name];
  }
  descriptors.clear(); document.body.replaceChildren(); vi.useRealTimers(); vi.restoreAllMocks();
});
class SdkModal {
  modalEl = document.createElement("div"); contentEl = document.createElement("div");
  constructor() { this.modalEl.append(this.contentEl); }
  onOpen() {} onClose() {}
  open() { document.body.append(this.modalEl); this.onOpen(); }
  close() { this.modalEl.remove(); this.onClose(); }
}
class ShortcutScope {
  bindings: Array<{ modifiers: string[] | null; key: string | null; callback: (event: KeyboardEvent) => unknown }> = [];
  constructor(public parent?: ShortcutScope) {}
  register(modifiers: string[] | null, key: string | null, callback: (event: KeyboardEvent) => unknown) {
    const binding = { modifiers, key, callback }; this.bindings.push(binding); return binding;
  }
  unregister(binding: ShortcutScope["bindings"][number]) { const at = this.bindings.indexOf(binding); if (at >= 0) this.bindings.splice(at, 1); }
}
function shortcutHost(mac = false) {
  const scope = new ShortcutScope(), stack = [scope], blocked = vi.fn();
  scope.register(["Mod"], "Enter", () => { blocked(); return false; });
  const keymap = {
    pushScope: vi.fn((owner: ShortcutScope) => { stack.push(owner); }),
    popScope: vi.fn((owner: ShortcutScope) => { const at = stack.indexOf(owner); if (at >= 0) stack.splice(at, 1); }),
  };
  const dispatch = (event: KeyboardEvent) => {
    for (let owner: ShortcutScope | undefined = stack.at(-1); owner; owner = owner.parent) {
      const binding = owner.bindings.find(candidate => (candidate.key === null || candidate.key === event.key)
        && (candidate.modifiers === null || candidate.modifiers.includes("Mod") && (mac ? event.metaKey : event.ctrlKey) && !event.altKey && !event.shiftKey));
      if (!binding) continue;
      const handled = binding.callback(event);
      if (handled === false) { event.preventDefault(); event.stopPropagation(); return; }
      if (handled === true) return;
    }
  };
  // Public SDK scope-order port, not an assertion about the unknown Native
  // interceptor: a matching root shortcut can stop window→document delivery.
  window.addEventListener("keydown", dispatch, true);
  cleanups.push(() => window.removeEventListener("keydown", dispatch, true));
  return { app: { scope, keymap }, stack, blocked };
}
function implementations() {
  const dependencies: Record<string, any> = {
    Modal: SdkModal, Scope: ShortcutScope, isComposingKey, createEl, uiText: (key: string) => key, setIcon: setSdkIcon,
    createReaderSheetUi: Reflect.get(readerUi, "createReaderSheetUi"),
    subscribeUiLocale: () => () => {}, applyReaderOverlayTheme: vi.fn(),
    autoFocus: (element: HTMLElement) => element.focus(), blurOnTapOutside: vi.fn(),
    captureUiState: () => ({}), restoreUiState: vi.fn(), invokeV3UiAction: (action: () => unknown) => action(),
    getIntlLocale: () => "en", Notice: vi.fn(),
    isMobileHost: (app?: { isMobile?: boolean }) => app?.isMobile === true,
    hlColors: [{ id: "yellow", css: "#fedc12" }, { id: "green", css: "#00cc33" }],
  };
  const names = ["makeEl", "v3ReaderIcon", "V3NoteEditor", "V3HighlightCommentModal", "V3ReaderNoteSheet"];
  return Function(...Object.keys(dependencies), `${names.map(statement).join("\n")}; return { v3ReaderIcon, V3NoteEditor, V3HighlightCommentModal, V3ReaderNoteSheet };`)(...Object.values(dependencies));
}
function editor(initial = "original", onDone = vi.fn((): any => true), extra: Record<string, unknown> = {}, app?: unknown) {
  const { V3ReaderNoteSheet } = implementations();
  const root = document.createElement("div"); root.classList.add("obe-reader-v2"); document.body.append(root);
  const reader: any = { app, contentEl: root, _v3Token: 1, plugin: {}, _v3Keyboard: { prepare: vi.fn(), overlayChanged: vi.fn() } };
  reader.leaf = { view: reader };
  const closed = vi.fn();
  let sheet: any;
  sheet = new V3ReaderNoteSheet(reader, initial, onDone, null, {
    confirmDirtyExit: true, isDirty: (value: string) => value !== initial,
    isCurrent: () => reader._readerUiNoteModal === sheet && reader.leaf.view === reader,
    onClosed: closed, ...extra,
  }, { excerpt: "Actual quoted passage", color: "green", createdAt: "2026-10-20T12:00:00.000Z" });
  reader._readerUiNoteModal = sheet; reader._readerUiOverlay = { root: sheet.modalEl };
  sheet.open(); cleanups.push(() => sheet._closeNow());
  return { sheet, root, reader, onDone, closed, field: () => sheet.contentEl.querySelector("textarea") as HTMLTextAreaElement };
}

describe("note-specific shared editor and Reader-owned sheet", () => {
  it("mounts a real root sheet with actual quote/time/check and prepares before focus, never reparents SDK modal", () => {
    const f = editor();
    expect(f.sheet.modalEl.parentElement).toBe(f.root);
    expect(f.sheet.modalEl.classList.contains("obe-reader-note-sheet")).toBe(true);
    expect(f.sheet.modalEl.classList.contains("obe-reader-sheet")).toBe(true);
    expect(f.root.querySelector(".obe-reader-note-quote")?.textContent).toBe("Actual quoted passage");
    expect(f.root.querySelector("time")?.getAttribute("datetime")).toBe("2026-10-20T12:00:00.000Z");
    const title = f.root.querySelector(".obe-reader-note-header-title.obe-reader-sheet-title");
    expect(title?.querySelector("span")?.textContent).toBe("Edit note");
    const done = f.root.querySelector<HTMLButtonElement>(".obe-reader-note-done")!;
    expect(done.classList.contains("obe-reader-sheet-action")).toBe(true);
    expect(done.classList.contains("obe-reader-sheet-primary")).toBe(true);
    expect(done.querySelector("svg path")).not.toBeNull();
    expect(f.root.querySelector(".obe-setup-hint")).toBeNull();
    const footer = f.root.querySelector<HTMLElement>(".obe-reader-sheet-footer")!;
    expect(footer.hidden).toBe(true); expect(footer.querySelector("button")).toBeNull();
    expect(footer.classList.contains("obe-setup-foot")).toBe(false);
    expect(f.root.querySelector(".obe-reader-note-cancel")).toBeNull();
    expect(Array.from(f.root.querySelectorAll("button")).some(button => (button.textContent || "").trim() === "Cancel")).toBe(false);
    expect(f.reader._v3Keyboard.prepare).toHaveBeenCalled(); expect(document.activeElement).toBe(f.field());
  });
  it("shows the visible note label, live save state and keyboard guidance without replacing the field", async () => {
    let settle!: (result: boolean) => void;
    const done = vi.fn(() => new Promise<boolean>(resolve => { settle = resolve; }));
    const f = editor("original", done), field = f.field();
    const label = f.root.querySelector<HTMLLabelElement>(".obe-reader-note-field-label")!;
    const status = f.root.querySelector<HTMLElement>(".obe-reader-note-status")!;
    expect(label?.textContent).toBe("My note");
    expect(label?.htmlFor).toBe(field.id);
    expect(field.getAttribute("aria-describedby")).toBe(status?.id);
    expect(status?.getAttribute("role")).toBe("status");
    expect(status?.textContent).toContain("Ctrl / ⌘ + Enter");
    expect(status?.textContent).toContain("Esc");
    expect(f.root.querySelector(".obe-reader-note-done")?.getAttribute("aria-keyshortcuts")).toBe("Control+Enter Meta+Enter");
    field.value = "  keep the complete draft\n  "; field.dispatchEvent(new Event("input", { bubbles: true }));
    expect(status.textContent).toContain("Not saved yet");
    f.sheet.complete(); expect(status.textContent).toContain("Saving changes…");
    settle(false); await Promise.resolve(); await Promise.resolve();
    expect(f.field()).toBe(field); expect(field.value).toBe("  keep the complete draft\n  ");
    expect(status.textContent).toContain("Your edits are kept in this panel.");
    expect(f.root.querySelector(".obe-reader-note-feedback")?.textContent).toBe("Could not save the note");
    f.sheet.refreshLocale(); expect(f.field()).toBe(field);
    expect(status.textContent).toContain("Your edits are kept in this panel.");
  });

  it("omits touch-device keyboard guidance while keeping live save feedback", async () => {
    let settle!: (result: boolean) => void;
    const f = editor("", vi.fn(() => new Promise<boolean>(resolve => { settle = resolve; })), {}, { isMobile: true });
    const status = f.root.querySelector<HTMLElement>(".obe-reader-note-status")!;
    expect(status.getAttribute("role")).toBe("status");
    expect(status.textContent).toBe("");
    const field = f.field();
    field.value = "New note";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    expect(status.textContent).toBe("Not saved yet");
    f.sheet.complete();
    expect(status.textContent).toBe("Saving changes…");
    settle(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(status.textContent).toBe("Your edits are kept in this panel.");
    expect(f.root.querySelector(".obe-reader-note-feedback")?.textContent).toBe("Could not save the note");
    expect(f.field().value).toBe("New note");
  });

  it.each(["failed", "cancelled", "rejected"] as const)("locks the captured submit field during preflight and unlocks the same raw field on %s", async outcome => {
    let resolve!: (value: boolean | null) => void, reject!: (error: Error) => void;
    const pending = new Promise<boolean | null>((yes, no) => { resolve = yes; reject = no; });
    const done = vi.fn((): any => pending), f = editor("saved", done), field = f.field();
    const raw = "  captured original A 中文\n\n";
    field.value = raw; field.dispatchEvent(new Event("input", { bubbles: true }));
    f.sheet.complete();
    expect(field.readOnly).toBe(true); expect(f.sheet._submitting).toBe(true);
    expect(done).toHaveBeenCalledExactlyOnceWith(raw.trim());
    const consoleError = outcome === "rejected" ? vi.spyOn(console, "error").mockImplementation(() => {}) : null;
    if (outcome === "rejected") reject(new Error("controlled save rejection"));
    else resolve(outcome === "cancelled" ? null : false);
    await Promise.resolve(); await Promise.resolve();
    expect(f.sheet._closed).toBe(false); expect(f.sheet._submitting).toBe(false);
    expect(f.field()).toBe(field); expect(field.readOnly).toBe(false); expect(field.value).toBe(raw);
    expect(f.sheet._noteSubmitOutcome).toBe(outcome === "cancelled" ? "cancelled" : "failed");
    if (consoleError) expect(consoleError).toHaveBeenCalled();
    const next = "  newly edited B after the failed submit\n";
    field.value = next; field.dispatchEvent(new Event("input", { bubbles: true }));
    done.mockImplementation(() => true); f.sheet.complete();
    expect(done).toHaveBeenCalledTimes(2); expect(done).toHaveBeenLastCalledWith(next.trim());
    expect(f.closed).toHaveBeenCalledOnce();
  });

  it.each(["success", "failed"] as const)("schema1 registers the original application before UI handoff and joins %s once", async outcome => {
    // Ordering coverage for the actual schema1 Root. The lifecycle-only
    // preflight cases are not portable here and must not pull Book2 back in.
    let finish!: (value: unknown) => void;
    const application = new Promise(resolve => { finish = resolve; }), order: string[] = [];
    const session = { currentGeneration: 1, supportsBufferedWrites: false,
      apply: vi.fn(() => { order.push("apply"); return application; }) };
    const reader = { _v3Session: session, _v3Token: 1, _v3IntentToken: 1, plugin: {}, _v3Projection: { book: { schemaVersion: 1 } } };
    const state = { depth: 0, refreshQueued: false };
    const save: { application?: Promise<unknown>; onDispatched?: () => void } = {};
    const onDispatched = vi.fn(() => { order.push("handoff"); expect(save.application).toBe(application); });
    save.onDispatched = onDispatched;
    const refresh = vi.fn(async () => true);
    const dependencies = { v3MutationState: () => state,
      v3HostIsCurrent: () => true, v3NoteRequestOwner: (owner: unknown) => owner,
      readerDataCommandForIntent: (intent: unknown) => intent, g2Context: () => ({}),
      refreshV3MutationProjection: refresh, queueV3ProjectionRefresh: vi.fn(), setV3ReaderStatus: vi.fn(),
      notifyV3HighlightUi: vi.fn(), v3CurrentHighlightPresentation: vi.fn(), console };
    const mutate = Function(...Object.keys(dependencies), `${statement("applyV3Mutation")}; return applyV3Mutation;`)(...Object.values(dependencies));
    const work = mutate(reader, session, { kind: "set-note" }, "schema1-dispatch-order", undefined, () => true, null, null, save);
    expect(order).toEqual(["apply", "handoff"]);
    expect(session.apply).toHaveBeenCalledOnce(); expect(onDispatched).toHaveBeenCalledOnce();
    expect(save.application).toBe(application);
    let settled = false; void work.then(() => { settled = true; });
    await Promise.resolve(); expect(settled).toBe(false);
    const receipt = outcome === "success" ? { ok: true, value: { kind: "note-updated" } }
      : { ok: false, error: { code: "failed", message: "controlled original application failure" } };
    finish(receipt);
    expect(await work).toBe(receipt);
    expect(save.application).toBe(application);
    expect(session.apply).toHaveBeenCalledOnce(); expect(onDispatched).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledTimes(outcome === "success" ? 1 : 0);
    expect(state.depth).toBe(0);
  });

  it("suspends only presentation and its focused shortcut scope until the real failed completion", async () => {
    let finish!: (value: boolean) => void;
    const done = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const sdk = shortcutHost();
    const f = editor("original", done, { onSuspend: () => { f.reader._readerUiOverlay = null; } }, sdk.app);
    const field = f.field(), raw = "    background raw draft\n\n";
    field.value = raw; field.dispatchEvent(new Event("input", { bubbles: true }));
    f.sheet.complete();
    expect(f.sheet.suspendForSave()).toBe(true);
    expect(f.sheet.contentEl.hidden).toBe(true); expect(f.sheet._closed).toBe(false);
    expect(f.sheet._answered).toBe(false); expect(f.sheet._submitting).toBe(true);
    expect(f.closed).not.toHaveBeenCalled(); expect(f.field()).toBe(field); expect(field.value).toBe(raw);
    expect(f.reader._readerUiOverlay).toBeNull();
    expect(sdk.app.keymap.popScope).toHaveBeenCalledOnce(); expect(sdk.stack).toEqual([sdk.app.scope]);
    f.sheet.complete(); expect(done).toHaveBeenCalledOnce();
    finish(false); await Promise.resolve(); await Promise.resolve();
    expect(f.sheet._closed).toBe(true); expect(f.sheet._answered).toBe(false);
    expect(f.closed).toHaveBeenCalledOnce(); expect(done).toHaveBeenCalledExactlyOnceWith(raw.trim());
    expect(sdk.app.keymap.popScope).toHaveBeenCalledOnce();
  });

  it.each(["untouched", "foreign-focus", "foreign-selection", "navigation", "scroll", "gesture", "position", "intent", "new-overlay", "close-request", "resume-error"] as const)("returns the same failed sheet only for an untouched Reader (%s)", async change => {
    document.getSelection()?.removeAllRanges();
    let finish!: (value: boolean) => void;
    const done = vi.fn((): any => new Promise<boolean>(resolve => { finish = resolve; }));
    const sdk = shortcutHost();
    let f: ReturnType<typeof editor>;
    const resumeError = new Error("controlled presentation return error");
    const consoleError = change === "resume-error" ? vi.spyOn(console, "error").mockImplementation(() => {}) : null;
    const resume = vi.fn(() => {
      if (change === "resume-error") throw resumeError;
      f.reader._readerUiOverlay = { root: f.sheet.contentEl }; return true;
    });
    f = editor("original", done, { onResume: resume, onSuspend: () => {
      f.reader._readerUiOverlay = null; f.reader._readerUi.menuButton.focus();
    } }, sdk.app);
    const menuButton = document.createElement("button"), clip = document.createElement("div");
    f.root.append(menuButton, clip);
    f.reader._readerUi = { menuButton, interactionEpoch: 0 };
    f.reader.pager = { spread: 0, clip };
    f.reader._v3IntentToken = 1; f.reader._v3PositionAttempt = {};
    const field = f.field(), raw = "  same raw draft 中文\n\n";
    field.value = raw; field.dispatchEvent(new Event("input", { bubbles: true }));
    f.sheet.complete(); expect(f.sheet.suspendForSave()).toBe(true);
    expect(document.activeElement).toBe(menuButton); expect(f.sheet.contentEl.hidden).toBe(true);
    if (change === "foreign-focus") {
      const other = document.createElement("input"); document.body.append(other); other.focus();
    } else if (change === "foreign-selection") {
      const other = document.createElement("p"); other.textContent = "foreign selected text"; document.body.append(other);
      const range = document.createRange(); range.selectNodeContents(other);
      document.getSelection()!.removeAllRanges(); document.getSelection()!.addRange(range);
      expect(document.getSelection()!.isCollapsed).toBe(false);
      expect(document.getSelection()!.toString()).toBe("foreign selected text");
    } else if (change === "navigation") f.reader.pager.spread++;
    else if (change === "scroll") clip.scrollTop = 80;
    else if (change === "gesture") f.reader._selectionGestureActive = true;
    else if (change === "position") f.reader._v3PositionAttempt = {};
    else if (change === "intent") f.reader._v3IntentToken++;
    else if (change === "new-overlay") f.reader._readerUiOverlay = { root: document.createElement("div") };
    else if (change === "close-request") f.reader._readerUiCloseRequest = {};
    const focus = document.activeElement, selection = document.getSelection()?.toString();
    finish(false); await Promise.resolve(); await Promise.resolve();
    expect(done).toHaveBeenCalledExactlyOnceWith(raw.trim());
    expect(field.value).toBe(raw); expect(f.sheet._submitting).toBe(false);
    if (change === "untouched") {
      expect(resume).toHaveBeenCalledOnce(); expect(f.sheet._closed).toBe(false);
      expect(f.sheet.contentEl.hidden).toBe(false); expect(f.reader._readerUiOverlay?.root).toBe(f.sheet.contentEl);
      expect(f.field()).toBe(field); expect(document.activeElement).toBe(field);
      expect(f.root.querySelector(".obe-reader-note-feedback")?.textContent).toBe("Could not save the note");
      expect(f.root.querySelector(".obe-reader-note-status")?.textContent).toContain("Your edits are kept in this panel.");
      expect(sdk.app.keymap.pushScope).toHaveBeenCalledTimes(2);
      done.mockImplementation(() => true); f.sheet.complete();
      expect(done).toHaveBeenCalledTimes(2); expect(f.closed).toHaveBeenCalledOnce();
    } else {
      if (change === "resume-error") {
        expect(resume).toHaveBeenCalledOnce();
        expect(consoleError).toHaveBeenCalledWith("GlossTrail: could not restore failed note editor", resumeError);
      } else expect(resume).not.toHaveBeenCalled();
      expect(f.sheet._closed).toBe(true);
      expect(f.closed).toHaveBeenCalledOnce(); expect(document.activeElement).toBe(focus);
      expect(document.getSelection()?.toString()).toBe(selection);
      expect(sdk.app.keymap.pushScope).toHaveBeenCalledOnce();
    }
  });

  it.each([false, true])("keeps cancelled removal distinct from failed saving (async=%s)", async asynchronous => {
    const done = vi.fn((): any => asynchronous ? Promise.resolve(null) : null);
    const f = editor("saved note", done), field = f.field();
    field.value = "  \n  "; field.dispatchEvent(new Event("input", { bubbles: true }));
    f.sheet.complete(); await Promise.resolve(); await Promise.resolve();
    expect(done).toHaveBeenCalledOnce(); expect(done).toHaveBeenCalledWith("");
    expect(f.closed).not.toHaveBeenCalled(); expect(f.sheet._answered).toBe(false);
    expect(f.sheet._submitting).toBe(false); expect(f.field()).toBe(field); expect(field.value).toBe("  \n  ");
    expect(f.root.querySelector(".obe-reader-note-feedback")).toBeNull();
    expect(f.root.querySelector<HTMLButtonElement>(".obe-reader-note-done")!.disabled).toBe(false);
    expect(f.root.querySelector(".obe-reader-note-status")?.textContent).toContain("Your edits are kept in this panel.");
    done.mockImplementation(() => true);
    field.value = "a later intentional save"; field.dispatchEvent(new Event("input", { bubbles: true }));
    f.sheet.complete(); await Promise.resolve(); await Promise.resolve();
    expect(done).toHaveBeenCalledTimes(2); expect(f.closed).toHaveBeenCalledOnce();
  });

  it("returns a cancelled removal outcome before any mutation or recovery capture", async () => {
    const entry = { annotationId: "note-id", entryHash: "expected-hash" };
    const confirm = vi.fn(async () => false), mutate = vi.fn(), recovery = vi.fn(), status = vi.fn();
    const read = vi.fn(async () => ({ ok: true, value: { entry } }));
    const dependencies = { v3HostIsCurrent: () => true, readCurrentV3Entry: read, v3EntryHasNote: () => true,
      confirmV3Action: confirm, applyV3Mutation: mutate, captureV3RemovedNoteRecovery: recovery, setV3ReaderStatus: status };
    const remove = Function(...Object.keys(dependencies), `${statement("removeV3Note")}; return removeV3Note;`)(...Object.values(dependencies));
    const reader = { _v3Session: { currentGeneration: 2 }, _v3Token: 7, plugin: {} };
    expect(await remove(reader, entry)).toBeNull();
    expect(confirm).toHaveBeenCalledOnce(); expect(read).toHaveBeenCalledOnce();
    expect(mutate).not.toHaveBeenCalled(); expect(recovery).not.toHaveBeenCalled(); expect(status).not.toHaveBeenCalled();
  });

  it.each(["ctrlKey", "metaKey"] as const)("the delivered %s+Enter uses the existing shared completion path", async modifier => {
    const f = editor(); f.field().value = "keyboard save";
    const event = new KeyboardEvent("keydown", { key: "Enter", [modifier]: true, bubbles: true, cancelable: true });
    f.field().dispatchEvent(event); await Promise.resolve(); await Promise.resolve();
    expect(event.defaultPrevented).toBe(true); expect(f.onDone).toHaveBeenCalledOnce();
    expect(f.onDone).toHaveBeenCalledWith("keyboard save"); expect(f.closed).toHaveBeenCalledOnce();
  });

  it.each([false, true])("F06 completes through the editor SDK scope before a root shortcut blocks DOM delivery (mac=%s)", async mac => {
    const sdk = shortcutHost(mac), f = editor("original", vi.fn((): any => true), {}, sdk.app);
    f.field().value = "  SDK keyboard save 中文  ";
    const reachedDocument = vi.fn(); document.addEventListener("keydown", reachedDocument, true);
    cleanups.push(() => document.removeEventListener("keydown", reachedDocument, true));
    const control = new KeyboardEvent("keydown", { key: "End", ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true });
    f.field().dispatchEvent(control); expect(reachedDocument).toHaveBeenCalledOnce(); expect(control.defaultPrevented).toBe(false);
    const event = new KeyboardEvent("keydown", { key: "Enter", ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true });
    f.field().dispatchEvent(event); await Promise.resolve(); await Promise.resolve();
    expect(reachedDocument).toHaveBeenCalledOnce(); expect(event.defaultPrevented).toBe(true);
    expect(sdk.blocked).not.toHaveBeenCalled(); expect(f.onDone).toHaveBeenCalledOnce();
    expect(f.onDone).toHaveBeenCalledWith("SDK keyboard save 中文"); expect(f.closed).toHaveBeenCalledOnce();
    expect(sdk.app.keymap.popScope).toHaveBeenCalledOnce(); expect(sdk.stack).toEqual([sdk.app.scope]);
  });
  it("F06 guards IME/repeat and pending saves, retains failures, and retries through the same completion path", async () => {
    const sdk = shortcutHost(); let settle!: (value: boolean) => void;
    const onDone = vi.fn((): any => new Promise<boolean>(resolve => { settle = resolve; }));
    const f = editor("original", onDone, {}, sdk.app), field = f.field(); field.value = "  exact raw draft 中文\n  ";
    const enter = (repeat = false) => { const event = new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, repeat, bubbles: true, cancelable: true }); field.dispatchEvent(event); return event; };
    field.dispatchEvent(new Event("compositionstart")); expect(enter().defaultPrevented).toBe(false); expect(onDone).not.toHaveBeenCalled();
    field.dispatchEvent(new Event("compositionend")); expect(enter(true).defaultPrevented).toBe(true); expect(onDone).not.toHaveBeenCalled();
    enter(); enter(); enter(true); expect(onDone).toHaveBeenCalledOnce(); expect(f.sheet._submitting).toBe(true);
    settle(false); await Promise.resolve(); await Promise.resolve();
    expect(field.isConnected).toBe(true); expect(field.value).toBe("  exact raw draft 中文\n  "); expect(f.closed).not.toHaveBeenCalled();
    expect(f.root.querySelector(".obe-reader-note-feedback")?.textContent).toBe("Could not save the note");
    onDone.mockImplementation(() => true); enter(); await Promise.resolve(); await Promise.resolve();
    expect(onDone).toHaveBeenCalledTimes(2); expect(f.closed).toHaveBeenCalledOnce(); expect(sdk.blocked).not.toHaveBeenCalled();
  });
  it("F06 releases only its own focused scope and cannot save from another modal or a retired owner", async () => {
    const sdk = shortcutHost(), f = editor("original", vi.fn((): any => true), {}, sdk.app);
    f.field().value = "unsaved";
    const other = new ShortcutScope(sdk.app.scope), invoked = vi.fn(() => false);
    other.register(["Mod"], "Enter", invoked); sdk.app.keymap.pushScope(other);
    const outside = document.createElement("button"); document.body.append(outside); outside.focus(); await Promise.resolve();
    outside.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(invoked).toHaveBeenCalledOnce(); expect(f.onDone).not.toHaveBeenCalled(); expect(sdk.stack.at(-1)).toBe(other);
    f.sheet._closeNow(); expect(sdk.stack.at(-1)).toBe(other); expect(f.onDone).toHaveBeenCalledWith(null);
    expect(f.onDone).toHaveBeenCalledOnce();
  });

  it("keeps the note heading left-aligned at its original 17px semibold size", () => {
    const style = document.createElement("style"); style.textContent = readFileSync("styles.css", "utf8"); document.head.append(style);
    cleanups.push(() => style.remove());
    const f = editor();
    const title = f.root.querySelector<HTMLElement>(".obe-reader-note-header-title.obe-reader-sheet-title")!;
    const css = getComputedStyle(title);
    expect([css.textAlign, css.fontSize, css.fontWeight]).toEqual(["start", "17px", "600"]);
  });

  it("drag/Done with a changed note uses one submit and keeps the same editor on failure", async () => {
    let resolve!: (value: boolean) => void;
    const done = vi.fn(() => new Promise<boolean>(answer => { resolve = answer; }));
    const f = editor("original", done); const field = f.field(); field.value = "  changed\n  indentation  ";
    f.sheet.complete(); f.sheet.complete();
    expect(done).toHaveBeenCalledTimes(1); expect(done).toHaveBeenCalledWith("changed\n  indentation");
    expect(f.sheet._submitting).toBe(true); expect(f.root.querySelector<HTMLButtonElement>(".obe-reader-note-done")?.disabled).toBe(true);
    resolve(false); await Promise.resolve(); await Promise.resolve();
    expect(f.field()).toBe(field); expect(field.value).toBe("  changed\n  indentation  ");
    expect(f.sheet._submitting).toBe(false); expect(f.closed).not.toHaveBeenCalled();
    expect(Array.from(f.root.querySelectorAll("button")).some(button => (button.textContent || "").trim() === "Cancel")).toBe(false);
  });
  it("clean drag closes without saving; recovered uncommitted equal text still submits", async () => {
    const clean = editor(); clean.sheet.complete(); expect(clean.onDone).not.toHaveBeenCalled(); expect(clean.closed).toHaveBeenCalledTimes(1);
    const dirty = editor("restored", vi.fn(() => Promise.resolve(true)), { isDirty: () => true });
    dirty.sheet.complete(); await Promise.resolve(); await Promise.resolve();
    expect(dirty.onDone).toHaveBeenCalledWith("restored"); expect(dirty.closed).toHaveBeenCalledTimes(1);
  });
  it("owner dismissal handles dirty Escape prompt and prompt Escape returns the raw snapshot", () => {
    const f = editor(); f.field().value = "  draft\nraw  ";
    const title = f.root.querySelector(".obe-reader-sheet-header .obe-reader-sheet-title");
    f.sheet.dismiss();
    expect(f.sheet._closePrompt).toBe(true); expect(f.closed).not.toHaveBeenCalled();
    expect(title).not.toBeNull(); expect(f.sheet._footer.hidden).toBe(false);
    expect(f.sheet._footer.querySelectorAll("button")).toHaveLength(3);
    f.sheet.dismiss(); expect(f.sheet._closePrompt).toBe(false); expect(f.field().value).toBe("  draft\nraw  ");
    expect(f.sheet._footer.hidden).toBe(true); expect(f.sheet._footer.querySelector("button")).toBeNull();
    expect(f.root.querySelector(".obe-reader-sheet-header .obe-reader-sheet-title")).not.toBeNull();
    expect(f.root.querySelector(".obe-reader-note-cancel")).toBeNull();
    expect(Array.from(f.root.querySelectorAll("button")).some(button => (button.textContent || "").trim() === "Cancel")).toBe(false);
    expect(f.onDone).not.toHaveBeenCalled();
  });
  it("failed dirty-exit save restores the normal sheet without a Cancel control or footer band", async () => {
    let resolve!: (value: boolean) => void;
    const done = vi.fn(() => new Promise<boolean>(answer => { resolve = answer; }));
    const f = editor("old", done); f.field().value = "  recover this draft  ";
    f.sheet.dismiss();
    const footer = f.root.querySelector<HTMLElement>(".obe-reader-sheet-footer")!;
    expect(footer.hidden).toBe(false);
    f.root.querySelector<HTMLButtonElement>(".obe-v3-note-save")!.click();
    expect(done).toHaveBeenCalledWith("recover this draft");
    resolve(false); await Promise.resolve(); await Promise.resolve();
    expect(f.sheet._closePrompt).toBe(false); expect(f.field().value).toBe("  recover this draft  ");
    expect(f.root.querySelector(".obe-reader-sheet-header .obe-reader-sheet-title")).not.toBeNull();
    expect(f.root.querySelector(".obe-setup-hint")).toBeNull();
    expect(footer.hidden).toBe(true); expect(footer.querySelector("button")).toBeNull();
    expect(footer.classList.contains("obe-setup-foot")).toBe(false);
    expect(f.root.querySelector(".obe-reader-note-cancel")).toBeNull();
    expect(Array.from(f.root.querySelectorAll("button")).some(button => (button.textContent || "").trim() === "Cancel")).toBe(false);
  });

  it("IME prevents header dismissal/Done and forceClose never saves or discards a draft", () => {
    const discard = vi.fn(); const f = editor("original", vi.fn(), { onDiscard: discard });
    f.field().value = "composition draft"; f.field().dispatchEvent(new Event("compositionstart"));
    f.sheet.dismiss(); f.sheet.complete(); expect(f.sheet._closePrompt).toBe(false); expect(f.onDone).not.toHaveBeenCalled();
    f.sheet._closeNow(); expect(discard).not.toHaveBeenCalled(); expect(f.onDone).toHaveBeenCalledWith(null);
    expect(f.closed).toHaveBeenCalledTimes(1);
  });
  it("late successful submit after forceClose cannot close the replacement sheet", async () => {
    let resolve!: (value: boolean) => void; const f = editor("old", vi.fn(() => new Promise<boolean>(answer => { resolve = answer; })));
    f.field().value = "changed"; f.sheet.complete(); f.sheet._closeNow();
    const replacement = document.createElement("div"); f.root.append(replacement); f.reader._readerUiNoteModal = { modalEl: replacement };
    resolve(true); await Promise.resolve(); await Promise.resolve();
    expect(replacement.isConnected).toBe(true); expect(f.closed).toHaveBeenCalledTimes(1);
  });
  it("actual header drag routes to save, vetoes while pending, and leaves failed text in place", async () => {
    let resolve!: (value: boolean) => void;
    const f = editor("old", vi.fn(() => new Promise<boolean>(answer => { resolve = answer; })));
    const field = f.field(); field.value = "drag draft";
    const header = f.root.querySelector<HTMLElement>(".obe-reader-sheet-header")!;
    drag(header, 40); expect(f.onDone).not.toHaveBeenCalled();
    drag(header); expect(f.onDone).toHaveBeenCalledTimes(1);
    expect(f.sheet.modalEl.style.getPropertyValue("--obe-reader-sheet-drag-y")).toBe("");
    drag(header); expect(f.onDone).toHaveBeenCalledTimes(1);
    resolve(false); await Promise.resolve(); await Promise.resolve();
    expect(f.field()).toBe(field); expect(field.value).toBe("drag draft"); expect(f.closed).not.toHaveBeenCalled();
  });
  it.each(["keyboard", "mouse", "drag"].flatMap(input => [false, true].map(immersed => ({ input, immersed }))))("R3 actual note sheet $input completion returns a focusable menu (immersed=$immersed)", async ({ input, immersed }) => {
    const release = Function("selOf", `${statement("releaseV3ReaderOverlay")}; return releaseV3ReaderOverlay;`)((element: HTMLElement) => element.ownerDocument.getSelection());
    let f: ReturnType<typeof editor>;
    // The application dispatch/completion is a controlled port. Sheet submit,
    // suspension, overlay release and Reader keyboard routing are actual code.
    const done = vi.fn(async () => { f.sheet.suspendForSave(); return true; });
    f = editor("old", done, {
      onSuspend: (restoreFocus: boolean) => release(f.reader, "note", restoreFocus),
      onClosed: () => release(f.reader, "note"),
    });
    const node = () => { const element = document.createElement("div"); f.root.prepend(element); return element; };
    const area = node(), ui = readerUi.createReaderUi({ root: f.root, area, title: node(), page: node(), percent: node(),
      uiText: key => key, icon: implementations().v3ReaderIcon, actions: [], getPosition: () => ({ current: 13, total: 22, scrollMode: false }),
      navigate: vi.fn(), onObjectClick: () => false, clearSelection: vi.fn(), onSelectionGesture: vi.fn(), requestClose: vi.fn(),
      isCurrent: () => true, isProgrammaticScroll: () => false });
    cleanups.push(() => ui.dispose()); Object.assign(f.reader, { _readerUi: ui, areaEl: area });
    const claim = Function(`${statement("claimV3ReaderOverlay")}; return claimV3ReaderOverlay;`)();
    expect(claim(f.reader, f.sheet.contentEl, () => f.sheet.dismiss(), "note")).toBe(true);
    const field = f.field(); field.value = "  submitted raw\n\n中文  ";
    // JSDOM accepts focus on inert nodes. Model only that browser constraint,
    // not native layout, trusted input, or the browser's default Tab action.
    const focus = HTMLElement.prototype.focus;
    vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement, options) {
      if (!this.closest("[inert],[hidden]")) focus.call(this, options);
    });
    if (immersed) ui.setVisible(false);
    expect(ui.menuButton.hasAttribute("inert")).toBe(immersed);
    if (input === "keyboard") field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
    else if (input === "drag") drag(f.root.querySelector<HTMLElement>(".obe-reader-sheet-header")!);
    else f.root.querySelector<HTMLButtonElement>(".obe-reader-note-done")!.click();
    await Promise.resolve(); await Promise.resolve();
    expect(done).toHaveBeenCalledExactlyOnceWith("submitted raw\n\n中文"); expect(f.sheet._answered).toBe(true); expect(f.sheet._closed).toBe(true);
    expect(document.activeElement).toBe(ui.menuButton); expect(ui.menuButton.dataset.readerMenuInput).toBe(input === "keyboard" ? "keyboard" : "pointer");
    const first = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }); ui.menuButton.dispatchEvent(first);
    expect(first.defaultPrevented).toBe(true); expect(document.activeElement).toBe(ui.menuButton); expect(ui.menuButton.dataset.readerMenuInput).toBe("keyboard");
    const second = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }); ui.menuButton.dispatchEvent(second);
    expect(second.defaultPrevented).toBe(false); expect(f.reader._readerUiOverlay).toBeNull(); expect(f.root.querySelector(".obe-reader-note-sheet")).toBeNull();
  });
  it("root capture Escape returns from the dirty prompt instead of leaving an unresponsive editor", () => {
    const f = editor(); const node = () => { const el = document.createElement("div"); f.root.append(el); return el; };
    const { v3ReaderIcon } = implementations();
    const ui = readerUi.createReaderUi({ root: f.root, area: node(), title: node(), page: node(), percent: node(),
      uiText: key => key, icon: v3ReaderIcon, actions: [], getPosition: () => ({ current: 0, total: 2, scrollMode: false }),
      navigate: vi.fn(), onObjectClick: () => false, clearSelection: vi.fn(), onSelectionGesture: vi.fn(), requestClose: vi.fn(),
      isCurrent: () => true, isProgrammaticScroll: () => false });
    cleanups.push(() => ui.dispose());
    ui.claimOverlay(f.sheet.modalEl, () => f.sheet.dismiss());
    f.field().value = "  Escape snapshot\n  ";
    f.field().dispatchEvent(new Event("compositionstart", { bubbles: true }));
    f.field().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(f.sheet._closePrompt).toBe(false);
    f.field().dispatchEvent(new Event("compositionend", { bubbles: true }));
    f.field().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 229, bubbles: true, cancelable: true }));
    expect(f.sheet._closePrompt).toBe(false);
    f.field().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(f.sheet._closePrompt).toBe(true);
    f.root.querySelector<HTMLButtonElement>(".obe-v3-note-continue")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(f.sheet._closePrompt).toBe(false); expect(f.field().value).toBe("  Escape snapshot\n  ");
    expect(f.onDone).not.toHaveBeenCalled(); expect(f.closed).not.toHaveBeenCalled();
  });
  it("normal locale refresh preserves the textarea and stale sheet actions cannot submit or close a newer owner", () => {
    const f = editor(); const field = f.field(); field.value = "current draft";
    f.sheet.refreshLocale(); expect(f.field()).toBe(field); expect(field.value).toBe("current draft");
    expect(f.root.querySelector(".obe-reader-sheet-header .obe-reader-sheet-title")).not.toBeNull();
    expect(f.root.querySelector(".obe-reader-note-cancel")).toBeNull();
    expect(Array.from(f.root.querySelectorAll("button")).some(button => (button.textContent || "").trim() === "Cancel")).toBe(false);
    const replacement = document.createElement("div"); f.root.append(replacement);
    f.reader._readerUiNoteModal = { modalEl: replacement }; f.sheet.complete();
    expect(f.onDone).not.toHaveBeenCalled(); f.sheet.close();
    expect(replacement.isConnected).toBe(true); expect(f.reader._readerUiNoteModal.modalEl).toBe(replacement);
  });
  it("search keeps its query/IME pipeline inside the real shared sheet and drag closes the whole opening", () => {
    vi.useFakeTimers();
    const root = document.createElement("div"), panel = document.createElement("div"), flow = document.createElement("div");
    document.body.append(root); root.append(panel, flow); panel.className = "obe-panel obe-panel-open";
    const session = { currentGeneration: 2, currentBookId: "book", isCurrent: (value: number) => value === 2 };
    const view: any = { contentEl: root, findPan: panel, panelOpen: "find", _v3BookId: "book", _v3Token: 7,
      _v3Session: session, pager: { flow }, plugin: {}, _readerUiOverlay: { root: panel } };
    const search = vi.fn(() => []), close = vi.fn(() => { view.panelOpen = null; view._findOpening = null; view._v3FindSheet.dispose(); });
    const dependencies = { uiText: (key: string) => key, window,
      isV3ReaderMode: Function("V3_VIEW_TYPE", `${statement("isV3ReaderMode")}; return isV3ReaderMode;`)("reader-v3"),
      v3HostIsCurrent: Function(`${statement("v3HostIsCurrent")}; return v3HostIsCurrent;`)(),
      createReaderSheetUi: readerUi.createReaderSheetUi, v3ReaderIcon: implementations().v3ReaderIcon, activeTocItemIndex, isComposingKey, createEl,
      blockTexts: () => [], searchBlocks: search, clearFoundIn: vi.fn(), markFoundIn: vi.fn(),
      invokeV3UiAction: (action: () => unknown) => action(), v3ActionButton: vi.fn() };
    const build = Function(...Object.keys(dependencies), `${["makeEl", "tocSpreadForBlock", "v3FindResultContext", "buildFindPanelFor"].map(statement).join("\n")}; return buildFindPanelFor;`)(...Object.values(dependencies));
    build(view, panel, { close, jump: vi.fn() }); cleanups.push(() => view._v3FindSheet?.dispose());
    expect(panel.classList.contains("obe-reader-find-sheet")).toBe(true); expect(panel.classList.contains("obe-reader-sheet")).toBe(true);
    expect(panel.querySelector(".obe-reader-sheet-header .obe-reader-panel-close svg path")).not.toBeNull();
    const input = view._findInput as HTMLInputElement, header = panel.querySelector<HTMLElement>(".obe-reader-sheet-header")!;
    input.dispatchEvent(new Event("compositionstart", { bubbles: true })); input.value = "查询";
    input.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true })); vi.advanceTimersByTime(200);
    drag(header, 40); expect(close).not.toHaveBeenCalled(); expect(search).not.toHaveBeenCalled();
    input.dispatchEvent(new Event("compositionend", { bubbles: true })); vi.advanceTimersByTime(180);
    expect(search).toHaveBeenCalledTimes(1); expect(view._findQuery).toBe("查询");
    expect(view._findInput).toBe(input); drag(header); expect(close).toHaveBeenCalledTimes(1);
  });
  it("popup non-color actions delegate canonical Lucide names without losing labels or selection mousedown protection", () => {
    const icons = vi.fn(setSdkIcon), invoke = (action: () => unknown) => action();
    const make = Function("setIcon", "uiText", "invokeV3UiAction", "createEl", `${["v3ReaderIcon", "v3ActionButton", "v3PopupButton"].map(statement).join("\n")}; return v3PopupButton;`)(icons, (key: string) => key, invoke, createEl);
    const parent = document.createElement("div"); document.body.append(parent);
    for (const [label, icon] of [["Back", "undo-2"], ["Highlight", "highlighter"], ["Choose color", "palette"], ["Note", "notebook-pen"],
      ["Change color", "palette"], ["Edit note", "notebook-pen"], ["Add note", "notebook-pen"], ["Remove note", "eraser"],
      ["Remove highlight", "trash-2"], ["Remove highlight and note", "trash-2"]]) {
      const action = vi.fn(), button = make(parent, false, label, action) as HTMLButtonElement;
      expect(button.textContent).toBe(label); expect(icons).toHaveBeenLastCalledWith(button.querySelector(".obe-ico"), icon);
      if (icon === "notebook-pen") {
        const svg = button.querySelector<SVGSVGElement>(".obe-ico svg")!;
        expect(svg.getAttribute("data-lucide")).toBe("notebook-pen");
        expect(svg.getAttribute("viewBox")).toBe("0 0 24 24");
        expect(Array.from(svg.querySelectorAll<SVGPathElement>("path"), (path: SVGPathElement) => path.getAttribute("d"))).toEqual([
          "M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h9", "M8 3v18", "M11 7h3M11 11h2",
          "m17 3 4 4-8 8-4 1 1-4 7-7Z",
        ]);
      }
      const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true }); button.dispatchEvent(down); expect(down.defaultPrevented).toBe(true);
      button.click(); expect(action).toHaveBeenCalledTimes(1);
    }
    const before = icons.mock.calls.length;
    const color = make(parent, true, "Green", vi.fn(), { color: { label: "Green", css: "#00cc33" }, checked: true });
    expect(icons).toHaveBeenCalledTimes(before); expect(color.querySelector(".obe-ico")).toBeNull(); expect(color.getAttribute("aria-checked")).toBe("true");
  });

  it("the original Reader popup helper uses Obsidian Lucide only for current V3 actions", () => {
    const icons = vi.fn(setSdkIcon), legacyIcon = vi.fn();
    const route = Function("setIcon", "isV3ReaderMode", "renderSvgIcon", "readerMutationIsCurrent", "uiText",
      `${["v3ReaderIcon", "readerPopupIcon", "mobileHighlightPopupButton"].map(statement).join("\n")}; return mobileHighlightPopupButton;`)(
      icons, (view: any) => !!view?._v3BookId, legacyIcon, () => true, (key: string) => key,
    );
    const v3Panel: any = document.createElement("div"); v3Panel._obeReaderView = { _v3BookId: "book" };
    const expected: Array<[string, string]> = [["Highlight", "highlighter"], ["Note", "notebook-pen"],
      ["Remove", "trash-2"], ["More", "ellipsis"], ["Copy text", "copy"],
      ["Copy as a quote", "text-quote"], ["Break this passage down", "sparkles"], ["Translate", "languages"]];
    for (const [label, icon] of expected) {
      const button = route(v3Panel, label, ({ "Note": "note", "Remove": "trash", "More": "more", "Translate": "translate" } as Record<string, string>)[label] || icon, vi.fn()) as HTMLButtonElement;
      expect(icons).toHaveBeenLastCalledWith(button, icon);
      expect(button.querySelector("svg")?.getAttribute("data-lucide")).toBe(icon);
      if (icon === "notebook-pen") {
        expect(Array.from(button.querySelectorAll<SVGPathElement>("svg path"), (path: SVGPathElement) => path.getAttribute("d"))).toEqual([
          "M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h9", "M8 3v18", "M11 7h3M11 11h2",
          "m17 3 4 4-8 8-4 1 1-4 7-7Z",
        ]);
      }
      expect(button.getAttribute("aria-label")).toBe(label); expect(button.textContent).toContain(label);
    }
    expect(legacyIcon).not.toHaveBeenCalled();
    const oldPanel: any = document.createElement("div"); oldPanel._obeReaderView = {};
    const oldButton = route(oldPanel, "Note", "note", vi.fn());
    expect(legacyIcon).toHaveBeenCalledWith(oldButton, "note");
    expect(icons).not.toHaveBeenCalledWith(oldButton, "notebook-pen");
    for (const name of ["addSelectionBarButtons", "addSelectionMoreButton"])
      expect(statement(name)).toContain("readerPopupIcon(");
  });

  it("legacy SDK adapter keeps shared dirty-exit/submit lifecycle without a root sheet", () => {
    const { V3HighlightCommentModal } = implementations(); const done = vi.fn(() => false);
    const modal = new V3HighlightCommentModal({}, "old", done, null, { confirmDirtyExit: true }); modal.open();
    const field = modal.contentEl.querySelector("textarea") as HTMLTextAreaElement; field.value = "new";
    const modalButtons = modal.contentEl.querySelectorAll("button") as NodeListOf<HTMLButtonElement>;
    expect(Array.from(modalButtons).some(button => (button.textContent || "").trim() === "Cancel")).toBe(true);
    modal.close();
    expect(modal.contentEl.querySelector(".obe-v3-note-save")).not.toBeNull();
    (modal.contentEl.querySelector(".obe-v3-note-save") as HTMLButtonElement | null)?.click();
    expect(done).toHaveBeenCalledWith("new"); expect(modal.modalEl.isConnected).toBe(true);
    expect(modal.modalEl.classList.contains("obe-reader-sheet")).toBe(false);
  });
});
