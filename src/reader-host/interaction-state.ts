import { createEl } from "../document-elements";
export function readMenuSelection(
  selection: Selection | null,
): { text: string; ranges: Range[] } | null {
  if (!selection) return null;

  try {
    const rangeCount = selection.rangeCount;
    if (selection.isCollapsed || !Number.isInteger(rangeCount) || rangeCount < 1) {
      return null;
    }

    const text = selection.toString();
    if (!text.trim()) return null;

    const ranges: Range[] = [];
    for (let index = 0; index < rangeCount; index++) {
      const range = selection.getRangeAt(index);
      if (!range) return null;
      ranges.push(range);
    }
    return { text, ranges };
  } catch {
    return null;
  }
}

export function showLayoutActivity(
  root: HTMLElement | null | undefined,
  busy: boolean,
): void {
  if (!root) return;

  let spinner = root.querySelector<HTMLElement>(":scope > .obe-relayout-spin");
  if (busy && !spinner) {
    const doc = root.ownerDocument;
    spinner = createEl(doc, "div");
    spinner.className = "obe-relayout-spin";
    spinner.setAttribute("aria-hidden", "true");

    const ring = createEl(doc, "div");
    ring.className = "obe-relayout-ring";
    spinner.appendChild(ring);
    root.appendChild(spinner);
  }

  if (spinner) spinner.hidden = !busy;
  root.classList.toggle("obe-relayouting", busy);
}

export function releaseReaderModal(
  owner: { _openReaderModal?: unknown },
  closing: object,
): boolean {
  if (Object(closing) !== closing || owner._openReaderModal !== closing) {
    return false;
  }

  owner._openReaderModal = null;
  return true;
}
