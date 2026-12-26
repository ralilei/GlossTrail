export interface EpubNavigationItemLike {
  id?: unknown;
  href?: unknown;
  label?: unknown;
  subitems?: unknown;
  children?: unknown;
}

export interface EpubTocHref {
  sourceHref: string;
  fragment: string | null;
}

export type EpubTocTargetStatus =
  | 'resolved'
  | 'file-missing'
  | 'fragment-missing'
  | 'unresolved';

export interface EpubTocItem {
  id: string;
  label: string;
  href: string;
  sourceHref: string;
  fragment: string | null;
  level: number;
  order: number;
  targetStatus: EpubTocTargetStatus;
  bookPage: number | null;
  marker?: string;
}

export interface EpubTocDiagnostic {
  code: 'invalid-item' | 'missing-file' | 'missing-fragment';
  label?: string;
  href?: string;
}

export interface EpubTocResult {
  items: EpubTocItem[];
  diagnostics: EpubTocDiagnostic[];
}

export interface EpubTocResolveOptions {
  spineHrefs?: Iterable<string>;
  fragmentExists?: (sourceHref: string, fragment: string) => boolean;
}

export interface EpubPageListItemLike {
  href?: unknown;
  page?: unknown;
}

export interface EpubPageListLike {
  pageList?: unknown;
  pages?: unknown;
}

export interface TocBlockItem {
  block: number;
}

function toText(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value)
    : '';
}

function decodeWholeComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Normalize a path for display and matching only. This does not establish that
 * the resulting path is a safe or authoritative archive resource location.
 */
function normalizePathOnce(value: string): string {
  const decoded = decodeWholeComponent(value.trim()).replace(/\\/g, '/');
  const rooted = decoded.startsWith('/');
  const segments: string[] = [];

  for (const segment of decoded.split('/')) {
    if (segment === '' || segment === '.') continue;

    if (segment === '..') {
      const last = segments[segments.length - 1];
      if (last !== undefined && last !== '..') {
        segments.pop();
      } else if (!rooted) {
        segments.push('..');
      }
      continue;
    }

    segments.push(segment);
  }

  return segments.join('/');
}

function baseParentDirectory(baseHref: unknown): string {
  const normalizedBase = normalizePathOnce(toText(baseHref));
  const lastSlash = normalizedBase.lastIndexOf('/');
  return lastSlash < 0 ? '' : normalizedBase.slice(0, lastSlash);
}

export function splitEpubHref(
  href: unknown,
  baseHref: string = '',
): EpubTocHref {
  const raw = toText(href).trim();
  const hashIndex = raw.indexOf('#');
  const rawPath = hashIndex < 0 ? raw : raw.slice(0, hashIndex);
  const rawFragment = hashIndex < 0 ? '' : raw.slice(hashIndex + 1);

  let sourceHref: string;
  if (rawPath.startsWith('/')) {
    // Only a literal leading slash bypasses the base and gets one pass.
    sourceHref = normalizePathOnce(rawPath);
  } else {
    const parent = baseParentDirectory(baseHref);
    const joined = parent === '' ? rawPath : `${parent}/${rawPath}`;
    sourceHref = normalizePathOnce(normalizePathOnce(joined));
  }

  return {
    sourceHref,
    fragment: rawFragment === '' ? null : decodeWholeComponent(rawFragment),
  };
}

export function normalizeEpubHref(
  href: unknown,
  baseHref: string = '',
): EpubTocHref {
  return splitEpubHref(href, baseHref);
}

export function normalizeSpineHref(
  href: unknown,
  baseHref: string = '',
): string {
  return normalizeEpubHref(href, baseHref).sourceHref;
}

export function epubPathsMatch(left: string, right: string): boolean {
  if (left === right) return true;
  if (left === '' || right === '') return false;
  return left.endsWith(`/${right}`) || right.endsWith(`/${left}`);
}

export function flattenEpubNavigation(
  navigation: unknown,
  options?: { baseHref?: string },
): EpubTocResult {
  const items: EpubTocItem[] = [];
  const diagnostics: EpubTocDiagnostic[] = [];
  if (!Array.isArray(navigation)) return { items, diagnostics };

  const baseHref = options?.baseHref ?? '';

  const visit = (entries: unknown[], level: number): void => {
    for (const candidate of entries) {
      if (candidate === null || typeof candidate !== 'object') continue;

      const entry = candidate as EpubNavigationItemLike;
      const label = toText(entry.label).replace(/\s+/g, ' ').trim();
      const href = toText(entry.href).trim();

      if (label === '' || href === '') {
        const diagnostic: EpubTocDiagnostic = {
          code: 'invalid-item',
          label: label === '' ? undefined : label,
          href: href === '' ? undefined : href,
        };
        diagnostics.push(diagnostic);
      } else {
        const order = items.length;
        const idText = toText(entry.id).trim();
        const normalized = normalizeEpubHref(href, baseHref);
        items.push({
          id: idText === '' ? `epub-toc-${order + 1}` : idText,
          label,
          href,
          sourceHref: normalized.sourceHref,
          fragment: normalized.fragment,
          level,
          order,
          targetStatus: 'unresolved',
          bookPage: null,
        });
      }

      const childValue = entry.subitems ?? entry.children;
      if (Array.isArray(childValue)) visit(childValue, level + 1);
    }
  };

  visit(navigation, 0);
  return { items, diagnostics };
}

export function resolveEpubTocTargets(
  items: readonly EpubTocItem[],
  options?: EpubTocResolveOptions,
): EpubTocResult {
  const diagnostics: EpubTocDiagnostic[] = [];
  const spinePaths = options?.spineHrefs === undefined
    ? []
    : Array.from(options.spineHrefs, href => normalizeSpineHref(href));
  const hasSpine = spinePaths.length > 0;

  const resolvedItems = items.map(item => {
    let targetStatus: EpubTocTargetStatus;

    if (
      hasSpine &&
      !spinePaths.some(spinePath => epubPathsMatch(spinePath, item.sourceHref))
    ) {
      targetStatus = 'file-missing';
      diagnostics.push({
        code: 'missing-file',
        label: item.label,
        href: item.href,
      });
    } else if (item.fragment !== null && item.fragment !== '' && options?.fragmentExists) {
      if (options.fragmentExists(item.sourceHref, item.fragment)) {
        targetStatus = 'resolved';
      } else {
        targetStatus = 'fragment-missing';
        diagnostics.push({
          code: 'missing-fragment',
          label: item.label,
          href: item.href,
        });
      }
    } else if (item.fragment !== null && item.fragment !== '') {
      targetStatus = 'unresolved';
    } else {
      targetStatus = 'resolved';
    }

    return { ...item, targetStatus };
  });

  return { items: resolvedItems, diagnostics };
}

export function normalizeEpubPageList(
  value: unknown,
  options?: { baseHref?: string },
): { sourceHref: string; fragment: string | null; page: number }[] {
  let entries: unknown[];

  if (Array.isArray(value)) {
    entries = value;
  } else if (value !== null && typeof value === 'object') {
    const pageList = (value as EpubPageListLike).pageList;
    const pages = (value as EpubPageListLike).pages;
    entries = Array.isArray(pageList)
      ? pageList
      : Array.isArray(pages)
        ? pages
        : [];
  } else {
    return [];
  }

  const normalized: { sourceHref: string; fragment: string | null; page: number }[] = [];
  const baseHref = options?.baseHref ?? '';

  for (const candidate of entries) {
    if (candidate === null || typeof candidate !== 'object') continue;
    const entry = candidate as EpubPageListItemLike;
    const pageValue = entry.page;
    if (pageValue === undefined || pageValue === null) continue;
    if (typeof pageValue === 'string' && pageValue.trim() === '') continue;

    const page = Number(pageValue);
    if (!Number.isSafeInteger(page) || page < 0) continue;

    const href = normalizeEpubHref(entry.href, baseHref);
    if (href.sourceHref === '') continue;

    normalized.push({
      sourceHref: href.sourceHref,
      fragment: href.fragment,
      page,
    });
  }

  return normalized;
}

export function attachEpubPageList(
  items: readonly EpubTocItem[],
  value: unknown,
  options?: { baseHref?: string },
): EpubTocItem[] {
  const pages = normalizeEpubPageList(value, options);

  return items.map(item => {
    const matchingPage = pages.find(page =>
      epubPathsMatch(item.sourceHref, page.sourceHref) &&
      (page.fragment === null || page.fragment === item.fragment),
    );

    return matchingPage === undefined
      ? item
      : { ...item, bookPage: matchingPage.page };
  });
}

export function activeTocItemIndex(
  items: readonly TocBlockItem[],
  currentBlock: number,
  currentSpread?: number | null,
  itemSpreads?: readonly (number | null)[],
): number {
  if (!Number.isSafeInteger(currentBlock) || currentBlock < 0) return -1;

  const hasCurrentSpread = Number.isSafeInteger(currentSpread);
  let bestIndex = -1;
  let bestBlock = -1;
  let bestIsSameSpread = false;

  for (let index = 0; index < items.length; index += 1) {
    const block = items[index]?.block;
    if (!Number.isSafeInteger(block) || block < 0) continue;

    const onCurrentSpread = hasCurrentSpread &&
      itemSpreads !== undefined &&
      Number.isSafeInteger(itemSpreads[index]) &&
      itemSpreads[index] === currentSpread;
    const atOrBeforeCurrentBlock = block <= currentBlock;
    if (!atOrBeforeCurrentBlock && !onCurrentSpread) continue;

    if (
      block > bestBlock ||
      (block === bestBlock && onCurrentSpread && !bestIsSameSpread) ||
      (block === bestBlock && onCurrentSpread === bestIsSameSpread && index > bestIndex)
    ) {
      bestIndex = index;
      bestBlock = block;
      bestIsSameSpread = onCurrentSpread;
    }
  }

  return bestIndex;
}
