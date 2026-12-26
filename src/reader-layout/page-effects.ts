export const PAGE_BLOCK_EDGE_TOLERANCE = 2;

export function pageBlockInset(
  interval: { left: number; width: number; height: number },
  items: readonly { x: number; bottom: number }[],
  align: "center" | "bottom",
): number {
  const { left, width, height } = interval;
  if (
    !Number.isFinite(left) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return 0;
  }

  let maxBottom = 0;
  for (const { x, bottom } of items) {
    const xFromPageStart = x - left + PAGE_BLOCK_EDGE_TOLERANCE;
    if (
      xFromPageStart >= 0 &&
      xFromPageStart < width &&
      Number.isFinite(bottom) &&
      bottom > maxBottom
    ) {
      maxBottom = bottom;
    }
  }

  return pageInsetFromBottom(height, maxBottom, align);
}

export function pageInsetFromBottom(height: number, maxBottom: number, align: "center" | "bottom"): number {
  if (!Number.isFinite(height) || height <= 0 || !Number.isFinite(maxBottom) || maxBottom <= 0 || maxBottom >= height * 0.72) {
    return 0;
  }

  const remainingHeight = height - maxBottom;
  return Math.round(align === "center" ? remainingHeight / 2 : remainingHeight);
}

const pulseClass = "obe-resume-flash";
const pulseDuration = 2400;

export class ReadingPulse {
  private stop: (() => void) | undefined;

  show(node: HTMLElement | null | undefined): void {
    this.clear();
    if (!node) {
      return;
    }

    node.classList.remove(pulseClass);
    void node.offsetWidth;
    node.classList.add(pulseClass);

    const expire = (): void => {
      if (this.stop === stop) {
        this.clear();
      }
    };

    const view = node.ownerDocument.defaultView;
    let cancelExpiry: () => void;
    if (view) {
      const timer = view.setTimeout(expire, pulseDuration);
      cancelExpiry = () => view.clearTimeout(timer);
    } else {
      const timer = globalThis.setTimeout(expire, pulseDuration);
      cancelExpiry = () => globalThis.clearTimeout(timer);
    }

    const stop = (): void => {
      cancelExpiry();
      node.classList.remove(pulseClass);
    };
    this.stop = stop;
  }

  clear(): void {
    const stop = this.stop;
    this.stop = undefined;
    stop?.();
  }
}
