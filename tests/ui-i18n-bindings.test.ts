import { afterEach, describe, expect, it, vi } from "vitest";
import { createUiBindings, type UiBindingErrorContext } from "../src/i18n/ui-bindings";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createUiBindings", () => {
  it("applies text, attribute, and property bindings immediately and on refresh", async () => {
    const bindings = createUiBindings();
    const label = document.createElement("span");
    const button = document.createElement("button");
    const state = { text: "English", label: "Read", disabled: false };

    bindings.bindText(label, () => state.text);
    bindings.bindAttribute(button, "aria-label", () => state.label);
    bindings.bindProperty(button, "disabled", () => state.disabled);

    expect(label.textContent).toBe("English");
    expect(button.getAttribute("aria-label")).toBe("Read");
    expect(button.disabled).toBe(false);

    state.text = "Русский";
    state.label = "Читать";
    state.disabled = true;
    await bindings.refresh();

    expect(label.textContent).toBe("Русский");
    expect(button.getAttribute("aria-label")).toBe("Читать");
    expect(button.disabled).toBe(true);
  });

  it("removes nullable attributes and supports per-handle refresh/dispose", async () => {
    const bindings = createUiBindings();
    const element = document.createElement("div");
    let value: string | null = "present";

    const handle = bindings.bindAttribute(element, "title", () => value);
    expect(element.getAttribute("title")).toBe("present");

    value = null;
    await handle.refresh();
    expect(element.hasAttribute("title")).toBe(false);

    value = "stale";
    handle.dispose();
    await bindings.refresh();
    expect(element.hasAttribute("title")).toBe(false);
    expect(() => handle.dispose()).not.toThrow();
  });

  it("keeps input state untouched while refreshing unrelated bindings", async () => {
    const bindings = createUiBindings();
    const label = document.createElement("span");
    const input = document.createElement("input");
    input.value = "draft text";
    input.checked = true;
    input.setSelectionRange(2, 7);
    input.scrollTop = 18;
    input.scrollLeft = 4;
    let text = "English";
    bindings.bindText(label, () => text);

    await bindings.refresh();
    text = "简体中文";
    await bindings.refresh();

    expect(label.textContent).toBe("简体中文");
    expect(input.value).toBe("draft text");
    expect(input.checked).toBe(true);
    expect(input.selectionStart).toBe(2);
    expect(input.selectionEnd).toBe(7);
    expect(input.scrollTop).toBe(18);
    expect(input.scrollLeft).toBe(4);
  });

  it("isolates provider, setter, and reporter errors", async () => {
    const providerError = new Error("provider failed");
    const setterError = new Error("setter failed");
    const reporterError = new Error("reporter failed");
    const reports: Array<{ error: unknown; context: UiBindingErrorContext }> = [];
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const bindings = createUiBindings({
      reportError: (error, context) => {
        reports.push({ error, context });
        if (error === providerError) throw reporterError;
      },
    });
    const good = document.createElement("span");
    let goodText = "still updates";
    bindings.bindText(good, () => goodText);
    bindings.bindText(document.createElement("span"), () => { throw providerError; });

    const target = {};
    Object.defineProperty(target, "value", {
      configurable: true,
      set: () => { throw setterError; },
    });
    bindings.bindProperty(target, "value", () => "bad setter");

    await bindings.refresh();
    goodText = "updated after failures";
    await bindings.refresh();

    expect(good.textContent).toBe("updated after failures");
    expect(reports.map(({ error }) => error)).toEqual(
      expect.arrayContaining([providerError, setterError, providerError, setterError]),
    );
    expect(consoleError).toHaveBeenCalledWith(
      "[GlossTrail:i18n] UI binding reporter failed",
      expect.objectContaining({ kind: "text", phase: "provider" }),
      reporterError,
    );
  });

  it("handles a provider with a throwing then getter", async () => {
    const error = new Error("then getter failed");
    const reportError = vi.fn();
    const bindings = createUiBindings({ reportError });
    const value = {};
    Object.defineProperty(value, "then", { get: () => { throw error; } });

    bindings.bindText(document.createElement("span"), () => value);
    await expect(bindings.refresh()).resolves.toBeUndefined();
    expect(reportError).toHaveBeenCalledWith(error, {
      kind: "text",
      phase: "provider",
    });
  });

  it("catches asynchronous provider rejection without blocking other bindings", async () => {
    const error = new Error("async provider failed");
    const reportError = vi.fn();
    const bindings = createUiBindings({ reportError });
    const good = document.createElement("span");
    bindings.bindText(good, async () => "ready");
    bindings.bindText(document.createElement("span"), () => Promise.reject(error));

    await expect(bindings.refresh()).resolves.toBeUndefined();
    expect(good.textContent).toBe("ready");
    expect(reportError).toHaveBeenCalledWith(error, {
      kind: "text",
      phase: "provider",
    });
  });

  it("ignores late asynchronous results after a newer refresh or clear", async () => {
    const bindings = createUiBindings();
    const element = document.createElement("span");
    let resolveFirst!: (value: string) => void;
    let resolveSecond!: (value: string) => void;
    const first = new Promise<string>((resolve) => { resolveFirst = resolve; });
    const second = new Promise<string>((resolve) => { resolveSecond = resolve; });
    let call = 0;

    bindings.bindText(element, () => {
      call++;
      return call === 1 ? first : second;
    });
    const refresh = bindings.refresh();
    resolveFirst("old");
    resolveSecond("new");
    await refresh;
    expect(element.textContent).toBe("new");

    let resolveCleared!: (value: string) => void;
    const pending = new Promise<string>((resolve) => { resolveCleared = resolve; });
    bindings.bindText(element, () => pending);
    bindings.clear();
    resolveCleared("after clear");
    await Promise.resolve();
    expect(element.textContent).toBe("new");
    await expect(bindings.refresh()).resolves.toBeUndefined();
  });

  it("initializes a binding created during a refresh once and includes it on the next refresh", async () => {
    const bindings = createUiBindings();
    const label = document.createElement("span");
    const hint = document.createElement("span");
    let locale = "en";
    const hintProvider = vi.fn(() => locale);
    bindings.bindText(label, () => {
      if (locale === "zh-CN") bindings.bindText(hint, hintProvider);
      return locale;
    });

    locale = "zh-CN";
    await bindings.refresh();
    expect(hint.textContent).toBe(locale);
    expect(hintProvider).toHaveBeenCalledTimes(1);
    locale = "ru";
    await bindings.refresh();
    expect(hint.textContent).toBe(locale);
    expect(hintProvider).toHaveBeenCalledTimes(2);
    bindings.clear();
  });

  it("clears all local bindings idempotently", async () => {
    const bindings = createUiBindings();
    const element = document.createElement("span");
    let value = "before";
    bindings.bindText(element, () => value);

    bindings.clear();
    bindings.clear();
    value = "after";
    await bindings.refresh();

    expect(element.textContent).toBe("before");
  });
});
