function editable(element: Element | null): boolean {
  if (element?.closest('input, textarea')) return true;
  const host = element?.closest(
    '[contenteditable=""], [contenteditable="true" i], [contenteditable="plaintext-only" i], [contenteditable="false" i]',
  );
  return host != null && host.getAttribute('contenteditable')?.toLowerCase() !== 'false';
}

export function fallbackKey(
  e: KeyboardEvent,
  area: HTMLElement,
  container: HTMLElement,
  active: () => boolean,
  move: (d: string) => void,
): void {
  const focus = area.ownerDocument.activeElement;
  if (editable(focus)) return;

  let direction: string;
  switch (e.key) {
    case 'ArrowRight':
    case 'ArrowDown':
    case ' ':
      direction = 'next';
      break;
    case 'ArrowLeft':
    case 'ArrowUp':
      direction = 'prev';
      break;
    default:
      return;
  }

  if (!container.contains(focus) && !active()) return;
  e.preventDefault();
  move(direction);
}

interface SwipeIO {
  enabled: () => boolean;
  begin: () => void;
  abort: () => void;
  finish: () => void;
  selected: () => boolean;
  inside: (x: number, y: number) => boolean;
  dismiss: () => void;
  claim: () => void;
  move: (d: string) => void;
}

interface Gesture {
  id: number;
  startX: number;
  startY: number;
  started: number;
  axis: 'pending' | 'horizontal' | 'blocked';
  ignoringDismissedSelection: boolean;
}

export function bindFallbackSwipe(area: HTMLElement, io: SwipeIO): void {
  let gesture: Gesture | undefined;
  const now = () => area.ownerDocument.defaultView?.Date.now() ?? Date.now();

  function enabled(): boolean {
    if (io.enabled()) return true;
    gesture = undefined;
    return false;
  }

  function abort(): void {
    if (!gesture) return;
    gesture = undefined;
    io.abort();
  }

  function lockAxis(current: Gesture, touch: Touch): void {
    if (current.axis !== 'pending') return;

    const selected = io.selected();
    if (!selected) current.ignoringDismissedSelection = false;
    if (now() - current.started >= 350 || (selected && !current.ignoringDismissedSelection)) {
      current.axis = 'blocked';
      return;
    }

    const x = Math.abs(touch.clientX - current.startX);
    const y = Math.abs(touch.clientY - current.startY);
    if (Math.max(x, y) < 8) return;
    current.axis = x > y ? 'horizontal' : 'blocked';
    if (current.axis === 'horizontal') io.claim();
  }

  area.addEventListener('touchstart', (e) => {
    if (!enabled()) return;
    abort();
    const touch = e.touches?.[0];
    if (e.touches?.length !== 1 || !touch) return;

    const node = e.target as Node | null;
    const target = node?.nodeType === 1 ? (node as Element) : node?.parentElement;
    const control = target?.closest('.obe-hl, .obe-hl-popup') != null;

    const x = touch.clientX;
    const y = touch.clientY;
    const selected = !control && io.selected();
    const within = selected && io.inside(x, y);
    gesture = {
      id: touch.identifier,
      startX: x,
      startY: y,
      started: now(),
      axis: control || within ? 'blocked' : 'pending',
      ignoringDismissedSelection: selected && !within,
    };
    io.begin();
    if (gesture?.ignoringDismissedSelection) io.dismiss();
  });

  area.addEventListener('touchmove', (e) => {
    if (!enabled() || !gesture) return;
    const touch = e.touches?.[0];
    if (e.touches?.length !== 1 || !touch || touch.identifier !== gesture.id) {
      abort();
      return;
    }

    const current = gesture;
    lockAxis(current, touch);
    if (current.axis === 'horizontal') e.preventDefault();
  }, { passive: false });

  area.addEventListener('touchend', (e) => {
    if (!enabled() || !gesture) return;
    if (e.touches?.length) {
      abort();
      return;
    }

    const current = gesture;
    gesture = undefined;
    try {
      const end = e.changedTouches?.[0];
      if (current.axis !== 'horizontal' || !end || end.identifier !== current.id) return;
      const distance = end.clientX - current.startX;
      if (Math.abs(distance) > 44) io.move(distance < 0 ? 'next' : 'prev');
    } finally {
      io.finish();
    }
  });

  area.addEventListener('touchcancel', () => {
    if (enabled()) abort();
  });
}

export function footnotePage(
  container: Element,
  node: Element,
  span: number,
  columns: number,
  pages: number,
): number {
  const offset = node.getBoundingClientRect().left - container.getBoundingClientRect().left;
  const column = Math.round(offset / (span / columns));
  return Math.max(0, Math.min(pages - 1, Math.floor(column / columns)));
}

export function bindBookDrop(
  box: HTMLElement,
  deliver: (files: File[], skipped: number) => void,
): () => void {
  let depth = 0;

  function fileTransfer(e: DragEvent): DataTransfer | null {
    const transfer = e.dataTransfer;
    return transfer && Array.from(transfer.types ?? []).includes('Files') ? transfer : null;
  }

  function clear(): void {
    depth = 0;
    box.classList.remove('obe-lib-dragging');
  }

  function enter(e: DragEvent): void {
    if (!fileTransfer(e)) return;
    e.preventDefault();
    depth += 1;
    box.classList.add('obe-lib-dragging');
  }

  function leave(e: DragEvent): void {
    if (!fileTransfer(e) || depth === 0) return;
    depth -= 1;
    if (depth === 0) clear();
  }

  function over(e: DragEvent): void {
    const transfer = fileTransfer(e);
    if (!transfer) return;
    e.preventDefault();
    transfer.dropEffect = 'copy';
  }

  function drop(e: DragEvent): void {
    const transfer = fileTransfer(e);
    if (!transfer) return;
    e.preventDefault();
    clear();

    const files = Array.from(transfer.files ?? []);
    const items = Array.from(transfer.items ?? []).filter((item) => item.kind !== 'string');
    if (items.length !== files.length) {
      deliver(files, 0);
      return;
    }

    const kept = files.filter((_, index) => {
      const entry = items[index]?.webkitGetAsEntry?.();
      return entry == null || entry.isFile === true;
    });
    deliver(kept, files.length - kept.length);
  }

  box.addEventListener('dragenter', enter);
  box.addEventListener('dragleave', leave);
  box.addEventListener('dragover', over);
  box.addEventListener('drop', drop);
  return () => {
    box.removeEventListener('dragenter', enter);
    box.removeEventListener('dragleave', leave);
    box.removeEventListener('dragover', over);
    box.removeEventListener('drop', drop);
    clear();
  };
}
