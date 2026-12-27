import { createEl } from "./document-elements";
import { setModalTitle } from "./modal-title";
import { Modal, type App } from "obsidian";
import { getUiLocale, onUiLocaleChange, uiText } from "./i18n";
import { readerGuideCopy } from "./i18n/locales/reader-guide";

interface ReaderGuideOwner {
  isCurrent(): boolean;
  onClose(): void;
}

/** The guide has no content providers or product actions. It stays readable
 * while the workspace is disabled or its configuration cannot be read. */
export class ReaderGuideModal extends Modal {
  private unsubscribe: (() => void) | null = null;
  private heading: HTMLElement | null = null;
  private opened = false;

  constructor(app: App, private readonly owner: ReaderGuideOwner) {
    super(app);
  }

  focusGuide(): void {
    if (this.owner.isCurrent()) this.heading?.focus({ preventScroll: true });
  }

  override open(): void {
    if (this.opened) return;
    this.opened = true;
    super.open();
  }

  override close(): void {
    if (this.opened) super.close();
  }

  override onOpen(): void {
    if (!this.owner.isCurrent()) { this.close(); return; }
    const { contentEl, modalEl } = this;
    const doc = contentEl.ownerDocument;
    modalEl.classList.add("obe-reader-guide-modal");

    const root = createEl(doc, "div");
    root.className = "obe-reader-guide";
    const navigation = createEl(doc, "nav");
    navigation.className = "obe-reader-guide-nav";
    const close = createEl(doc, "button");
    close.type = "button";
    close.className = "obe-reader-guide-close";
    close.addEventListener("click", () => this.close());
    root.append(navigation);

    const sections = readerGuideCopy.en.sections.map(() => {
      const entry = createEl(doc, "button");
      entry.type = "button";
      navigation.append(entry);
      const section = createEl(doc, "section");
      const title = createEl(doc, "h2");
      title.tabIndex = -1;
      const first = createEl(doc, "p"), second = createEl(doc, "p");
      section.append(title, first, second);
      entry.addEventListener("click", () => {
        if (!this.owner.isCurrent()) { this.close(); return; }
        title.scrollIntoView?.({ block: "start" });
        title.focus();
      });
      root.append(section);
      return { entry, title, first, second };
    });
    root.append(close);
    contentEl.replaceChildren(root);
    this.heading = this.titleEl;
    this.titleEl.tabIndex = -1;
    const render = () => {
      if (!this.owner.isCurrent()) { this.close(); return; }
      const locale = getUiLocale();
      const copy = readerGuideCopy[locale];
      setModalTitle(this, copy.title);
      root.lang = locale;
      navigation.setAttribute("aria-label", copy.navigationLabel);
      close.textContent = uiText("Close");
      for (const [index, section] of sections.entries()) {
        const { title, body } = copy.sections[index];
        section.entry.textContent = title;
        section.title.textContent = title;
        section.first.textContent = body[0];
        section.second.textContent = body[1];
      }
    };
    this.unsubscribe = onUiLocaleChange(render);
    render();
    this.focusGuide();
  }

  override onClose(): void {
    if (!this.opened) return;
    this.opened = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.heading = null;
    this.contentEl.replaceChildren();
    this.modalEl.classList.remove("obe-reader-guide-modal");
    this.owner.onClose();
  }
}
