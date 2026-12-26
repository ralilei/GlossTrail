type InertLeaseState = {
  count: number;
  originalProperty: boolean;
  originalAttribute: boolean;
};

const inertLeases = new WeakMap<HTMLElement, InertLeaseState>();

export function isolateReaderSettingsBackground(
  root: HTMLElement,
  overlay: HTMLElement,
): () => void {
  const snapshot = Array.from(root.children).filter((child) => child !== overlay);
  const acquired: HTMLElement[] = [];

  for (const child of snapshot) {
    const element = child as HTMLElement;
    let state = inertLeases.get(element);

    if (!state) {
      state = {
        count: 0,
        originalProperty: element.inert === true,
        originalAttribute: element.hasAttribute('inert'),
      };
      inertLeases.set(element, state);
    }

    state.count += 1;
    element.inert = true;
    element.setAttribute('inert', '');
    acquired.push(element);
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;

    for (const element of acquired) {
      const state = inertLeases.get(element);
      if (!state) continue;

      state.count -= 1;
      if (state.count === 0) {
        element.inert = state.originalProperty;
        if (state.originalAttribute) {
          element.setAttribute('inert', '');
        } else {
          element.removeAttribute('inert');
        }
        inertLeases.delete(element);
      }
    }

    acquired.length = 0;
  };
}
