// Only decoded originals in the painted clip get a raster layer. Keep the page
// transform, element geometry and locator registration unchanged.
const promotedPlatesByFlow = new WeakMap<HTMLElement, Set<HTMLImageElement>>();
const visibleRasterClass = 'obe-epub-visible-raster';
const blockedTargetSelector = 'a,button,[role="button"],[data-obe-ref],[data-obe-note-unavailable]';
const blockedPlateSelector = 'a,button,[role="button"],[data-obe-ref]';

export function hitPagedPlate(
  flow: HTMLElement,
  target: Element,
  x: number,
  y: number,
): HTMLImageElement | undefined {
  const clip = flow.parentElement;
  if (!clip || !clip.isConnected || !clip.contains(target)) return undefined;
  if (target.closest(blockedTargetSelector)) return undefined;

  const containsPoint = (rect: DOMRect) =>
    x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
  if (!containsPoint(clip.getBoundingClientRect())) return undefined;

  const directPlate = target.matches('img[data-obe-epub-image="illustration"]')
    ? (target as HTMLImageElement)
    : undefined;
  const candidates: Iterable<HTMLImageElement> = directPlate
    ? [directPlate]
    : (promotedPlatesByFlow.get(flow) ?? []);

  let hit: HTMLImageElement | undefined;
  for (const image of candidates) {
    if ((target !== image && !target.contains(image)) || !flow.contains(image)) continue;
    if (image.closest(blockedPlateSelector)) continue;

    if (!Array.from(image.getClientRects()).some(containsPoint)) continue;
    if (hit) return undefined;
    hit = image;
  }

  return hit;
}

export function observeVisibleEpubPlates(
  clip: HTMLElement,
  flow: HTMLElement,
  isCurrent: () => boolean,
): (() => void) | undefined {
  const frame = flow.ownerDocument.defaultView;
  if (
    !frame ||
    typeof frame.IntersectionObserver !== 'function' ||
    typeof frame.HTMLImageElement?.prototype.decode !== 'function'
  ) {
    return undefined;
  }

  const plates = Array.from(flow.getElementsByTagName('img')).filter(
    (image) => image.dataset.obeEpubImage === 'illustration',
  );
  if (plates.length === 0) return undefined;

  const visible = new Set<HTMLImageElement>();
  const queued = new Set<HTMLImageElement>();
  const awaitingNaturalSize = new Set<HTMLImageElement>();
  const decoding = new Set<HTMLImageElement>();
  const promoted = new Set<HTMLImageElement>();
  let disposed = false;

  const isLive = (): boolean =>
    !disposed && isCurrent() && clip.isConnected && flow.parentElement === clip;
  const hasNaturalSize = (image: HTMLImageElement): boolean =>
    image.naturalWidth > 0 && image.naturalHeight > 0;

  const decodeQueuedPlate = async (image: HTMLImageElement): Promise<void> => {
    try {
      await Promise.resolve(); // A synchronous failure must not re-enter the live queue.
      if (!isLive() || !visible.has(image)) return;
      await image.decode();
      if (!isLive() || !visible.has(image) || !flow.contains(image) || !hasNaturalSize(image) || promoted.size >= 4) return;
      promoted.add(image);
      image.classList.add(visibleRasterClass);
    } catch {
      // Decode failures leave the browser's native image rendering untouched.
    } finally {
      decoding.delete(image);
      drain();
    }
  };

  function drain(): void {
    if (!isLive()) return;
    for (const image of queued) {
      if (decoding.size >= 2) break;
      queued.delete(image);
      if (decoding.has(image) || !flow.contains(image)) continue;
      const width = image.naturalWidth, height = image.naturalHeight;
      if (!(width > 0 && height > 0)) {
        if (!image.complete) awaitingNaturalSize.add(image);
        continue;
      }
      if (width * height > 8 * 1024 * 1024) continue;
      decoding.add(image);
      void decodeQueuedPlate(image);
    }
  }

  promotedPlatesByFlow.set(flow, promoted);
  const observer = new frame.IntersectionObserver(
    (entries) => {
      if (!isLive()) return;
      // Apply the entire observer batch before consuming any decode slots.
      for (const entry of entries) {
        const image = entry.target as HTMLImageElement;
        const intersectsWithArea = entry.isIntersecting && entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0;
        if (intersectsWithArea) {
          if (!visible.has(image)) {
            visible.add(image);
            if (!decoding.has(image)) queued.add(image);
          }
        } else {
          visible.delete(image);
          queued.delete(image);
          awaitingNaturalSize.delete(image);
          if (promoted.delete(image)) image.classList.remove(visibleRasterClass);
        }
      }
      drain();
    },
    { root: clip, threshold: [0, 0.01] },
  );

  const onLoad = (event: Event): void => {
    const image = event.target as HTMLImageElement;
    if (!isLive() || !awaitingNaturalSize.delete(image) || !visible.has(image)) return;
    queued.add(image);
    drain();
  };
  flow.addEventListener('load', onLoad, true);
  for (const image of plates) observer.observe(image);

  return (): void => {
    if (disposed) return;
    disposed = true;
    observer.disconnect();
    flow.removeEventListener('load', onLoad, true);
    visible.clear();
    queued.clear();
    awaitingNaturalSize.clear();

    for (const image of promoted) image.classList.remove(visibleRasterClass);
    promoted.clear();
    if (promotedPlatesByFlow.get(flow) === promoted) {
      promotedPlatesByFlow.delete(flow);
    }
  };
}
