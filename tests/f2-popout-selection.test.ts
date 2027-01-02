import { Menu } from "obsidian";
import { afterEach, expect, it, vi } from "vitest";
import { renderG2Content } from "../src/data/g2-content-renderer";
import type { PublicationContentSection } from "../src/data/publication-contracts";
import "../src/v3-reader-orchestration";
import { V3DesktopReaderBase } from "../src/reader-host/v3-hosts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function readerFixture(publishMigration: boolean) {
  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  const popout = iframe.contentDocument!;
  const app = {
    workspace: {
      getActiveViewOfType<T>(type: abstract new (...args: never[]) => T): T | null {
        return leaf.view instanceof type ? leaf.view : null;
      },
    },
  };
  const leaf: { app: typeof app; view?: V3DesktopReaderBase } = { app };
  const reader = new V3DesktopReaderBase(leaf as never, { settings: {} } as never);
  leaf.view = reader;
  document.body.append(reader.containerEl);
  reader.containerEl.append(reader.contentEl);
  const migrationListeners = new Set<(window: Window) => void>();
  if (publishMigration) {
    reader.contentEl.onWindowMigrated = listener => {
      migrationListeners.add(listener);
      return () => { migrationListeners.delete(listener); };
    };
  }
  vi.spyOn(reader, "applyVars").mockImplementation(() => {});
  vi.spyOn(reader, "buildTocPanel").mockImplementation(() => {});
  vi.spyOn(reader, "buildHlPanel").mockImplementation(() => {});
  vi.spyOn(reader, "buildFindPanel").mockImplementation(() => {});
  reader.buildDOM();
  // This DOM extension is called during the registered view's close.
  Object.assign(reader.areaEl!, {
    addClass: (name: string) => reader.areaEl!.classList.add(name),
  });
  const sections: PublicationContentSection[] = [{
    sourceHref: "chapter.xhtml",
    text: "Alpha beta gamma",
    nodes: [{ kind: "element", tag: "p", children: [{ kind: "text", text: "Alpha beta gamma" }] }],
  }];
  let flow = document.createElement("div");
  function mountFlow(owner: Document): HTMLParagraphElement {
    // Repagination can render new nodes using the destination's DOM realm.
    flow.remove();
    flow = owner.createElement("div");
    flow.className = "obe-flow";
    renderG2Content(flow, sections);
    reader.areaEl!.append(flow);
    reader.pager.flow = flow;
    return flow.querySelector("p")!;
  }
  const paragraph = mountFlow(document);
  reader.pager.total = 4;
  Object.assign(reader, {
    _v3BookId: "book-popout",
    _v3Sections: sections,
    _v3Session: { currentGeneration: 1, isCurrent: () => true },
  });
  function migrate(owner: Document) {
    (owner === document ? reader.containerEl : owner.body).append(reader.contentEl);
    for (const listener of migrationListeners) listener(owner.defaultView!);
    return mountFlow(owner);
  }
  return { reader, paragraph, migrate, popout, migrationListeners };
}

function pointer(type: string, target: HTMLElement, pointerId = 1) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 60, clientY: 120 });
  Object.assign(event, { pointerType: "mouse", pointerId });
  target.dispatchEvent(event);
}

function select(paragraph: HTMLParagraphElement) {
  const doc = paragraph.ownerDocument;
  const range = doc.createRange();
  range.setStart(paragraph.firstChild!, 0);
  range.setEnd(paragraph.firstChild!, 10);
  const selection = doc.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  doc.dispatchEvent(new Event("selectionchange"));
}

it.each([true, false])("publishes a desktop toolbar after moving the open reader between windows (migration signal %s)", async signal => {
  vi.useFakeTimers();
  const f = readerFixture(signal);
  const { reader } = f;
  const schedule = vi.spyOn(reader, "_scheduleSelCheck");
  const showMenu = vi.spyOn(Menu.prototype, "showAtMouseEvent");

  const moved = f.migrate(f.popout);
  pointer("pointerdown", moved);
  expect(reader._selectionGestureActive).toBe(true);
  select(moved);
  vi.advanceTimersByTime(75);
  expect(reader.hlPopup!.classList.contains("obe-hl-popup-on")).toBe(false);
  expect(schedule).toHaveBeenCalled();
  schedule.mockClear();
  document.dispatchEvent(new Event("selectionchange"));
  pointer("pointerup", document.body);
  expect(schedule).not.toHaveBeenCalled();
  expect(reader._selectionGestureActive).toBe(true);

  // The release target can be outside the reading area, even in this window.
  pointer("pointerup", f.popout.body);
  vi.advanceTimersByTime(75);
  expect(reader._selectionGestureActive).toBe(false);
  expect(reader._pendingSel?.text).toBe("Alpha beta");
  expect(reader.hlPopup!.classList.contains("obe-hl-popup-on")).toBe(true);
  expect(reader.hlPopup!.ownerDocument).toBe(f.popout);
  reader.hlPopup!.querySelector<HTMLElement>(".obe-hl-menu")!.click();
  expect(showMenu).toHaveBeenCalledOnce();

  reader._hideHlPopup();
  const returned = f.migrate(document);
  pointer("pointerdown", returned);
  select(returned);
  pointer("pointerup", document.body);
  vi.advanceTimersByTime(75);
  expect(reader._pendingSel?.text).toBe("Alpha beta");
  expect(reader.hlPopup!.classList.contains("obe-hl-popup-on")).toBe(true);
  expect(reader.hlPopup!.ownerDocument).toBe(document);

  Object.assign(reader, { _v3Session: null });
  await reader.onClose();
  expect(f.migrationListeners.size).toBe(0);
  schedule.mockClear();
  document.dispatchEvent(new Event("selectionchange"));
  f.popout.dispatchEvent(new Event("selectionchange"));
  expect(schedule).not.toHaveBeenCalled();
});
