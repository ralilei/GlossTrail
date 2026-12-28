import MarkdownIt from "markdown-it";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setUiLocale, type UiLocale } from "../src/i18n";
import { ZH_CN_UI_CATALOG } from "../src/i18n/locales/zh-cn";
import { createBookNoteBacklinkV3 } from "../src/data/book-note-backlink-v3";
import { copyToClipboard } from "../src/reader-actions/v3-bridge";
import { captureV3ReaderQuote, copyV3ReaderQuote, formatV3ReaderQuote } from "../src/v3-reader-orchestration";

const notices = vi.hoisted(() => [] as string[]);
vi.mock("obsidian", async importOriginal => ({
  ...await importOriginal<object>(),
  Notice: class { constructor(text: string) { notices.push(text); } },
}));

const bookId = "11111111-1111-4111-8111-111111111111", annotationId = "22222222-2222-4222-8222-222222222222";
const identity = { workspaceId: "quote-workspace", bookId, annotationId };
const checked = createBookNoteBacklinkV3(identity);
if (!checked.ok) throw Error("invalid quote fixture identity");
const uri = checked.value;
const execDescriptor = Object.getOwnPropertyDescriptor(document, "execCommand");

afterEach(() => {
  document.getSelection()?.removeAllRanges(); document.body.replaceChildren();
  if (execDescriptor) Object.defineProperty(document, "execCommand", execDescriptor);
  else Reflect.deleteProperty(document, "execCommand");
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  setUiLocale("en"); notices.length = 0;
});

function runtime(locale: UiLocale = "en") {
  setUiLocale(locale);
  const sourceContext = { title: "Book", authors: ["Alice"], chapter: "Chapter 2", uri,
    backlinkLabel: "Return to text", noteLabel: "Note:", bookLabel: "“{0}”", template: "" };
  const capture = (...args: Parameters<typeof captureV3ReaderQuote>) => {
    const quote = captureV3ReaderQuote(...args);
    if (!quote) throw Error("The active quote fixture must produce a snapshot");
    return quote;
  };
  return { format: formatV3ReaderQuote, clipboard: copyToClipboard,
    copy: copyV3ReaderQuote, capture, notices, sourceContext };
}
function viewFixture() {
  const root = document.createElement("section"), flow = document.createElement("div"); root.append(flow); document.body.append(root);
  const session = { currentGeneration: 1, currentBookId: bookId, isCurrent: (value: number) => value === session.currentGeneration };
  const plugin = { settings: { quoteBacklinks: true, quoteBacklinkLabel: "", quoteTemplate: "" }, _v3WorkspaceId: identity.workspaceId, _dataDisposed: false };
  const view: any = { plugin, contentEl: root, areaEl: root, pager: { flow }, _v3BookId: bookId, _v3Token: 1, _v3Session: session,
    _v3BookTitle: "Book", _v3BookDocument: { metadata: { title: "Book", authors: ["Alice"] } }, _v3Closing: false,
    _v3Sections: [{ sourceHref: "chapter.xhtml" }], _v3NavigationEntries: [{ sectionIndex: 0, availability: "available", label: "Chapter 2" }] };
  const highlight = { id: annotationId, text: "First paragraph.\r\n\r\nSecond paragraph.", comment: "**A note**", chapter: "Chapter 2", bookTitle: "Book" };
  return { view, plugin, session, highlight };
}
function installClipboard(writeText: ReturnType<typeof vi.fn>, exec = vi.fn(() => true)) {
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  Object.defineProperty(document, "execCommand", { configurable: true, value: exec });
  return exec;
}

describe("G4 quote copy formatting", () => {
  it("uses a current unambiguous selection and canonical edition hash for a quote link", () => {
    const { view } = viewFixture(), r = runtime();
    view._v3BookDocument.source = { sha256: "A".repeat(64) };
    const payload = { href: "chapter.xhtml", sourceId: bookId, generation: 1, purpose: "highlight",
      range: { unit: "utf16", start: 0, end: 5 } };
    const capture = () => r.capture(view, { text: "First" }, { v3Snapshot: { payload } });
    expect(capture().markdown).toContain("&position=" + "a".repeat(64) + ".0.0.5)");
    payload.generation = 0;
    expect(capture().missingBacklink).toBe(true);
    payload.generation = 1;
    view._v3Sections.push({ sourceHref: payload.href });
    expect(capture().missingBacklink).toBe(true);
  });

  it("appends the return link to the last quoted paragraph before the note and attribution", () => {
    const r = runtime(), { highlight } = viewFixture();
    expect(r.format(highlight, r.sourceContext)).toBe(`> First paragraph.\n>\n> Second paragraph. [Return to text](${uri})\n\nNote:\n**A note**\n\n— “Book” · Alice · Chapter 2`);
  });
  it("keeps the final return link clickable after an indented paragraph", () => {
    const r = runtime();
    const formatted = r.format({ text: "Intro\n\n    indented" }, r.sourceContext);
    const rendered = new MarkdownIt("commonmark").render(formatted);
    expect(rendered).toContain(`    indented <a href="${uri.replaceAll("&", "&amp;")}">Return to text</a>`);
  });
  it("omits missing source and note sections without placeholder labels or separators", () => {
    const r = runtime();
    expect(r.format({ text: "Only the quote." }, { ...r.sourceContext, title: "", authors: [], chapter: "", uri: "" })).toBe("> Only the quote.");
  });
  it("keeps source Markdown and placeholder-looking text literal", () => {
    const r = runtime();
    const md = r.format({ text: "**literal** {book}\n[not a link](javascript:bad)\n# Heading\n1. item" },
      { ...r.sourceContext, title: "A [title]", authors: [], chapter: "", uri: "" });
    expect(md).toBe("> \\*\\*literal\\*\\* {book}\n> \\[not a link\\](javascript:bad)\n> \\# Heading\n> 1\\. item\n\n— “A \\[title\\]”");
  });
  it("keeps replacement-looking book titles literal in the default attribution", () => {
    const r = runtime();
    expect(r.format({ text: "Quote" }, { ...r.sourceContext, title: "Cost $' benefit", authors: [], chapter: "", uri: "" }))
      .toBe("> Quote\n\n— “Cost \\$' benefit”");
  });
  it("substitutes a custom template once and includes its explicit note once", () => {
    const r = runtime();
    const context = { ...r.sourceContext, template: "{book}\n{text}\n{comment}\n{link}" };
    expect(r.format({ text: "Literal {book}", comment: "note {text}" }, context)).toBe(`Book\nLiteral {book}\n— note {text}\n [Return to text](${uri})`);
  });
  it.each([
    { label: "blockquote", template: "> {text}\n\n— {book}", expected: "> First\n>\n> Second\n\n— Book" },
    { label: "joined link", template: "> {text}{link}", expected: `> First\n>\n> Second [Return to text](${uri})` },
    { label: "spaced link", template: "> {text} {link}", expected: `> First\n>\n> Second [Return to text](${uri})` },
    { label: "nested blockquote", template: "> > {text}\n\n— {book}", expected: "> > First\n> >\n> > Second\n\n— Book" },
    { label: "plain", template: "BEGIN {text} END", expected: "BEGIN First\n\nSecond END" },
  ])("preserves paragraphs in a custom $label layout", ({ template, expected }) => {
    const r = runtime();
    expect(r.format({ text: "First\n\nSecond" }, { ...r.sourceContext, template })).toBe(expected);
  });
  it.each([["{text}", "Quote"], ["> {text}", "> Quote"], ["{text} / {text}", "Quote / Quote"]])(
    "does not append the highlight note to the text slot in %s", (template, expected) => {
      const r = runtime();
      expect(r.format({ text: "Quote", comment: "A note" }, { ...r.sourceContext, template })).toBe(expected);
    });
});

describe("G4 quote copy context and feedback", () => {
  it("preserves a saved backlink label literally even if it matches a retired translation key", () => {
    const r = runtime("zh-CN"), { view, plugin, highlight } = viewFixture();
    plugin.settings.quoteBacklinkLabel = "↪ to this spot in the book";
    expect(r.capture(view, highlight).markdown).toContain(`[↪ to this spot in the book](${uri})`);
    plugin.settings.quoteBacklinkLabel = " ";
    expect(r.capture(view, highlight).markdown).toContain(`[↩︎](${uri})`);
  });

  it("freezes source metadata and stable link before popup cleanup without reading or writing data", () => {
    const r = runtime(), { view, highlight } = viewFixture();
    expect(r.capture).toBeTypeOf("function"); const snapshot = r.capture(view, highlight);
    expect(snapshot.markdown).toContain(`[↩︎](${uri})`);
    view._v3BookDocument.metadata.title = "Later title"; view._v3BookDocument.metadata.authors[0] = "Later author";
    view._v3ControlsRequest = 9; view._pendingSel = null; view._editHlId = null;
    expect(snapshot.markdown).toContain("— “Book” · Alice · Chapter 2"); expect(snapshot.isCurrent()).toBe(true);
  });
  it.each(["book", "host", "session", "closing", "disposed"])("rejects an old quote after %s ownership changes", async change => {
    const r = runtime(), { view, highlight } = viewFixture();
    expect(r.capture).toBeTypeOf("function"); const snapshot = r.capture(view, highlight);
    if (change === "book") view._v3BookId = "33333333-3333-4333-8333-333333333333";
    else if (change === "host") view._v3Token++;
    else if (change === "session") view._v3Session = { ...view._v3Session };
    else if (change === "closing") view._v3Closing = true;
    else view.plugin._dataDisposed = true;
    const write = vi.fn().mockResolvedValue(undefined); installClipboard(write);
    expect(snapshot.isCurrent()).toBe(false); expect(await r.copy(snapshot)).toBe(false); expect(write).not.toHaveBeenCalled();
  });
  it("copies an unsaved selection without inventing a backlink and reports the limitation", async () => {
    const r = runtime(), { view } = viewFixture(), write = vi.fn().mockResolvedValue(undefined); installClipboard(write);
    expect(r.capture).toBeTypeOf("function");
    const pending = { v3Snapshot: { payload: { href: "chapter.xhtml" } } };
    const snapshot = r.capture(view, { text: "Unsaved passage" }, pending);
    expect(snapshot.markdown).toBe("> Unsaved passage\n\n— “Book” · Alice · Chapter 2");
    expect(await r.copy(snapshot)).toBe(true); expect(write).toHaveBeenCalledWith(snapshot.markdown);
    expect(r.notices.at(-1)).toContain("no return link");
  });
  it("reads authored paragraphs and BRs from the selected text without cloning resource elements", () => {
    const r = runtime(), { view } = viewFixture();
    view.pager.flow.innerHTML = '<section data-section-index="0"><p>First <em>part</em> tail.<br>Next line.</p><p><img alt="not text">Second paragraph.</p></section>';
    const paragraphs = view.pager.flow.querySelectorAll("p"), range = document.createRange();
    range.setStart(paragraphs[0].firstChild, 0); range.setEnd(paragraphs[1].lastChild, paragraphs[1].lastChild.length);
    const clone = vi.spyOn(Range.prototype, "cloneContents");
    const snapshot = r.capture(view, { text: range.toString() }, { range, v3Snapshot: { payload: { href: "chapter.xhtml" } } });
    expect(snapshot.markdown).toBe("> First part tail.\n> Next line.\n>\n> Second paragraph.\n\n— “Book” · Alice · Chapter 2");
    expect(clone).not.toHaveBeenCalled();
  });
  it("recovers only the marked selected text across stored-highlight paragraph fragments", () => {
    const r = runtime(), { view, highlight } = viewFixture();
    view.pager.flow.innerHTML = `<section data-section-index="0"><p>prefix <span class="obe-hl" data-hl-id="${annotationId}" data-obe-v3-highlight="${annotationId}">First</span></p><p><span class="obe-hl" data-hl-id="${annotationId}" data-obe-v3-highlight="${annotationId}">Second</span> suffix</p></section>`;
    const snapshot = r.capture(view, { ...highlight, text: "FirstSecond", comment: undefined });
    expect(snapshot.markdown).toBe(`> First\n>\n> Second [↩︎](${uri})\n\n— “Book” · Alice · Chapter 2`);
    expect(snapshot.markdown).not.toContain("prefix"); expect(snapshot.markdown).not.toContain("suffix");
  });
  it("keeps the known excerpt instead of broadening a mismatched marked range", () => {
    const r = runtime(), { view, highlight } = viewFixture();
    view.pager.flow.innerHTML = `<p><span class="obe-hl" data-hl-id="${annotationId}" data-obe-v3-highlight="${annotationId}">Different text</span></p>`;
    const snapshot = r.capture(view, { ...highlight, text: "Known excerpt", comment: undefined });
    expect(snapshot.markdown).toMatch(/^> Known excerpt \[↩︎\]\(/); expect(snapshot.markdown).not.toContain("Different text");
  });
  it("ignores a Range belonging to another reading flow", () => {
    const r = runtime(), { view } = viewFixture(), outside = document.createElement("p"); outside.textContent = "Known quote"; document.body.append(outside);
    const range = document.createRange(); range.selectNodeContents(outside);
    const snapshot = r.capture(view, { text: "Known quote" }, { range });
    expect(snapshot.markdown).toBe("> Known quote\n\n— “Book” · Alice");
  });
  it("honors an intentionally disabled backlink without reporting a missing-link problem", async () => {
    const r = runtime(), { view, highlight } = viewFixture(), write = vi.fn().mockResolvedValue(undefined); installClipboard(write);
    view.plugin.settings.quoteBacklinks = false; expect(r.capture).toBeTypeOf("function");
    const snapshot = r.capture(view, highlight); expect(snapshot.markdown).not.toContain("obsidian://");
    expect(await r.copy(snapshot)).toBe(true); expect(r.notices.at(-1)).toBe("Quote copied for notes");
  });
  it("localizes quote labels and never reports success before the actual clipboard result", async () => {
    const r = runtime("zh-CN"), { view, highlight } = viewFixture();
    let release!: () => void; const write = vi.fn(() => new Promise<void>(resolve => { release = resolve; })); installClipboard(write);
    expect(r.capture).toBeTypeOf("function"); const snapshot = r.capture(view, highlight);
    expect(snapshot.markdown).toContain("札记："); expect(snapshot.markdown).toContain("— 《Book》"); expect(snapshot.markdown).toContain(`[↩︎](${uri})`);
    const copying = r.copy(snapshot); expect(r.notices).toEqual([]); release(); await expect(copying).resolves.toBe(true);
    expect(r.notices.at(-1)).toBe(ZH_CN_UI_CATALOG["Quote copied for notes"]);
  });
});

describe("G4 quote copy clipboard fallback", () => {
  it("uses the active Obsidian document when a copy action has no explicit owner", async () => {
    const mainWrite = vi.fn().mockResolvedValue(undefined);
    installClipboard(mainWrite);
    const frame = document.createElement("iframe");
    document.body.append(frame);
    try {
      const popup = frame.contentDocument!;
      const popupWrite = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(popup.defaultView!.navigator, "clipboard", { value: { writeText: popupWrite } });
      vi.stubGlobal("activeDocument", popup);
      expect(await copyToClipboard("active window")).toBe(true);
      expect(popupWrite).toHaveBeenCalledWith("active window");
      expect(mainWrite).not.toHaveBeenCalled();
    } finally {
      frame.remove();
    }
  });

  it.each(["primary", "denied", "absent", "access throws", "retired"])(
    "uses only the reader window for %s clipboard access", async mode => {
      const mainWrite = vi.fn().mockResolvedValue(undefined), mainExec = installClipboard(mainWrite);
      const frame = document.createElement("iframe"); document.body.append(frame);
      const owner = frame.contentDocument!, view = frame.contentWindow!;
      const focus = owner.createElement("button"), text = owner.createElement("p");
      text.textContent = "selection in the reader";
      owner.body.append(focus, text); focus.focus();
      const range = owner.createRange(); range.selectNodeContents(text);
      owner.getSelection()!.removeAllRanges(); owner.getSelection()!.addRange(range);
      expect(owner.getSelection()!.toString()).toBe("selection in the reader");
      expect(owner.activeElement).toBe(focus);
      const original = document.activeElement;
      let current = true;
      const write = vi.fn(async () => {
        if (mode === "retired") current = false;
        if (mode !== "primary") throw Error("clipboard unavailable");
      });
      Object.defineProperty(view.navigator, "clipboard", { configurable: true, get() {
        if (mode === "access throws") throw Error("disabled clipboard");
        return mode === "absent" ? undefined : { writeText: write };
      } });
      const fallback = vi.fn((name: string) => {
        const temporary = owner.activeElement as HTMLTextAreaElement;
        return name === "copy" && temporary?.value === "quoted" && temporary.ownerDocument === owner
          && temporary.selectionStart === 0 && temporary.selectionEnd === 6;
      });
      Object.defineProperty(owner, "execCommand", { configurable: true, value: fallback });
      const ok = await copyToClipboard("quoted", { document: owner, isCurrent: () => current });
      expect(mainWrite).not.toHaveBeenCalled(); expect(mainExec).not.toHaveBeenCalled();
      expect(write).toHaveBeenCalledTimes(mode === "absent" || mode === "access throws" ? 0 : 1);
      expect(fallback).toHaveBeenCalledTimes(mode === "primary" || mode === "retired" ? 0 : 1);
      expect(ok).toBe(mode !== "retired");
      expect(owner.querySelector(".obe-clipboard-fallback")).toBeNull();
      expect(document.querySelector(".obe-clipboard-fallback")).toBeNull();
      expect(owner.activeElement).toBe(focus); expect(document.activeElement).toBe(original);
      expect(owner.getSelection()!.toString()).toBe("selection in the reader");
    },
  );

  it("refuses a document without a live owner instead of copying from the main window", async () => {
    const write = vi.fn().mockResolvedValue(undefined), exec = installClipboard(write);
    const detached = document.implementation.createHTMLDocument();
    expect(await copyToClipboard("unavailable", { document: detached })).toBe(false);
    expect(write).not.toHaveBeenCalled(); expect(exec).not.toHaveBeenCalled();
  });

  it("uses navigator first without creating a temporary control", async () => {
    const r = runtime(), write = vi.fn().mockResolvedValue(undefined), exec = installClipboard(write);
    expect(await r.clipboard("Copied text")).toBe(true); expect(write).toHaveBeenCalledWith("Copied text"); expect(exec).not.toHaveBeenCalled();
    expect(document.querySelector("textarea.obe-offscreen")).toBeNull();
  });
  it("falls back after rejection and restores the still-current focus and selection", async () => {
    const r = runtime(), button = document.createElement("button"), passage = document.createElement("p");
    passage.textContent = "selected text"; document.body.append(button, passage); button.focus();
    const range = document.createRange(); range.selectNodeContents(passage);
    const selection = document.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
    expect(selection.toString()).toBe("selected text");
    const exec = installClipboard(vi.fn().mockRejectedValue(Error("denied")));
    expect(await r.clipboard("Copied text")).toBe(true); expect(exec).toHaveBeenCalledWith("copy");
    expect(document.querySelector("textarea.obe-offscreen")).toBeNull(); expect(document.activeElement).toBe(button);
    expect(document.getSelection()!.toString()).toBe("selected text");
  });
  it("cleans its temporary node even when the fallback throws", async () => {
    const r = runtime(); installClipboard(vi.fn().mockRejectedValue(Error("denied")), vi.fn(() => { throw Error("fallback failed"); }));
    expect(await r.clipboard("Copied text")).toBe(false); expect(document.querySelector("textarea.obe-offscreen")).toBeNull();
  });
  it("returns false and cleans up when the fallback refuses", async () => {
    const r = runtime(); installClipboard(vi.fn().mockRejectedValue(Error("denied")), vi.fn(() => false));
    expect(await r.clipboard("Copied text")).toBe(false); expect(document.querySelector("textarea.obe-offscreen")).toBeNull();
  });
  it.each(["\r\n", "\r", "\n"])("checks the fallback selection using the field's line ending for %j", async end => {
    const primary = vi.fn().mockRejectedValue(Error("denied"));
    const exec = installClipboard(primary, vi.fn(() => {
      const field = document.activeElement as HTMLTextAreaElement;
      return field.value === "one\ntwo" && field.selectionStart === 0 && field.selectionEnd === field.value.length;
    }));
    const value = "one" + end + "two";
    expect(await copyToClipboard(value, { document })).toBe(true);
    expect(primary).toHaveBeenCalledWith(value);
    expect(exec).toHaveBeenCalledWith("copy");
    expect(document.querySelector(".obe-clipboard-fallback")).toBeNull();
  });

  it.each(["resolve", "reject"] as const)("retires late quotes when a later copy was requested (%s)", async outcome => {
    const r = runtime(), { view, highlight } = viewFixture();
    let finish!: () => void;
    const pending = new Promise<void>((resolve, reject) => {
      finish = () => outcome === "resolve" ? resolve() : reject(Error("late denial"));
    });
    const write = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(undefined);
    const exec = installClipboard(write);
    const old = r.copy(r.capture(view, highlight));
    expect(write).toHaveBeenCalledOnce();
    expect(await r.clipboard("latest", { document })).toBe(true);
    finish();
    expect(await old).toBe(false);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith("latest");
    expect(exec).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
  });

  it.each(["move", "close", "switch"] as const)("silently retires a rejected copy after a Reader %s", async mode => {
    const r = runtime(), { view, highlight, session } = viewFixture();
    const frame = document.createElement("iframe"); document.body.append(frame);
    const exec = installClipboard(vi.fn(async () => {
      if (mode === "move") frame.contentDocument!.body.append(view.areaEl);
      if (mode === "close") view._v3Closing = true;
      if (mode === "switch") session.currentGeneration++;
      throw Error("copy unavailable");
    }));
    expect(await r.copy(r.capture(view, highlight))).toBe(false);
    expect(exec).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
  });

  it("does not execute copy if a focus handler redirects the fallback to another field", async () => {
    const other = document.createElement("input");
    other.value = "unrelated"; document.body.append(other);
    const redirect = (event: FocusEvent) => {
      if ((event.target as Element)?.classList?.contains("obe-clipboard-fallback")) { other.focus(); other.select(); }
    };
    const exec = installClipboard(vi.fn().mockRejectedValue(Error("denied")));
    document.addEventListener("focus", redirect, true);
    try {
      expect(await copyToClipboard("quoted", { document })).toBe(false);
      expect(exec).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(other);
      expect(document.querySelector(".obe-clipboard-fallback")).toBeNull();
    } finally { document.removeEventListener("focus", redirect, true); }
  });

  it("restores a selection that had no separately focused control", async () => {
    const text = document.createElement("p");
    text.textContent = "passage"; document.body.append(text);
    const range = document.createRange(); range.selectNodeContents(text);
    document.getSelection()!.removeAllRanges(); document.getSelection()!.addRange(range);
    expect(document.activeElement).toBe(document.body);
    installClipboard(vi.fn().mockRejectedValue(Error("denied")));
    expect(await copyToClipboard("quoted", { document })).toBe(true);
    expect(document.getSelection()?.toString()).toBe("passage");
    expect(document.querySelector(".obe-clipboard-fallback")).toBeNull();
  });

  it("returns focus and selection after a failed fallback command", async () => {
    const input = document.createElement("button"), passage = document.createElement("p");
    passage.textContent = "text"; document.body.append(input, passage); input.focus();
    const range = document.createRange(); range.selectNodeContents(passage);
    document.getSelection()!.removeAllRanges(); document.getSelection()!.addRange(range);
    installClipboard(vi.fn().mockRejectedValue(Error("denied")), vi.fn(() => { throw Error("disabled"); }));
    expect(await copyToClipboard("quoted", { document })).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(document.getSelection()?.toString()).toBe("text");
    expect(document.querySelector(".obe-clipboard-fallback")).toBeNull();
  });

  it("does not restore over focus and selection changed during the copy event", async () => {
    const r = runtime(), first = document.createElement("button"), other = document.createElement("input"), passage = document.createElement("p");
    passage.textContent = "new selection"; document.body.append(first, other, passage); first.focus();
    installClipboard(vi.fn().mockRejectedValue(Error("denied")), vi.fn(() => {
      other.focus(); const range = document.createRange(); range.selectNodeContents(passage);
      const selection = document.getSelection()!; selection.removeAllRanges(); selection.addRange(range); return true;
    }));
    expect(await r.clipboard("Copied text")).toBe(true); expect(document.activeElement).toBe(other);
    expect(document.getSelection()!.toString()).toBe("new selection"); expect(document.querySelector("textarea.obe-offscreen")).toBeNull();
  });
  it("does not start a fallback after its accepted operation loses ownership", async () => {
    const r = runtime(); let current = true;
    const exec = installClipboard(vi.fn(async () => { current = false; throw Error("denied after close"); }));
    expect(await r.clipboard("Copied text", { isCurrent: () => current })).toBe(false); expect(exec).not.toHaveBeenCalled();
    expect(document.querySelector("textarea.obe-offscreen")).toBeNull();
  });
});
