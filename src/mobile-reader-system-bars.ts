type ReaderBarsPhase = "hide" | "restore" | "setup";
type ReaderBarsErrorHandler = (phase: ReaderBarsPhase) => void;
type NativeMethod = (this: object) => unknown;
type NativeBars = { nav: object; hide: NativeMethod; restore: NativeMethod };
type ReaderBarsOwner = {
  token: symbol;
  visible: boolean;
  native?: NativeBars;
  doc?: Document;
  isCurrent?: () => boolean;
  onError?: ReaderBarsErrorHandler;
  listener?: () => void;
  transition?: ReaderBarsTransition;
};
type ReaderBarsTransition = Readonly<{ phase: "hide" | "restore"; startedAt: number }>;
type ReaderBarsPair = NativeBars & { token: symbol; observedHostMarker?: boolean; resyncRequested?: boolean };
type ReaderBarsChannel = {
  version: 1;
  owner?: ReaderBarsOwner;
  pair?: ReaderBarsPair;
  running: boolean;
  disabled: boolean;
  reported: boolean;
};
type ReaderBarsHandle = {
  setVisible(visible: boolean): void;
  navigationTransition(): ReaderBarsTransition | null;
  holdsHiddenNavigation(): boolean;
  reconcileAfterEdgeTap(): void;
  dispose(): void;
};

// Keep this slot across plugin reload: a pending native hide still needs its matching restore.
const READER_BARS_SLOT = Symbol.for("ob-ebook.mobile-reader-system-bars.v1");
const inert: ReaderBarsHandle = {
  navigationTransition() { return null; },
  setVisible() {}, holdsHiddenNavigation() { return false; }, reconcileAfterEdgeTap() {}, dispose() {},
};

function readerBarsChannel(app: object): ReaderBarsChannel {
  const slot = Object.getOwnPropertyDescriptor(app, READER_BARS_SLOT);
  if (slot) {
    const channel = slot.value as ReaderBarsChannel | undefined;
    if (channel?.version === 1 && typeof channel.running === "boolean"
      && typeof channel.disabled === "boolean" && typeof channel.reported === "boolean") return channel;
    throw new Error("Unavailable system bar coordination slot");
  }
  const channel: ReaderBarsChannel = { version: 1, running: false, disabled: false, reported: false };
  Object.defineProperty(app, READER_BARS_SLOT, { value: channel });
  if (Object.getOwnPropertyDescriptor(app, READER_BARS_SLOT)?.value !== channel) throw new Error("Unavailable system bar coordination slot");
  return channel;
}

function reportFailure(observer: ReaderBarsErrorHandler | undefined, phase: ReaderBarsPhase) {
  try {
    if (observer) observer(phase);
    else console.error("GlossTrail: mobile Reader system bars failed", phase);
  } catch { /* An observer does not own the outstanding native pair. */ }
}

function disableChannel(channel: ReaderBarsChannel, phase: ReaderBarsPhase, fallback?: ReaderBarsErrorHandler) {
  channel.disabled = true;
  if (!channel.reported) {
    channel.reported = true;
    reportFailure(channel.owner?.onError ?? fallback, phase);
  }
}

function release(channel: ReaderBarsChannel, owner: ReaderBarsOwner) {
  if (channel.owner !== owner) return;
  const { listener, doc, onError } = owner;
  channel.owner = undefined;
  owner.doc = owner.listener = owner.isCurrent = owner.onError = owner.native = undefined;
  owner.transition = undefined;
  try { if (doc && listener) doc.removeEventListener("visibilitychange", listener); }
  catch { disableChannel(channel, "setup", onError); }
}

function nativeBars(app: object): NativeBars | undefined {
  const nav = (app as { mobileNavbar?: unknown }).mobileNavbar;
  if (!nav || (typeof nav !== "object" && typeof nav !== "function")) return undefined;
  const { hideNavigation: hide, restoreNavigation: restore } = nav as { hideNavigation?: unknown; restoreNavigation?: unknown };
  return typeof hide === "function" && typeof restore === "function"
    ? { nav, hide: hide as NativeMethod, restore: restore as NativeMethod } : undefined;
}

function target(channel: ReaderBarsChannel): ReaderBarsPair | undefined {
  const owner = channel.owner;
  if (!owner?.native || owner.visible || channel.disabled) return undefined;
  try {
    const native = owner.native;
    if (owner.doc?.visibilityState !== "hidden" && owner.isCurrent?.()
      && channel.owner === owner && !channel.disabled && !owner.visible && owner.native === native) {
      return { ...native, token: owner.token };
    }
  } catch { disableChannel(channel, "setup"); }
  return undefined;
}

function hostMarker(doc?: Document): boolean | undefined {
  return doc?.body?.classList.contains("is-hidden-nav");
}

function hideAndObserve(pair: ReaderBarsPair, doc?: Document): unknown {
  const before = hostMarker(doc);
  const result = pair.hide.call(pair.nav);
  // This is evidence of a synchronous SDK request, not of actual OS bar visibility.
  pair.observedHostMarker = before === false && hostMarker(doc) === true;
  return result;
}

function consumeResync(pair: ReaderBarsPair | undefined, channel: ReaderBarsChannel): boolean {
  if (!pair) return false;
  const renew = pair.resyncRequested && hostMarker(channel.owner?.doc) === false;
  pair.resyncRequested = false;
  return renew === true;
}

function recordTransition(channel: ReaderBarsChannel, pair: ReaderBarsPair, phase: ReaderBarsTransition["phase"]) {
  const owner = channel.owner;
  if (owner?.token === pair.token) owner.transition = Object.freeze({ phase, startedAt: Date.now() });
}

async function drainReaderBars(channel: ReaderBarsChannel): Promise<void> {
  try {
    for (;;) {
      const token = channel.owner?.token;
      const desired = target(channel);
      if (channel.owner?.token !== token) continue; // The guard can replace its owner synchronously.
      const pending = channel.pair;
      const renew = consumeResync(pending, channel);
      if (pending) {
        if (pending.token === desired?.token && !renew) return;
        // Claim the one restore before handing control to the SDK, even if it throws.
        channel.pair = undefined;
        recordTransition(channel, pending, "restore");
        try { await pending.restore.call(pending.nav); }
        catch { disableChannel(channel, "restore"); }
      } else {
        if (!desired) return;
        // A throwing hide can already have changed OS state; retain the exact pair.
        channel.pair = desired;
        recordTransition(channel, desired, "hide");
        try { await hideAndObserve(desired, channel.owner?.doc); }
        catch { disableChannel(channel, "hide"); }
      }
    }
  } finally { channel.running = false; }
}

function kickReaderBars(channel: ReaderBarsChannel) {
  if (!channel.running) {
    channel.running = true;
    // No timeout or retry: native work may have been dispatched even if it never settles.
    void drainReaderBars(channel);
  }
}

function handleFor(channel: ReaderBarsChannel, owner: ReaderBarsOwner): ReaderBarsHandle {
  return {
    setVisible(visible) {
      if (channel.owner !== owner) return;
      owner.visible = visible;
      kickReaderBars(channel);
    },
    navigationTransition() {
      return channel.owner === owner && !channel.disabled ? owner.transition ?? null : null;
    },
    holdsHiddenNavigation() {
      return channel.pair?.token === owner.token && target(channel)?.token === owner.token
        && hostMarker(owner.doc) === true;
    },
    reconcileAfterEdgeTap() {
      if (channel.owner !== owner || owner.visible || channel.disabled) return;
      const pair = channel.pair;
      if (pair?.token === owner.token && pair.observedHostMarker && hostMarker(owner.doc) === false) {
        pair.resyncRequested = true;
        kickReaderBars(channel);
      }
    },
    dispose() {
      release(channel, owner);
      kickReaderBars(channel);
    },
  };
}

export function createMobileReaderSystemBarsOwner(app: object, doc: Document, isCurrent: () => boolean,
  onError?: ReaderBarsErrorHandler): ReaderBarsHandle {
  let channel: ReaderBarsChannel | undefined, owner: ReaderBarsOwner | undefined;
  try {
    const shared = channel = readerBarsChannel(app);
    if (shared.owner) release(shared, shared.owner);
    const native = shared.disabled ? undefined : nativeBars(app);
    if (!native) { kickReaderBars(shared); return inert; }
    const listener = () => { kickReaderBars(shared); };
    owner = { token: Symbol(), visible: true, native, doc, isCurrent, onError, listener };
    shared.owner = owner;
    doc.addEventListener("visibilitychange", listener);
    kickReaderBars(shared);
    return handleFor(shared, owner);
  } catch {
    if (!channel) reportFailure(onError, "setup");
    else {
      disableChannel(channel, "setup", onError);
      if (owner) release(channel, owner);
      kickReaderBars(channel);
    }
    return inert;
  }
}
