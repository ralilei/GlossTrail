import { createEl } from "./document-elements";
import { getIntlLocale, onUiLocaleChange, uiText } from "./i18n";
import type { Result } from "./data/contracts";
import { BUNDLED_SAMPLE, BUNDLED_SAMPLE_THUMBNAIL, type SampleAddition, type SampleResume } from "./initialization-sample";

export interface SampleUiHost {
  isCurrent(): boolean;
  add(resume?: SampleResume): Promise<Result<SampleAddition>>;
  chooseExisting(bookId: string): Promise<Result<SampleAddition>>;
  open(bookId: string, automatic: boolean): Promise<boolean>;
  /** Resolves after the Library is foregrounded; false leaves this process mounted. */
  enterLibrary(): Promise<unknown>;
  refreshLibrary(): Promise<unknown>;
  cancelOpening?(): void;
  openBackup(returnFocus?: HTMLElement): void;
  /** Explicit navigation intent is volatile and never restored after leaving. */
  onNavigationCancelled?(cancel: () => void): () => void;
}

const text = (key: string, ...args: unknown[]) => uiText(key, ...args);

export function appendSampleDescription(parent: HTMLElement) {
  const doc = parent.ownerDocument, image = createEl(doc, "img");
  image.className = "obe-initialization-sample-cover";
  image.src = BUNDLED_SAMPLE_THUMBNAIL; image.alt = text("{0} cover", BUNDLED_SAMPLE.title); image.width = 48; image.height = 72; parent.append(image);
  const info = createEl(doc, "div"); info.className = "obe-initialization-sample-info"; parent.append(info);
  const title = createEl(doc, "p"); title.textContent = text("{0} · {1} · Simplified Chinese EPUB", BUNDLED_SAMPLE.title, BUNDLED_SAMPLE.author); info.append(title);
  const details = createEl(doc, "details"), summary = createEl(doc, "summary"); summary.textContent = text("Sample source and resource details"); details.append(summary);
  const body = createEl(doc, "p");
  body.textContent = text("An original short story about a river bend and an autumn visit, written for GlossTrail with AI assistance. The cover, thumbnail, and illustration are drawn offline from geometric shapes. Edition {0} · {1} bytes.", BUNDLED_SAMPLE.contentVersion, BUNDLED_SAMPLE.byteSize.toLocaleString(getIntlLocale()));
  details.append(body);
  info.append(details);
}

/** Initial create and manual add share the same local process. A separate status
 * is created only for manual use; the initialization form supplies its one live
 * reporter. Closing the UI cancels navigation, not a dispatched ordinary import. */
export function mountSampleUi(parent: HTMLElement, host: SampleUiHost, options: { automatic?: boolean; report?: (key: string, ...args: unknown[]) => void } = {}) {
  const doc = parent.ownerDocument, root = createEl(doc, "section"); root.className = "obe-initialization-sample-process"; parent.append(root);
  let disposed = false, busy = false, opening = false, entering = false, revision = 0, bookId: string | null = null, auto = options.automatic === true;
  const current = (version = revision) => !disposed && root.isConnected && host.isCurrent() && revision === version;
  const ownStatus = options.report ? null : createEl(doc, "p");
  if (ownStatus) { ownStatus.setAttribute("role", "status"); ownStatus.setAttribute("aria-live", "polite"); ownStatus.setAttribute("aria-atomic", "true"); root.append(ownStatus); }
  let statusKey = "", statusArgs: unknown[] = [];
  const report = (key: string, ...args: unknown[]) => {
    if (!current()) return;
    statusKey = key; statusArgs = args;
    if (ownStatus) ownStatus.textContent = text(key, ...args); else options.report!(key, ...args);
  };
  const controls = createEl(doc, "div"); controls.className = "obe-initialization-sample-actions"; root.append(controls);
  const buttonRecords = new Map<HTMLButtonElement, { key: string; args: unknown[] }>();
  const button = (key: string, action: () => void, ...args: unknown[]) => {
    const node = createEl(doc, "button"); node.type = "button"; node.addEventListener("click", () => { if (current() && !entering && root.contains(node) && !node.disabled) action(); });
    buttonRecords.set(node, { key, args }); node.textContent = text(key, ...args); controls.append(node); return node;
  };
  let addKey = "Add a sample book", openKey = "Open sample book", openButton: HTMLButtonElement | null = null;
  let enterKey = options.automatic ? "Enter the library first" : "Return to the library";
  const add = button(addKey, () => { void run(() => host.add()); });
  const enter = button(enterKey, () => { void enterLibrary(); });
  enter.hidden = !options.automatic;
  const cancelNavigation = () => { auto = false; host.cancelOpening?.(); };
  const stopNavigation = options.automatic ? host.onNavigationCancelled?.(cancelNavigation) : undefined;

  function refreshLocale() {
    for (const [node, value] of buttonRecords) if (node.isConnected || controls.contains(node)) node.textContent = text(value.key, ...value.args);
    add.textContent = text(addKey);
    enter.textContent = text(enterKey);
    if (openButton) openButton.textContent = text(openKey);
    if (statusKey) {
      const message = text(statusKey, ...statusArgs);
      if (ownStatus) ownStatus.textContent = message; else options.report!(statusKey, ...statusArgs);
    }
  }
  const stopLocale = onUiLocaleChange(refreshLocale);

  async function enterLibrary() {
    auto = false; entering = true; enter.disabled = true;
    const unavailable = "The library is available, but its view did not open. Retry entering the library later.";
    try { if (await host.enterLibrary() === false) report(unavailable); }
    catch { report(unavailable); }
    finally { entering = false; if (current()) enter.disabled = false; }
  }
  async function open(automatic: boolean) {
    if (!current() || opening || entering || !bookId) return;
    if (automatic && !auto) return;
    const version = revision, selectedId = bookId; opening = true;
    for (const node of Array.from(controls.querySelectorAll("button"))) if (node !== enter) node.disabled = true;
    report("The sample was added. Opening it in the regular reader…");
    let ready = false;
    try { ready = await host.open(selectedId, automatic); }
    catch { /* The data commit remains; only this navigation can be retried. */ }
    finally {
      if (current(version)) {
        opening = false;
        for (const node of Array.from(controls.querySelectorAll("button"))) if (node !== enter) node.disabled = false;
        if (!ready) {
          openKey = "Retry opening the sample book"; enterKey = "Return to the library"; refreshLocale();
          report("The sample was added, but could not be opened yet. Retrying uses the existing book and does not import it again.");
        }
        else report("The sample is open. You can return to the reading view.");
      }
    }
  }
  function readyControls() {
    controls.replaceChildren();
    openKey = "Open sample book";
    openButton = button(openKey, () => { auto = false; void open(false); });
    controls.append(enter); enter.hidden = false;
  }
  async function run(action: () => Promise<Result<SampleAddition>>) {
    if (!current() || busy || opening) return;
    const version = ++revision; busy = true; add.disabled = true; root.setAttribute("aria-busy", "true");
    report("The library is ready. Adding the sample through the regular importer…");
    try {
      const result = await action();
      if (!current(version)) return;
      if (!result.ok) {
        report("The library is still available. The sample result needs checking; retry checks the original import and will not recreate the library.");
        addKey = "Retry adding the sample book"; refreshLocale(); return;
      }
      controls.replaceChildren();
      if (result.value.kind === "ready") {
        bookId = result.value.bookId; report(result.value.existing ? "The existing sample book was found; its reading assets were kept." : "The sample was added; the reading library is ready.");
        readyControls();
        if (auto) await open(true);
        else {
          // Manual sample entry points can live in Settings or Library; reflect the
          // committed import/re-shelf in any already-open Library without navigating.
          try { await host.refreshLibrary(); }
          catch { report("The sample was added, but the library display did not refresh. Return to the library later; no reimport is needed."); }
        }
      } else if (result.value.kind === "source-unavailable") {
        bookId = result.value.bookId; auto = false;
        report("The existing sample reading assets were found, but the source is missing or changed. Recover the original source or restore a backup; no new identity or file was created.");
        const backup = button("Check original book and backups", () => host.openBackup(backup)); controls.append(enter); enter.hidden = false;
      } else if (result.value.kind === "choose-existing") {
        auto = false; report("Several existing books have the same source. Choose one explicitly; none was selected automatically and no copy was created.");
        for (const [index, id] of result.value.bookIds.entries()) button("Use existing sample book {0} ({1})", () => { void run(() => host.chooseExisting(id)); }, index + 1, id.slice(-8));
        controls.append(enter); enter.hidden = false;
      } else {
        auto = false; report("An earlier sample import is not settled. Choose its original operation and continue only the remaining steps; do not start another import.");
        for (const [index, entry] of result.value.imports.entries()) {
          const resume = button("Continue original import {0} ({1})", () => { void run(() => host.add({ attemptId: entry.attemptId, token: entry.token })); }, index + 1, entry.attemptId.slice(-8));
          resume.disabled = entry.status === "blocked";
        }
        controls.append(enter); enter.hidden = false;
      }
      refreshLocale();
    } catch {
      if (current(version)) { report("The library is still available, but the sample result is not confirmed. Check the original import or retry; the library will not be rolled back."); addKey = "Retry adding the sample book"; refreshLocale(); }
    } finally {
      if (current(version)) { busy = false; add.disabled = false; root.setAttribute("aria-busy", "false"); }
    }
  }
  return { element: root, start: () => run(() => host.add()), cancelNavigation,
    dispose() { if (disposed) return; disposed = true; auto = false; ++revision; stopNavigation?.(); stopLocale(); host.cancelOpening?.(); root.remove(); } };
}
