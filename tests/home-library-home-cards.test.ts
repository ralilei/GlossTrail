import { afterEach, describe, expect, it } from "vitest";
import { createHomeLibraryUi } from "../src/home-library-ui";
import { readFileSync } from "node:fs";
import type { HomeLibraryBook } from "../src/home-library-model";
import { createLibrarySurfaceHostFixture } from "./helpers/library-surface-host-fixture";

const ready = <T>(value: T) => ({ status: "ready" as const, value });
const text = (key: string, ...args: unknown[]) => args.reduce<string>((out, value, at) => out.replace(`{${at}}`, String(value)), key);
function book(id: string, change: Partial<HomeLibraryBook> = {}): HomeLibraryBook {
  return { bookId: id, title: id, authors: [], libraryMembership: ready("active"), reading: ready({ hasResume: false, hasHistory: false }),
    intent: ready({ wanted: false, completed: false }), source: ready("available"), notes: ready({ highlights: 0, withNotes: 0 }), ...change };
}
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); document.body.replaceChildren(); });
function render(books: HomeLibraryBook[]) {
  const root = document.createElement("div"); document.body.append(root);
  const fixture = createLibrarySurfaceHostFixture(root);
  const ui = createHomeLibraryUi({ root, surfaceHost: fixture.surfaceHost, snapshot: { workspaceKey: "home-cards", status: "ready", books },
    isCurrent: () => true, uiText: text, onOpenBook: () => {}, onImport: () => {} });
  cleanups.push(() => { ui.dispose(); fixture.dispose(); });
  return { root, ui };
}

describe("home shelf book cards", () => {
  it("shows wanted cover, persisted reading status, and accessible native-menu controls only", () => {
    const title = "A Long Book Title That Must Remain Available to Screen Readers";
    const f = render([
      book("wanted", { title, authors: ["Visible Author Must Be Omitted"], intent: ready({ wanted: true, completed: false }) }),
      book("wanted-unknown", { reading: { status: "loading" }, intent: ready({ wanted: true, completed: false }) }),
      book("membership-unknown", { libraryMembership: { status: "loading" }, intent: ready({ wanted: true, completed: false }) }),
    ]);
    const wanted = f.root.querySelector<HTMLElement>('.obe-home-library-wanted-card[data-book-id="wanted"]')!;
    expect(wanted.querySelector(".obe-home-library-cover")).not.toBeNull();
    expect(wanted.querySelector(".obe-home-library-book-title")).toBeNull();
    expect(wanted.querySelector(".obe-home-library-book-author")).toBeNull();
    expect(wanted.querySelector(".obe-home-library-book-progress")?.textContent).toBe("Want to read");
    const read = wanted.querySelector<HTMLButtonElement>('[data-action="read"]')!;
    expect(read.getAttribute("aria-label")).toContain(title);
    const menu = wanted.querySelector<HTMLButtonElement>('[data-action="book-menu"]')!;
    expect(menu.getAttribute("aria-haspopup")).toBe("menu");
    expect(menu.getAttribute("aria-label")).toContain(title);
    expect(wanted.querySelectorAll("button[data-action]")).toHaveLength(2);

    const unknown = f.root.querySelector<HTMLElement>('.obe-home-library-wanted-card[data-book-id="wanted-unknown"]')!;
    expect(unknown.querySelector(".obe-home-library-book-progress")?.textContent).toBe("Reading state loading…");
    expect(f.root.querySelector('[data-book-id="membership-unknown"]')).toBeNull();
  });

  it("allows horizontal card titles to wrap even when the host keeps button text on one line", () => {
    const sheet = document.createElement('style');
    sheet.textContent = readFileSync('styles.css','utf8') + '\nbutton {white-space:nowrap} button span {white-space:inherit}';
    document.head.append(sheet); cleanups.push(() => sheet.remove());
    const long = '这本书的书名很长需要换行而不是只显示第一行'.repeat(3);
    const f = render([book('reading', {title:long, reading:ready({hasResume:true,hasHistory:true})}),
      book('completed', {title:long, intent:ready({wanted:false,completed:true})})]);
    for (const key of ['reading','completed']) {
      const card = f.root.querySelector<HTMLElement>(`article[data-book-id="${key}"]`)!;
      const title = card.querySelector<HTMLElement>('.obe-home-library-book-title')!;
      expect(getComputedStyle(title).whiteSpace, key).toBe('normal');
      expect(title.textContent).toBe(long);
      expect(getComputedStyle(card.querySelector('.obe-home-library-cover')!).width).toBe('48px');
      expect(getComputedStyle(card).paddingTop).toBe('4px');
      expect(getComputedStyle(card.querySelector('[data-action="read"]')!).paddingLeft).toBe('0px');
    }
  });

  it("keeps Recently added card copy and status behavior separate from Want to read", () => {
    const f = render([book("new", { title: "New arrival", authors: ["New author"] })]);
    const recent = f.root.querySelector<HTMLElement>('.obe-home-library-wish-card[data-book-id="new"]')!;
    expect(recent.classList.contains("obe-home-library-wanted-card")).toBe(false);
    expect(recent.querySelector(".obe-home-library-book-title")?.textContent).toBe("New arrival");
    expect(recent.querySelector(".obe-home-library-book-author")?.textContent).toBe("New author");
    expect(recent.querySelector(".obe-home-library-book-progress")).toBeNull();
  });
});
