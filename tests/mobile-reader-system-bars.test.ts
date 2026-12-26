import { afterEach, describe, expect, it, vi } from "vitest";
import { createMobileReaderSystemBarsOwner } from "../src/mobile-reader-system-bars";

type Owner = ReturnType<typeof createMobileReaderSystemBarsOwner>;
const owners: Owner[] = [];

function create(
  app: object,
  doc = document.implementation.createHTMLDocument(),
  isCurrent = () => true,
  onError?: (phase: "hide" | "restore" | "setup") => void,
): Owner {
  const owner = createMobileReaderSystemBarsOwner(app, doc, isCurrent, onError);
  owners.push(owner);
  return owner;
}

function deferred() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function flush() {
  // Drain the short native/thenable chain, without timers or native timeout guesses.
  for (let index = 0; index < 16; index++) await Promise.resolve();
}

function fixture() {
  const calls: string[] = [];
  const nav = {
    hideNavigation: vi.fn(function (this: unknown): unknown {
      expect(this).toBe(nav);
      calls.push("hide");
      return undefined;
    }),
    restoreNavigation: vi.fn(function (this: unknown): unknown {
      expect(this).toBe(nav);
      calls.push("restore");
      return undefined;
    }),
  };
  return { app: { mobileNavbar: nav }, nav, calls };
}

function visibilityDocument() {
  const doc = document.implementation.createHTMLDocument();
  let state: DocumentVisibilityState = "visible";
  Object.defineProperty(doc, "visibilityState", { configurable: true, get: () => state });
  return {
    doc,
    change(next: DocumentVisibilityState) {
      state = next;
      doc.dispatchEvent(new Event("visibilitychange"));
    },
  };
}

afterEach(async () => {
  for (const owner of owners.splice(0)) owner.dispose();
  await flush();
  vi.restoreAllMocks();
});

describe("mobile Reader native system bar ownership", () => {
  it("does not touch native state for initial/repeated visible or visible disposal", async () => {
    const { app, calls } = fixture();
    const owner = create(app);
    expect(owner.setVisible(true)).toBeUndefined();
    owner.setVisible(true);
    owner.dispose();
    owner.dispose();
    await flush();
    expect(calls).toEqual([]);
  });

  it("captures both native methods and their receiver, pairing only its own hide", async () => {
    const { app, nav, calls } = fixture();
    const owner = create(app);
    nav.hideNavigation = vi.fn(() => { throw new Error("must use captured hide"); });
    nav.restoreNavigation = vi.fn(() => { throw new Error("must use captured restore"); });
    owner.setVisible(false);
    owner.setVisible(false);
    await flush();
    expect(calls).toEqual(["hide"]);
    owner.setVisible(true);
    owner.setVisible(true);
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
    owner.dispose();
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
  });

  it("does not treat a pre-existing host marker as evidence from this native pair", async () => {
    const { app, calls } = fixture();
    const doc = document.implementation.createHTMLDocument();
    doc.body.classList.add("is-hidden-nav");
    const owner = create(app, doc);
    owner.setVisible(false);
    await flush();
    doc.body.classList.remove("is-hidden-nav");
    owner.reconcileAfterEdgeTap();
    await flush();
    expect(calls).toEqual(["hide"]);
    owner.setVisible(true);
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
  });

  it.each([false, true])("drains an edge reconciliation queued behind a pending hide without reviving a disposed owner (%s)", async (dispose) => {
    const { app, nav, calls } = fixture();
    const doc = document.implementation.createHTMLDocument();
    const pending = deferred();
    nav.hideNavigation.mockImplementation(function (this: unknown) {
      expect(this).toBe(nav);
      calls.push("hide");
      doc.body.classList.add("is-hidden-nav");
      return pending.promise;
    });
    const owner = create(app, doc);
    owner.setVisible(false);
    doc.body.classList.remove("is-hidden-nav"); // Host restore before the edge click.
    owner.reconcileAfterEdgeTap();
    owner.reconcileAfterEdgeTap();
    expect(calls).toEqual(["hide"]);
    if (dispose) owner.dispose();
    pending.resolve();
    await flush();
    expect(calls).toEqual(dispose ? ["hide", "restore"] : ["hide", "restore", "hide"]);
  });

  it.each([
    {},
    { mobileNavbar: null },
    { mobileNavbar: { hideNavigation: vi.fn() } },
    { mobileNavbar: { restoreNavigation: vi.fn() } },
    { mobileNavbar: { hideNavigation: 1, restoreNavigation: vi.fn() } },
  ])("quietly degrades without a complete native pair (%#)", async (app) => {
    const error = vi.fn();
    const owner = create(app, undefined, undefined, error);
    owner.setVisible(false);
    owner.setVisible(true);
    owner.dispose();
    await flush();
    expect(error).not.toHaveBeenCalled();
    const nav = "mobileNavbar" in app ? app.mobileNavbar : null;
    if (nav && typeof nav.hideNavigation === "function") expect(nav.hideNavigation).not.toHaveBeenCalled();
    if (nav && typeof nav.restoreNavigation === "function") expect(nav.restoreNavigation).not.toHaveBeenCalled();
  });

  it("coalesces quick toggles while hide is pending to the latest hidden target", async () => {
    const pending = deferred();
    const { app, nav, calls } = fixture();
    nav.hideNavigation.mockImplementationOnce(() => { calls.push("hide"); return pending.promise; });
    const owner = create(app);
    owner.setVisible(false);
    owner.setVisible(true);
    owner.setVisible(false);
    owner.setVisible(false);
    expect(calls).toEqual(["hide"]);
    pending.resolve();
    await flush();
    expect(calls).toEqual(["hide"]);
    owner.setVisible(true);
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
  });

  it("waits for pending hide before the latest visible target can restore", async () => {
    const pending = deferred();
    const { app, nav, calls } = fixture();
    nav.hideNavigation.mockImplementationOnce(() => { calls.push("hide"); return pending.promise; });
    const owner = create(app);
    owner.setVisible(false);
    owner.setVisible(true);
    await flush();
    expect(calls).toEqual(["hide"]);
    pending.resolve();
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
  });

  it("coalesces targets during restore and never overlaps native operations", async () => {
    const pending = deferred();
    const { app, nav, calls } = fixture();
    nav.restoreNavigation.mockImplementationOnce(() => { calls.push("restore"); return pending.promise; });
    const owner = create(app);
    owner.setVisible(false);
    await flush();
    owner.setVisible(true);
    owner.setVisible(false);
    owner.setVisible(true);
    owner.setVisible(false);
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
    pending.resolve();
    await flush();
    expect(calls).toEqual(["hide", "restore", "hide"]);
  });

  it("settles an old owner's hide and restore before a replacement can hide", async () => {
    const firstHide = deferred();
    const firstRestore = deferred();
    const calls: string[] = [];
    const app = { mobileNavbar: {
      hideNavigation: () => { calls.push("A.hide"); return firstHide.promise; },
      restoreNavigation: () => { calls.push("A.restore"); return firstRestore.promise; },
    } };
    const a = create(app);
    a.setVisible(false);
    app.mobileNavbar = {
      hideNavigation: () => { calls.push("B.hide"); return Promise.resolve(); },
      restoreNavigation: () => { calls.push("B.restore"); return Promise.resolve(); },
    };
    const b = create(app);
    b.setVisible(false);
    a.setVisible(true);
    a.dispose();
    expect(calls).toEqual(["A.hide"]);
    firstHide.resolve();
    await flush();
    expect(calls).toEqual(["A.hide", "A.restore"]);
    firstRestore.resolve();
    await flush();
    expect(calls).toEqual(["A.hide", "A.restore", "B.hide"]);
    a.dispose();
    a.setVisible(true);
    await flush();
    expect(calls).toEqual(["A.hide", "A.restore", "B.hide"]);
  });

  it("carries a disposed owner's pending obligation across a real module reload", async () => {
    const hide = deferred();
    const restore = deferred();
    const { app, nav, calls } = fixture();
    nav.hideNavigation.mockImplementationOnce(() => { calls.push("hide:A"); return hide.promise; });
    nav.restoreNavigation.mockImplementationOnce(() => { calls.push("restore:A"); return restore.promise; });
    const a = create(app);
    a.setVisible(false);
    a.dispose();
    const symbols = Object.getOwnPropertySymbols(app);
    expect(symbols).toHaveLength(1);
    expect(Symbol.keyFor(symbols[0])).toContain("ob-ebook");
    const shared: unknown = Object.getOwnPropertyDescriptor(app, symbols[0])?.value;
    vi.resetModules();
    const reloaded = await import("../src/mobile-reader-system-bars");
    expect(reloaded.createMobileReaderSystemBarsOwner).not.toBe(createMobileReaderSystemBarsOwner);
    const b = reloaded.createMobileReaderSystemBarsOwner(app, document, () => true);
    owners.push(b);
    b.setVisible(false);
    expect(Object.getOwnPropertyDescriptor(app, symbols[0])?.value).toBe(shared);
    await flush();
    expect(calls).toEqual(["hide:A"]);
    hide.resolve();
    await flush();
    expect(calls).toEqual(["hide:A", "restore:A"]);
    restore.resolve();
    await flush();
    expect(calls).toEqual(["hide:A", "restore:A", "hide"]);
  });

  it("isolates different app instances", async () => {
    const pending = deferred();
    const a = fixture();
    const b = fixture();
    a.nav.hideNavigation.mockImplementationOnce(() => { a.calls.push("hide"); return pending.promise; });
    const first = create(a.app);
    const second = create(b.app);
    first.setVisible(false);
    second.setVisible(false);
    await flush();
    expect(a.calls).toEqual(["hide"]);
    expect(b.calls).toEqual(["hide"]);
    second.setVisible(true);
    await flush();
    expect(b.calls).toEqual(["hide", "restore"]);
    first.dispose();
    pending.resolve();
    await flush();
    expect(a.calls).toEqual(["hide", "restore"]);
  });

  it("pauses on background and recomputes the stored UI target on foreground", async () => {
    const visibility = visibilityDocument();
    const { app, calls } = fixture();
    const owner = create(app, visibility.doc);
    owner.setVisible(false);
    await flush();
    visibility.change("hidden");
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
    owner.setVisible(false);
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
    visibility.change("visible");
    await flush();
    expect(calls).toEqual(["hide", "restore", "hide"]);
    visibility.change("hidden");
    owner.setVisible(true);
    await flush();
    visibility.change("visible");
    await flush();
    expect(calls).toEqual(["hide", "restore", "hide", "restore"]);
  });

  it("never hides when constructed in a background document", async () => {
    const visibility = visibilityDocument();
    visibility.change("hidden");
    const { app, calls } = fixture();
    create(app, visibility.doc).setVisible(false);
    await flush();
    expect(calls).toEqual([]);
    visibility.change("visible");
    await flush();
    expect(calls).toEqual(["hide"]);
  });

  it("reevaluates current owner after pending restore instead of trusting an old target", async () => {
    const restore = deferred();
    const { app, nav, calls } = fixture();
    nav.restoreNavigation.mockImplementationOnce(() => { calls.push("restore"); return restore.promise; });
    const a = create(app);
    a.setVisible(false);
    await flush();
    let current = true;
    const b = create(app, undefined, () => current);
    b.setVisible(false);
    await flush();
    current = false;
    restore.resolve();
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
  });

  it("does not use an inactive owner to hide and restores when it becomes inactive", async () => {
    let current = false;
    const { app, calls } = fixture();
    const owner = create(app, undefined, () => current);
    owner.setVisible(false);
    await flush();
    expect(calls).toEqual([]);
    current = true;
    owner.setVisible(false);
    await flush();
    current = false;
    owner.setVisible(false);
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
  });

  it.each(["throw", "reject", "throwing-then"])("pairs partial hide %s once and disables for this app", async (failure) => {
    const { app, nav, calls } = fixture();
    const error = vi.fn(() => { throw new Error("error observer must be isolated"); });
    const owner = create(app, undefined, undefined, error);
    nav.hideNavigation.mockImplementationOnce(() => {
      calls.push("hide");
      if (failure === "throw") throw new Error("private native detail");
      if (failure === "reject") return Promise.reject(new Error("private native detail"));
      return Object.defineProperty({}, "then", { get() { throw new Error("private native detail"); } });
    });
    expect(() => owner.setVisible(false)).not.toThrow();
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
    expect(error.mock.calls).toEqual([["hide"]]);
    owner.setVisible(true);
    owner.setVisible(false);
    owner.dispose();
    vi.resetModules();
    const reloaded = await import("../src/mobile-reader-system-bars");
    const b = reloaded.createMobileReaderSystemBarsOwner(app, document, () => true, error);
    owners.push(b);
    b.setVisible(false);
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it.each(["throw", "reject"])("never retries an uncertain restore %s", async (failure) => {
    const { app, nav, calls } = fixture();
    const error = vi.fn();
    nav.restoreNavigation.mockImplementationOnce(() => {
      calls.push("restore");
      if (failure === "throw") throw new Error("private restore detail");
      return Promise.reject(new Error("private restore detail"));
    });
    const owner = create(app, undefined, undefined, error);
    owner.setVisible(false);
    await flush();
    owner.setVisible(true);
    await flush();
    owner.setVisible(false);
    owner.dispose();
    create(app, undefined, undefined, error).setVisible(false);
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
    expect(error.mock.calls).toEqual([["restore"]]);
  });

  it.each(["hide", "restore", "setup"] as const)("defaults to one non-sensitive console report for %s without an observer", async (phase) => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, nav, calls } = fixture();
    const privateFailure = new Error("private native response, fixture book/path/draft");
    if (phase === "setup") {
      Object.defineProperty(app, "mobileNavbar", { get() { throw privateFailure; } });
    } else {
      nav.restoreNavigation.mockImplementationOnce(() => { calls.push("restore"); return Promise.reject(privateFailure); });
      if (phase === "hide") {
        nav.hideNavigation.mockImplementationOnce(() => { calls.push("hide"); return Promise.reject(privateFailure); });
      }
    }
    const owner = create(app);
    owner.setVisible(false);
    await flush();
    if (phase === "restore") {
      owner.setVisible(true);
      await flush();
    }
    expect(report.mock.calls).toEqual([["GlossTrail: mobile Reader system bars failed", phase]]);
    expect(calls).toEqual(phase === "setup" ? [] : ["hide", "restore"]);
    owner.setVisible(false);
    owner.dispose();
    create(app).setVisible(false);
    await flush();
    expect(report).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(phase === "setup" ? [] : ["hide", "restore"]);
  });

  it.each(["hide", "restore"] as const)("reports a pending %s rejection after dispose without retaining Reader callbacks", async (phase) => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const pending = deferred();
    const { app, nav, calls } = fixture();
    const method = phase === "hide" ? nav.hideNavigation : nav.restoreNavigation;
    method.mockImplementationOnce(() => { calls.push(phase); return pending.promise; });
    const doc = document.implementation.createHTMLDocument();
    const remove = vi.spyOn(doc, "removeEventListener");
    const current = vi.fn(() => true);
    const observer = vi.fn();
    const owner = create(app, doc, current, observer);
    owner.setVisible(false);
    if (phase === "restore") await flush();
    expect(owner.dispose()).toBeUndefined();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(report).not.toHaveBeenCalled();
    const checked = current.mock.calls.length;
    pending.reject(new Error("private late native response, fixture book/path/draft"));
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
    expect(observer).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalledTimes(checked);
    expect(report.mock.calls).toEqual([["GlossTrail: mobile Reader system bars failed", phase]]);
    create(app).setVisible(false);
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("does not double-report when a supplied observer throws", async () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const observer = vi.fn(() => { throw new Error("observer failure"); });
    const { app, nav, calls } = fixture();
    nav.hideNavigation.mockImplementationOnce(() => { calls.push("hide"); return Promise.reject(new Error("native failure")); });
    create(app, undefined, undefined, observer).setVisible(false);
    await flush();
    expect(observer.mock.calls).toEqual([["hide"]]);
    expect(report).not.toHaveBeenCalled();
    expect(calls).toEqual(["hide", "restore"]);
  });

  it("isolates a throwing default console reporter and still pairs restore", async () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => { throw new Error("console failure"); });
    const { app, nav, calls } = fixture();
    nav.hideNavigation.mockImplementationOnce(() => { calls.push("hide"); throw new Error("native failure"); });
    const owner = create(app);
    expect(() => owner.setVisible(false)).not.toThrow();
    await flush();
    owner.setVisible(false);
    owner.dispose();
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
    expect(report.mock.calls).toEqual([["GlossTrail: mobile Reader system bars failed", "hide"]]);
  });

  it("reports once when both hide and its best-effort restore fail", async () => {
    const { app, nav, calls } = fixture();
    nav.hideNavigation.mockImplementationOnce(() => { calls.push("hide"); throw new Error("hide"); });
    nav.restoreNavigation.mockImplementationOnce(() => { calls.push("restore"); throw new Error("restore"); });
    const error = vi.fn();
    create(app, undefined, undefined, error).setVisible(false);
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
    expect(error.mock.calls).toEqual([["hide"]]);
  });

  it("records responsibility before reentrant hide disposes and throws", async () => {
    const { app, nav, calls } = fixture();
    const current = vi.fn(() => true);
    const error = vi.fn();
    const owner = create(app, undefined, current, error);
    nav.hideNavigation.mockImplementationOnce(() => {
      calls.push("hide");
      owner.dispose();
      throw new Error("partially hidden after dispose");
    });
    expect(() => owner.setVisible(false)).not.toThrow();
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
    // Releasing an owner also releases its callbacks, even while its pair settles.
    expect(error).not.toHaveBeenCalled();
    const checked = current.mock.calls.length;
    owner.setVisible(false);
    await flush();
    expect(current).toHaveBeenCalledTimes(checked);
  });

  it("preserves a reentrant replacement's latest target when old hide throws", async () => {
    const { app, nav, calls } = fixture();
    const error = vi.fn();
    const a = create(app);
    nav.hideNavigation.mockImplementationOnce(() => {
      calls.push("hide");
      const b = create(app, undefined, undefined, error);
      b.setVisible(false);
      a.dispose();
      throw new Error("partial hide");
    });
    a.setVisible(false);
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
    expect(error.mock.calls).toEqual([["hide"]]);
  });

  it("honors synchronous reentrant UI changes without duplicate calls", async () => {
    const { app, nav, calls } = fixture();
    const owner = create(app);
    nav.hideNavigation.mockImplementationOnce(() => { calls.push("hide"); owner.setVisible(true); });
    nav.restoreNavigation.mockImplementationOnce(() => { calls.push("restore"); owner.setVisible(false); });
    owner.setVisible(false);
    await flush();
    expect(calls).toEqual(["hide", "restore", "hide"]);
  });

  it("awaits arbitrary thenables, preserving this for both native methods", async () => {
    const calls: string[] = [];
    let finish!: () => void;
    const nav = {
      hideNavigation(this: unknown) {
        expect(this).toBe(nav);
        calls.push("hide");
        return { then(resolve: () => void) { calls.push("then"); finish = resolve; } };
      },
      restoreNavigation(this: unknown) { expect(this).toBe(nav); calls.push("restore"); },
    };
    const owner = create({ mobileNavbar: nav });
    owner.setVisible(false);
    owner.dispose();
    await flush();
    expect(calls).toEqual(["hide", "then"]);
    finish();
    await flush();
    expect(calls).toEqual(["hide", "then", "restore"]);
  });

  it("does not invent a timeout or block dispose when native remains pending", async () => {
    const pending = deferred();
    const { app, nav, calls } = fixture();
    nav.hideNavigation.mockImplementationOnce(() => { calls.push("hide"); return pending.promise; });
    const current = vi.fn(() => true);
    const a = create(app, undefined, current);
    a.setVisible(false);
    expect(a.dispose()).toBeUndefined();
    const checked = current.mock.calls.length;
    const b = create(app);
    b.setVisible(false);
    await flush();
    expect(calls).toEqual(["hide"]);
    expect(current).toHaveBeenCalledTimes(checked);
    // Dispose has already returned; settling later still completes the old pair first.
    pending.resolve();
    await flush();
    expect(calls).toEqual(["hide", "restore", "hide"]);
  });

  it.each(["navbar", "hide", "restore", "slot", "frozen"])("isolates setup failure: %s", async (failure) => {
    const { app, calls } = fixture();
    if (failure === "navbar") Object.defineProperty(app, "mobileNavbar", { get() { throw new Error("getter"); } });
    if (failure === "hide") Object.defineProperty(app.mobileNavbar, "hideNavigation", { get() { throw new Error("getter"); } });
    if (failure === "restore") Object.defineProperty(app.mobileNavbar, "restoreNavigation", { get() { throw new Error("getter"); } });
    if (failure === "frozen") Object.freeze(app);
    const target = failure === "slot" ? new Proxy(app, { getOwnPropertyDescriptor() { throw new Error("slot"); } }) : app;
    const error = vi.fn(() => { throw new Error("observer"); });
    let owner!: Owner;
    expect(() => { owner = create(target, undefined, undefined, error); }).not.toThrow();
    expect(() => { owner.setVisible(false); owner.dispose(); }).not.toThrow();
    await flush();
    expect(calls).toEqual([]);
    expect(error.mock.calls).toEqual([["setup"]]);
  });

  it("releases the previous Reader even when replacement capability detection throws", async () => {
    const { app, calls } = fixture();
    const doc = document.implementation.createHTMLDocument();
    const remove = vi.spyOn(doc, "removeEventListener");
    const current = vi.fn(() => true);
    const oldError = vi.fn();
    const newError = vi.fn();
    const a = create(app, doc, current, oldError);
    a.setVisible(false);
    await flush();
    const checked = current.mock.calls.length;
    Object.defineProperty(app, "mobileNavbar", { get() { throw new Error("replacement getter"); } });
    create(app, doc, undefined, newError).setVisible(false);
    await flush();
    a.setVisible(false);
    expect(calls).toEqual(["hide", "restore"]);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(current).toHaveBeenCalledTimes(checked);
    expect(oldError).not.toHaveBeenCalled();
    expect(newError.mock.calls).toEqual([["setup"]]);
  });

  it("can reuse an existing shared slot on an app subsequently frozen", async () => {
    const { app, calls } = fixture();
    create(app).dispose();
    Object.freeze(app);
    create(app).setVisible(false);
    await flush();
    expect(calls).toEqual(["hide"]);
  });

  it("isolates isCurrent/document getter failures and completes an existing pair", async () => {
    const { app, calls } = fixture();
    const visibility = visibilityDocument();
    const error = vi.fn();
    let broken = false;
    const owner = create(app, visibility.doc, () => {
      if (broken) throw new Error("stale owner");
      return true;
    }, error);
    owner.setVisible(false);
    await flush();
    broken = true;
    expect(() => owner.setVisible(false)).not.toThrow();
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
    expect(error.mock.calls).toEqual([["setup"]]);
    const second = fixture();
    Object.defineProperty(visibility.doc, "visibilityState", { get() { throw new Error("document"); } });
    expect(() => create(second.app, visibility.doc, undefined, error).setVisible(false)).not.toThrow();
    await flush();
    expect(second.calls).toEqual([]);
    expect(error.mock.calls).toEqual([["setup"], ["setup"]]);
  });

  it("detaches the exact listener on replacement/dispose and never checks the released Reader", async () => {
    const visibility = visibilityDocument();
    const add = vi.spyOn(visibility.doc, "addEventListener");
    const remove = vi.spyOn(visibility.doc, "removeEventListener");
    const current = vi.fn(() => true);
    const { app, calls } = fixture();
    const a = create(app, visibility.doc, current);
    a.setVisible(false);
    await flush();
    const checked = current.mock.calls.length;
    const b = create(app, visibility.doc);
    await flush();
    expect(add).toHaveBeenCalledTimes(2);
    expect(remove.mock.calls[0]).toEqual(add.mock.calls[0]);
    a.dispose();
    a.setVisible(false);
    visibility.change("hidden");
    expect(current).toHaveBeenCalledTimes(checked);
    b.dispose();
    expect(remove).toHaveBeenCalledTimes(2);
    expect(remove.mock.calls[1]).toEqual(add.mock.calls[1]);
    visibility.change("visible");
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
  });

  it("does not strand a new owner created reentrantly by the current-owner guard", async () => {
    const { app, calls } = fixture();
    let replaced = false;
    const a = create(app, undefined, () => {
      if (!replaced) {
        replaced = true;
        create(app).setVisible(false);
      }
      return true;
    });
    a.setVisible(false);
    await flush();
    expect(calls).toEqual(["hide"]);
  });

  it("settles a late hide rejection for the old owner without allowing the replacement to hide", async () => {
    const pending = deferred();
    const { app, nav, calls } = fixture();
    nav.hideNavigation.mockImplementationOnce(() => { calls.push("hide"); return pending.promise; });
    const oldError = vi.fn();
    const newError = vi.fn();
    const a = create(app, undefined, undefined, oldError);
    a.setVisible(false);
    a.dispose();
    create(app, undefined, undefined, newError).setVisible(false);
    pending.reject(new Error("private late error"));
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
    expect(oldError).not.toHaveBeenCalled();
    expect(newError.mock.calls).toEqual([["hide"]]);
  });

  it("does not hide for a waiting replacement after an old restore rejects", async () => {
    const pending = deferred();
    const { app, nav, calls } = fixture();
    nav.restoreNavigation.mockImplementationOnce(() => { calls.push("restore"); return pending.promise; });
    const a = create(app);
    a.setVisible(false);
    await flush();
    const error = vi.fn();
    const b = create(app, undefined, undefined, error);
    b.setVisible(false);
    pending.reject(new Error("uncertain restore"));
    await flush();
    a.dispose();
    b.setVisible(true);
    b.setVisible(false);
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
    expect(error.mock.calls).toEqual([["restore"]]);
  });

  it("isolates listener removal failure, restores once, and disables native calls", async () => {
    const { app, calls } = fixture();
    const doc = document.implementation.createHTMLDocument();
    const remove = doc.removeEventListener.bind(doc);
    vi.spyOn(doc, "removeEventListener").mockImplementation((...args) => {
      remove(...args);
      throw new Error("remove failed after detachment");
    });
    const error = vi.fn(() => { throw new Error("observer"); });
    const owner = create(app, doc, undefined, error);
    owner.setVisible(false);
    await flush();
    expect(() => owner.dispose()).not.toThrow();
    create(app).setVisible(false);
    await flush();
    expect(calls).toEqual(["hide", "restore"]);
    expect(error.mock.calls).toEqual([["setup"]]);
  });

  it("cleans up partial listener installation without throwing", async () => {
    const { app, calls } = fixture();
    const doc = document.implementation.createHTMLDocument();
    const add = doc.addEventListener.bind(doc);
    vi.spyOn(doc, "addEventListener").mockImplementation((...args) => {
      add(...args);
      throw new Error("installed before failure");
    });
    const remove = vi.spyOn(doc, "removeEventListener");
    const error = vi.fn();
    const owner = create(app, doc, undefined, error);
    owner.setVisible(false);
    doc.dispatchEvent(new Event("visibilitychange"));
    await flush();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);
    expect(error.mock.calls).toEqual([["setup"]]);
  });
});
