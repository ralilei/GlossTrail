export const LEGACY_BLOCK_SELECTOR = "p,h1,h2,h3,h4";

const LEGACY_UNSUPPORTED_BLOCK_TAGS = new Set([
  "BLOCKQUOTE", "DD", "DL", "DT", "FIGCAPTION", "FIGURE", "H5", "H6", "LI", "OL",
  "PRE", "TABLE", "TBODY", "TD", "TFOOT", "TH", "THEAD", "TR", "UL",
]);

export type SelectionFailureReason =
  | "empty-selection"
  | "outside-flow"
  | "missing-section"
  | "cross-section"
  | "unsupported-block"
  | "overlap";

export interface SelectionValidationOptions {
  requireSection?: boolean;
  rejectUnsupportedLegacy?: boolean;
  rejectExistingHighlights?: boolean;
}

export interface SelectionValidationSuccess {
  ok: true;
  range: Range;
  quote: string;
  startSection: Element | null;
  endSection: Element | null;
  section: Element | null;
}

export interface SelectionValidationFailure {
  ok: false;
  reason: SelectionFailureReason;
  startSection: Element | null;
  endSection: Element | null;
  element?: Element | null;
}

export type SelectionValidation = SelectionValidationSuccess | SelectionValidationFailure;

function pointElement(node: Node | null): Element | null {
  if (!node) return null;
  if (node.nodeType === Node.ELEMENT_NODE) return node as Element;
  return node.parentElement;
}

export function sectionForPoint(node: Node | null | undefined): Element | null {
  return pointElement(node ?? null)?.closest(".obe-section") ?? null;
}

function isInside(root: Element, node: Node): boolean {
  return node === root || root.contains(node);
}

function intersects(range: Range, node: Node): boolean {
  try {
    return range.intersectsNode(node);
  } catch {
    return false;
  }
}

export function findUnsupportedLegacyBlock(range: Range, flow: Element): Element | null {
  for (const element of Array.from(flow.querySelectorAll("*"))) {
    if (!LEGACY_UNSUPPORTED_BLOCK_TAGS.has(element.tagName)) continue;
    if (intersects(range, element)) return element;
  }
  return null;
}

export function rangeIntersectsExistingHighlight(range: Range, root: Element): boolean {
  if (root.matches(".obe-hl") && intersects(range, root)) return true;
  const candidates = root.querySelectorAll(".obe-hl");
  for (let index = 0; index < candidates.length; index++) {
    if (intersects(range, candidates[index])) return true;
  }
  return false;
}

export function validateReaderSelection(
  range: Range | null | undefined,
  flow: Element | null | undefined,
  options: SelectionValidationOptions = {},
): SelectionValidation {
  const startSection = range ? sectionForPoint(range.startContainer) : null;
  const endSection = range ? sectionForPoint(range.endContainer) : null;
  if (!range || range.collapsed || !flow) {
    return { ok: false, reason: !range || range.collapsed ? "empty-selection" : "outside-flow", startSection, endSection };
  }
  if (!isInside(flow, range.startContainer) || !isInside(flow, range.endContainer)) {
    return { ok: false, reason: "outside-flow", startSection, endSection };
  }

  const requireSection = options.requireSection === true;
  if (requireSection && (!startSection || !endSection)) {
    return { ok: false, reason: "missing-section", startSection, endSection };
  }
  if (startSection && endSection && startSection !== endSection) {
    return { ok: false, reason: "cross-section", startSection, endSection };
  }

  if (options.rejectUnsupportedLegacy) {
    const element = findUnsupportedLegacyBlock(range, flow);
    if (element) return { ok: false, reason: "unsupported-block", startSection, endSection, element };
  }
  if (options.rejectExistingHighlights && rangeIntersectsExistingHighlight(range, flow)) {
    return { ok: false, reason: "overlap", startSection, endSection };
  }

  let quote: string;
  try {
    quote = range.toString();
  } catch {
    quote = "";
  }
  if (!quote) return { ok: false, reason: "empty-selection", startSection, endSection };

  return {
    ok: true,
    range: range.cloneRange(),
    quote,
    startSection,
    endSection,
    section: startSection && startSection === endSection ? startSection : null,
  };
}

export interface HighlightRecord {
  id: string;
  [key: string]: unknown;
}

export type HighlightStore<T extends HighlightRecord> = Record<string, T[]>;

export type HighlightBatchResult<T extends HighlightRecord> =
  | { ok: true; store: HighlightStore<T> }
  | { ok: false; reason: "invalid-store" | "invalid-highlight" | "highlight-conflict" | "persistence-failed"; error?: unknown };

function cloneValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function sameValue(left: unknown, right: unknown): boolean {
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

export function mergeHighlightBatch<T extends HighlightRecord>(
  disk: unknown,
  path: string,
  additions: readonly T[],
  local: readonly T[] = [],
): HighlightBatchResult<T> {
  if (!disk || typeof disk !== "object" || Array.isArray(disk)) return { ok: false, reason: "invalid-store" };
  if (!path || ![local, additions].every(Array.isArray)) return { ok: false, reason: "invalid-highlight" };

  let store: HighlightStore<T>;
  try {
    store = cloneValue(disk as HighlightStore<T>);
  } catch (error) {
    return { ok: false, reason: "invalid-store", error };
  }
  if (store[path] !== undefined && !Array.isArray(store[path])) return { ok: false, reason: "invalid-store" };
  if (!store[path]) store[path] = [];

  const byId = new Map(store[path].map((item) => [item?.id, item]));
  for (const item of [...local, ...additions]) {
    if (!item || typeof item.id !== "string" || item.id.length === 0) {
      return { ok: false, reason: "invalid-highlight" };
    }
    const previous = byId.get(item.id);
    if (previous) {
      if (!sameValue(previous, item)) return { ok: false, reason: "highlight-conflict" };
      continue;
    }
    const copy = cloneValue(item);
    store[path].push(copy);
    byId.set(item.id, copy);
  }
  return { ok: true, store };
}

export async function persistHighlightsBatch<T extends HighlightRecord>(
  load: () => Promise<unknown>,
  save: (store: HighlightStore<T>) => Promise<void>,
  path: string,
  additions: readonly T[],
  local: readonly T[] = [],
): Promise<HighlightBatchResult<T>> {
  try {
    const disk = await load();
    const merged = mergeHighlightBatch<T>(disk, path, additions, local);
    if (!merged.ok) return merged;
    await save(merged.store);
    return merged;
  } catch (error) {
    return { ok: false, reason: "persistence-failed", error };
  }
}
