// @vitest-environment node
import { build } from "esbuild";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import type { V3PluginPreferences, V3PluginPreferencePatch } from "../src/v3-plugin-preferences";
import { JSDOM } from "jsdom";

beforeAll(() => {
  const browser = new JSDOM("", { pretendToBeVisual: true, url: "http://localhost/" }).window;
  Object.defineProperty(globalThis, "document", { configurable: true, value: browser.document });
  Object.defineProperty(globalThis, "Event", { configurable: true, value: browser.Event });
});

type SettingsUiModule = typeof import("../src/v3-plugin-settings-ui") & {
  setUiLocale: typeof import("../src/i18n").setUiLocale;
};
let settingsUi: Promise<SettingsUiModule> | undefined;
function loadSettingsUi(): Promise<SettingsUiModule> {
  settingsUi ||= (async () => {
    const result = await build({
      stdin: {
        contents: 'export * from "./src/v3-plugin-settings-ui"; export { setUiLocale } from "./src/i18n";',
        resolveDir: new URL("../", import.meta.url).pathname,
        sourcefile: "v3-plugin-settings-ui-test.ts",
        loader: "ts",
      },
      bundle: true, write: false, format: "esm", platform: "node", target: "node20",
      plugins: [{
        name: "test-obsidian-modal",
        setup(esbuild) {
          esbuild.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "test-obsidian" }));
          esbuild.onLoad({ filter: /.*/, namespace: "test-obsidian" }, () => ({
            loader: "js",
            contents: `export class Modal {
              constructor() {
                const doc = globalThis.document;
                this.containerEl = doc.createElement("div"); this.containerEl.className = "modal-container";
                const backdrop = doc.createElement("div"); backdrop.className = "modal-bg"; this.containerEl.append(backdrop);
                this.modalEl = doc.createElement("div"); this.modalEl.className = "modal";
                const header = doc.createElement("div"); header.className = "modal-header";
                this.title = doc.createElement("div"); this.title.className = "modal-title";
                const close = doc.createElement("button"); close.className = "modal-close-button"; close.type = "button";
                close.addEventListener("click", () => this.close()); header.append(this.title, close);
                this.contentEl = doc.createElement("div"); this.contentEl.className = "modal-content";
                this.modalEl.append(header, this.contentEl); this.containerEl.append(this.modalEl);
              }
              setTitle(value) { this.title.textContent = value; }
              open() { globalThis.document.body.append(this.containerEl); this.onOpen?.(); }
              close() { this.containerEl.remove(); this.onClose?.(); }
            }`,
          }));
        },
      }],
    });
    const source = result.outputFiles[0]?.text;
    if (!source) throw new Error("The UI test bundle was not emitted");
    return import(`data:text/javascript;charset=utf-8,${encodeURIComponent(source)}`) as Promise<SettingsUiModule>;
  })();
  return settingsUi;
}

const app = {} as App;
const defaults: V3PluginPreferences = {
  language: "en", languagePicked: true,
  quoteTemplate: "", quoteBacklinks: true, quoteBacklinkLabel: "",
  translateEnabled: false, translateTo: "ru",
};

async function fixture(overrides: Partial<V3PluginPreferences> = {}, blocked = false, mobile = false) {
  const { mountV3PluginSettingsUi } = await loadSettingsUi();
  const root = document.createElement("div");
  document.body.append(root);
  const preferences: V3PluginPreferences = { ...defaults, ...overrides };
  let current = true;
  const savePreferences = vi.fn(async (patch: V3PluginPreferencePatch) => { Object.assign(preferences, patch); });
  const disposeLibrary = vi.fn();
  const mountLibrary = vi.fn((slot: HTMLElement) => { slot.dataset.mounted = "true"; return disposeLibrary; });
  const previewQuote = vi.fn((quote: Readonly<Pick<V3PluginPreferences, "quoteTemplate" | "quoteBacklinks" | "quoteBacklinkLabel">>, stored: boolean) =>
    `${stored ? "saved" : "temporary"}:${quote.quoteTemplate}`);
  const dispose = mountV3PluginSettingsUi({ root, app, mobile, version: "0.1.0", isCurrent: () => current, blocked,
    getPreferences: () => preferences, savePreferences, previewQuote, mountLibrary });
  return { root, preferences, savePreferences, mountLibrary, disposeLibrary, previewQuote, dispose, stale: () => { current = false; } };
}

afterEach(async () => {
  if (settingsUi) (await settingsUi).setUiLocale("en");
  document.body.replaceChildren(); vi.restoreAllMocks();
});

describe("V3 plugin settings UI", () => {
  it("keeps the prescribed section order and mounts the library slot while ordinary controls are blocked", async () => {
    const f = await fixture({}, true);
    expect(Array.from(f.root.querySelectorAll(".obe-v3-plugin-settings-heading"), node => node.textContent)).toEqual([
      "General", "Reading and excerpts", "Reading library", "Selection tools",
    ]);
    expect(f.mountLibrary).toHaveBeenCalledOnce();
    expect(f.root.querySelector(".obe-v3-plugin-settings-library-slot")?.getAttribute("data-mounted")).toBe("true");
    expect(f.root.querySelector<HTMLSelectElement>("select")!.matches(":disabled")).toBe(true);
    expect(f.root.querySelector<HTMLButtonElement>(".obe-v3-plugin-settings-button")!.disabled).toBe(true);
    f.dispose();
    expect(f.disposeLibrary).toHaveBeenCalledOnce();
  });

  it("turns language auto on with only the marker patch and preserves the stored language", async () => {
    const f = await fixture(), language = f.root.querySelector<HTMLSelectElement>("select")!;
    language.value = "auto";
    language.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(f.savePreferences).toHaveBeenCalledOnce());
    expect(f.savePreferences).toHaveBeenCalledWith({ languagePicked: false });
    expect(f.preferences.language).toBe("en");
    expect(f.preferences.languagePicked).toBe(false);
    f.dispose();
  });

  it("keeps a failed translation draft independent from language auto and retries only the failed key", async () => {
    const f = await fixture();
    expect(f.root.querySelector(".obe-v3-plugin-settings-retry")).toBeNull();
    let failTranslation = true;
    f.savePreferences.mockImplementation(async patch => {
      if ("translateEnabled" in patch && failTranslation) throw new Error("write failed");
      Object.assign(f.preferences, patch);
    });
    const toggle = f.root.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    toggle.checked = true;
    toggle.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(f.root.querySelector('[role="status"]')?.textContent).toContain("Could not save settings"));
    expect(toggle.checked).toBe(true);
    const targetRow = f.root.querySelector<HTMLElement>(".obe-v3-plugin-settings-translation .obe-v3-mobile-translation-target")!;
    expect(targetRow.hidden).toBe(true); // Effective saved value remains off after the failed enable draft.

    const language = f.root.querySelector<HTMLSelectElement>("select")!;
    language.value = "auto";
    language.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(f.savePreferences).toHaveBeenCalledTimes(2));
    expect(f.savePreferences.mock.calls[1][0]).toEqual({ languagePicked: false });
    expect(f.preferences.language).toBe("en");
    expect(f.preferences.languagePicked).toBe(false);

    failTranslation = false;
    f.root.querySelector<HTMLButtonElement>(".obe-v3-plugin-settings-retry")!.click();
    await vi.waitFor(() => expect(f.preferences.translateEnabled).toBe(true));
    await vi.waitFor(() => expect(targetRow.hidden).toBe(false));
    expect(f.savePreferences.mock.calls[2][0]).toEqual({ translateEnabled: true });
    expect(f.root.querySelector(".obe-v3-plugin-settings-retry")).toBeNull();
    f.dispose();
  });

  it.each([false, true])("uses one clickable translation card on desktop/mobile (%s)", async mobile => {
    const f = await fixture({}, false, mobile);
    const card = f.root.querySelector<HTMLElement>(".obe-v3-translation-card")!;
    expect(card.classList.contains("obe-v3-mobile-translation-card")).toBe(true); // Keep the existing compatibility selector.
    const toggle = card.querySelector<HTMLInputElement>('input[role="switch"]')!;
    const row = card.querySelector<HTMLElement>(".obe-v3-mobile-translation-target")!;
    expect(row.tagName).toBe("LABEL");
    expect(row.closest(".setting-item")?.querySelector('[role="switch"]')).toBe(toggle);
    const target = row.querySelector<HTMLSelectElement>("select")!;
    expect(toggle.getAttribute("aria-label")).toBe("Enable translation");
    expect(toggle.nextElementSibling?.classList.contains("obe-v3-setting-switch-track")).toBe(true);
    expect(row.closest(".obe-v3-translation-card")).toBe(card);
    expect(row.hidden).toBe(true);
    card.querySelector<HTMLElement>(".setting-item-description")!.click();
    expect(f.savePreferences).not.toHaveBeenCalled();
    card.querySelector<HTMLElement>(".setting-item-name")!.click();
    await vi.waitFor(() => expect(row.hidden).toBe(false));
    expect(f.savePreferences).toHaveBeenCalledOnce();
    target.value = "zh-CN"; target.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(target.disabled).toBe(false));
    expect(f.preferences.translateTo).toBe("zh-CN");
    toggle.click(); await vi.waitFor(() => expect(row.hidden).toBe(true));
    toggle.click(); await vi.waitFor(() => expect(row.hidden).toBe(false));
    expect(target.value).toBe("zh-CN");
    f.dispose();
  });

  it.each([false, true])("refreshes the Google translation disclosure in all locales (%s surface)", async mobile => {
    const { setUiLocale } = await loadSettingsUi();
    const f = await fixture({}, false, mobile);
    const disclosure = f.root.querySelector<HTMLElement>(".obe-v3-mobile-translation-card > .setting-item-description")!;
    setUiLocale("zh-CN");
    expect(disclosure.textContent).toBe("当前默认使用google翻译，会将内容发往google。仅主动点击“翻译”时才会发送内容。");
    setUiLocale("ru");
    expect(disclosure.textContent).toBe("По умолчанию используется Google Переводчик. Текст отправляется в Google только при вашем выборе команды «Перевести».");
    setUiLocale("en");
    expect(disclosure.textContent).toBe("Google Translate is used by default. Content is sent to Google only when you actively choose Translate.");
    f.dispose();
  });

  it.each([false, true])("shares the labeled native sample picker and grouped editing tools without changing the modal surface (mobile=%s)", async mobile => {
    const f = await fixture({}, false, mobile);
    f.root.querySelector<HTMLButtonElement>(".obe-v3-plugin-settings-reading button")!.click();
    const modal = document.querySelector<HTMLElement>(".obe-g2-v3-quote-settings-modal")!;
    expect(modal.classList.contains("obe-v3-quote-desktop")).toBe(!mobile);
    const picker = modal.querySelector<HTMLSelectElement>(".obe-v3-quote-editor-preview-group select")!;
    expect(picker.labels?.length).toBe(1);
    expect(picker.closest(".obe-v3-quote-source-picker")).not.toBeNull();
    expect(picker.classList.contains("dropdown")).toBe(false);
    expect(modal.querySelector(".obe-v3-quote-editor-tools .obe-v3-quote-editor-variables")).not.toBeNull();
    picker.value = "temporary"; picker.dispatchEvent(new Event("change", { bubbles:true }));
    expect(f.previewQuote).toHaveBeenLastCalledWith(expect.anything(), false);
    expect(f.savePreferences).not.toHaveBeenCalled(); f.dispose();
  });

  it("cancels the quote editor without saving and uses only the preview port", async () => {
    const f = await fixture();
    const trigger = f.root.querySelector<HTMLButtonElement>(".obe-v3-plugin-settings-button")!;
    expect(trigger.textContent).toBe("Custom quote format");
    trigger.click();
    const modal = document.querySelector<HTMLElement>(".obe-g2-v3-quote-settings-modal")!;
    const template = modal.querySelector<HTMLTextAreaElement>("textarea")!;
    template.value = "{text}";
    template.dispatchEvent(new Event("input", { bubbles: true }));
    expect(f.previewQuote).toHaveBeenCalledWith(expect.objectContaining({ quoteTemplate: "{text}" }), true);
    modal.querySelector<HTMLButtonElement>(".obe-v3-quote-editor-toolbar button")!.click();
    expect(f.savePreferences).not.toHaveBeenCalled();
    expect(document.querySelector(".obe-g2-v3-quote-settings-modal")).toBeNull();
    f.dispose();
  });

  it("keeps the quote draft in place on failure and retries the grouped values", async () => {
    const f = await fixture({ quoteBacklinkLabel: "Existing label" });
    f.savePreferences.mockRejectedValueOnce(new Error("write failed"));
    const trigger = f.root.querySelector<HTMLButtonElement>(".obe-v3-plugin-settings-button")!;
    trigger.click();
    const modal = document.querySelector<HTMLElement>(".obe-g2-v3-quote-settings-modal")!;
    const template = modal.querySelector<HTMLTextAreaElement>("textarea")!;
    const backlinks = modal.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const toolbar = modal.querySelector<HTMLElement>(".obe-v3-quote-editor-toolbar")!;
    const save = toolbar.querySelector<HTMLButtonElement>(".obe-g2-dialog-primary")!;
    expect(save.textContent).toBe("Save");
    template.value = "> {text}\n{link}";
    template.dispatchEvent(new Event("input", { bubbles: true }));
    backlinks.checked = false;
    backlinks.dispatchEvent(new Event("change", { bubbles: true }));
    save.click();
    await vi.waitFor(() => expect(modal.textContent).toContain("Could not save settings"));
    expect(toolbar.querySelector('[role="status"]')?.textContent)
      .toBe("Could not save settings. Your changes remain as a draft; retry to save them.");
    expect(Array.from(toolbar.querySelectorAll("button"), button => button.textContent)).toEqual(["Cancel", "Retry"]);
    expect(template.value).toBe("> {text}\n{link}");
    expect(f.preferences.quoteTemplate).not.toBe(template.value);
    const patch = { quoteTemplate: template.value, quoteBacklinks: false, quoteBacklinkLabel: "Existing label" };
    expect(f.savePreferences).toHaveBeenCalledWith(patch);
    save.click();
    await vi.waitFor(() => expect(modal.isConnected).toBe(false));
    expect(f.savePreferences).toHaveBeenNthCalledWith(2, patch);
    expect(f.preferences).toMatchObject(patch);
    expect(document.activeElement).toBe(trigger);
    f.dispose();
  });

  it.each([false, true])("updates the quote draft immediately and retries in the same toolbar (mobile=%s)", async mobile => {
    const f = await fixture({}, false, mobile);
    const trigger = f.root.querySelector<HTMLButtonElement>(".obe-v3-plugin-settings-reading button")!;
    f.savePreferences.mockRejectedValueOnce(new Error("not written"));
    trigger.click();
    const modal = document.querySelector<HTMLElement>(".obe-g2-v3-quote-settings-modal")!;
    const template = modal.querySelector("textarea")!;
    const bar = modal.querySelector<HTMLElement>(".obe-v3-quote-editor-toolbar")!;
    const primary = bar.querySelector<HTMLButtonElement>(".obe-g2-dialog-primary")!;
    const fields = modal.querySelector<HTMLElement>(".obe-v3-quote-editor-fields")!;
    const preview = fields.querySelector("pre")!;
    expect(modal.classList.contains("obe-v3-quote-unified-header")).toBe(true);
    expect(modal.querySelectorAll(".modal-title")).toHaveLength(1);
    const title = bar.querySelector(".modal-title")!;
    expect(title.previousElementSibling?.textContent).toBe("Cancel");
    expect(title.nextElementSibling).toBe(primary);
    expect(fields.parentElement?.previousElementSibling).toBe(bar);
    expect(fields.firstElementChild?.classList.contains("obe-v3-quote-editor-preview-group")).toBe(true);
    expect(bar.querySelectorAll("button")).toHaveLength(2);
    expect(primary.disabled).toBe(false);
    template.focus();
    template.value = "合成后的草稿";
    template.dispatchEvent(new Event("compositionend", { bubbles: true }));
    expect(preview.textContent).toBe("saved:合成后的草稿");
    expect(primary.disabled).toBe(false);
    expect(document.activeElement).toBe(template);
    Array.from(fields.querySelectorAll("button")).find(button => button.textContent === "Use default template")!.click();
    expect(preview.textContent).toBe("saved:");
    expect(primary.disabled).toBe(false);
    const backlinks = modal.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const linkText = modal.querySelector<HTMLInputElement>('input[type="text"]')!;
    linkText.focus();
    linkText.value = "My link";
    linkText.dispatchEvent(new Event("compositionend", { bubbles: true }));
    expect(document.activeElement).toBe(linkText);
    expect(primary.disabled).toBe(false);
    expect(f.previewQuote).toHaveBeenLastCalledWith(expect.objectContaining({ quoteBacklinkLabel: "My link" }), true);
    backlinks.click(); expect(linkText.closest("label")?.hidden).toBe(true);
    expect(f.previewQuote).toHaveBeenLastCalledWith(expect.objectContaining({ quoteBacklinks: false }), true);
    backlinks.click(); expect(linkText.closest("label")?.hidden).toBe(false); expect(linkText.value).toBe("My link");
    const select = fields.querySelector("select")!;
    select.value = "temporary";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    template.value = "Draft "; template.dispatchEvent(new Event("input", { bubbles: true }));
    expect(preview.textContent).toBe("temporary:Draft ");
    const variables = Array.from(fields.querySelectorAll<HTMLButtonElement>(".obe-v3-quote-editor-variables button"));
    expect(variables.map(button => button.textContent)).toEqual(["{text}", "{book}", "{link}", "{comment}"]);
    template.setSelectionRange(template.value.length, template.value.length);
    variables[0].click();
    expect(preview.textContent).toBe("temporary:Draft {text}");
    expect(document.activeElement).toBe(template);
    expect(primary.dispatchEvent(new document.defaultView!.MouseEvent("mousedown", { bubbles: true, cancelable: true }))).toBe(true);
    expect(f.savePreferences).not.toHaveBeenCalled();
    primary.click();
    await vi.waitFor(() => expect(primary.textContent).toBe("Retry"));
    expect(bar.querySelector('[role="status"]')?.textContent).toContain("Your changes remain as a draft");
    expect(template.value).toBe("Draft {text}");
    expect(preview.textContent).toBe("temporary:Draft {text}");
    expect(f.preferences.quoteTemplate).toBe("");
    primary.click();
    await vi.waitFor(() => expect(modal.isConnected).toBe(false));
    expect(f.preferences).toMatchObject({ quoteTemplate: "Draft {text}", quoteBacklinks: true, quoteBacklinkLabel: "My link" });
    expect(document.activeElement).toBe(trigger);
    f.dispose();
  });

  it("reads a silent quote-field edit on the first save and never writes an unchanged draft", async () => {
    const f = await fixture({ quoteTemplate: "Before\r\n{text}" }, false, true);
    const trigger = f.root.querySelector<HTMLButtonElement>(".obe-v3-plugin-settings-reading button")!;
    const open = () => {
      trigger.click();
      const modal = document.querySelector<HTMLElement>(".obe-g2-v3-quote-settings-modal")!;
      const save = modal.querySelector<HTMLButtonElement>(".obe-g2-dialog-primary")!;
      return { modal, save };
    };
    const first = open();
    expect(first.save.disabled).toBe(false);
    first.save.click();
    expect(first.modal.isConnected).toBe(false);
    expect(f.savePreferences).not.toHaveBeenCalled();
    const second = open();
    const template = second.modal.querySelector("textarea")!;
    template.focus();
    template.value = "Silently committed {text}"; // No input, composition, change or blur event before Save.
    expect(second.modal.querySelector("pre")?.textContent).toBe("saved:Before\n{text}");
    second.save.click();
    await vi.waitFor(() => expect(second.modal.isConnected).toBe(false));
    expect(f.savePreferences).toHaveBeenCalledExactlyOnceWith({
      quoteTemplate: "Silently committed {text}", quoteBacklinks: true, quoteBacklinkLabel: "",
    });
    f.dispose();
  });

  it("blurs quote fields after mobile taps on static content, including label titles, but preserves controls and gestures", async () => {
    const view = document.defaultView!;
    const f = await fixture({}, false, true);
    try {
    f.root.querySelector<HTMLButtonElement>(".obe-v3-plugin-settings-reading button")!.click();
    const modal = document.querySelector<HTMLElement>(".obe-g2-v3-quote-settings-modal")!;
    const editor = modal.querySelector<HTMLElement>(".obe-v3-quote-editor")!;
    const template = modal.querySelector<HTMLTextAreaElement>("textarea")!;
    const linkText = modal.querySelector<HTMLInputElement>('input[type="text"]')!;
    const preview = modal.querySelector<HTMLElement>("pre")!;
    const templateLabel = template.closest("label")!;
    const templateTitle = templateLabel.querySelector("span")!;
    const templateHint = templateLabel.querySelector(".obe-v3-quote-editor-hint")!;
    const linkHint = linkText.closest("label")!.querySelector(".obe-v3-quote-editor-hint")!;
    const buttons = Array.from(modal.querySelectorAll<HTMLButtonElement>(".obe-v3-quote-editor-variables button"));
    const fields = modal.querySelector(".obe-v3-quote-editor-fields")!;
    const backlinks = fields.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const tick = (target: Element, type: string, touches: object[], changedTouches = touches) => {
      const event = new view.Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, { touches: { value: touches }, changedTouches: { value: changedTouches } });
      target.dispatchEvent(event);
    };
    const tap = async (target: Element, activate = true) => {
      const point = { identifier: 1, clientX: 12, clientY: 18 };
      tick(target, "touchstart", [point]);
      tick(target, "touchend", [], [point]);
      if (activate) target.dispatchEvent(new view.MouseEvent("click", { bubbles: true, cancelable: true }));
      await new Promise(resolve => view.setTimeout(resolve, 0));
    };

    template.value = "Unchanged draft";
    template.focus();
    await tap(preview);
    expect(document.activeElement).not.toBe(template);
    expect(template.value).toBe("Unchanged draft");
    expect(modal.isConnected).toBe(true);
    expect(f.savePreferences).not.toHaveBeenCalled();

    template.focus();
    await tap(modal.querySelector<HTMLElement>(".modal-title")!);
    expect(document.activeElement).not.toBe(template);
    template.focus();
    await tap(templateTitle);
    expect(document.activeElement).not.toBe(template); // Label activation must not reopen the keyboard.
    template.focus();
    await tap(templateHint);
    expect(document.activeElement).not.toBe(template);
    linkText.focus();
    await tap(linkHint);
    expect(document.activeElement).not.toBe(linkText);
    template.focus();
    await tap(editor);
    expect(document.activeElement).not.toBe(template); // Empty editor space is also a dismissal surface.

    template.focus();
    tick(preview, "touchstart", [{ identifier: 2, clientX: 10, clientY: 10 }]);
    tick(preview, "touchmove", [{ identifier: 2, clientX: 10, clientY: 30 }]);
    tick(preview, "touchend", [], [{ identifier: 2, clientX: 10, clientY: 30 }]);
    await new Promise(resolve => view.setTimeout(resolve, 0));
    expect(document.activeElement).toBe(template); // A scroll/drag is not a tap.

    tick(preview, "touchstart", [{ identifier: 3, clientX: 10, clientY: 10 }]);
    tick(preview, "touchstart", [
      { identifier: 3, clientX: 10, clientY: 10 }, { identifier: 4, clientX: 12, clientY: 10 },
    ], [{ identifier: 4, clientX: 12, clientY: 10 }]);
    tick(preview, "touchend", [{ identifier: 3, clientX: 10, clientY: 10 }], [{ identifier: 4, clientX: 12, clientY: 10 }]);
    tick(preview, "touchend", [], [{ identifier: 3, clientX: 10, clientY: 10 }]);
    await new Promise(resolve => view.setTimeout(resolve, 0));
    expect(document.activeElement).toBe(template); // Multi-finger gestures never dismiss the keyboard.

    const selection = document.getSelection()!;
    template.focus();
    expect(document.activeElement).toBe(template);
    tick(preview, "touchstart", [{ identifier: 5, clientX: 10, clientY: 10 }]);
    selection.removeAllRanges();
    const range = document.createRange(); range.selectNodeContents(preview); selection.addRange(range);
    expect(selection.isCollapsed).toBe(false);
    const blurSelectionField = vi.spyOn(template, "blur");
    tick(preview, "touchend", [], [{ identifier: 5, clientX: 10, clientY: 10 }]);
    await new Promise(resolve => view.setTimeout(resolve, 0));
    expect(blurSelectionField).not.toHaveBeenCalled();
    expect(selection.toString()).toBe(preview.textContent);
    selection.removeAllRanges();

    const variable = buttons[0];
    await tap(variable);
    expect(document.activeElement).toBe(template);
    expect(template.value).toBe("Unchanged draft{text}");
    await tap(backlinks.closest("label")!);
    expect(backlinks.checked).toBe(false);
    expect(modal.isConnected).toBe(true);
    expect(f.savePreferences).not.toHaveBeenCalled();
    } finally {
      f.dispose();
    }
  });

  it.each([["visual", "link"], ["native", "link"], ["native", "template"]] as const)(
    "reveals the focused field and recovers on normal blur without losing its draft (%s signal, %s field)", async (signal, field) => {
    const { mountV3PluginSettingsUi } = await loadSettingsUi();
    const view = document.defaultView!;
    const priorViewport = Object.getOwnPropertyDescriptor(view, "visualViewport");
    const priorHeight = Object.getOwnPropertyDescriptor(view, "innerHeight");
    Object.defineProperty(view, "innerHeight", { configurable: true, value: 844 });
    const priorAnimationFrame = Object.getOwnPropertyDescriptor(view, "requestAnimationFrame");
    const visual = Object.assign(new view.EventTarget(), { offsetLeft: 0, offsetTop: 0, width: 390, height: 844 });
    Object.defineProperty(view, "visualViewport", { configurable: true, value: visual });
    const frames = new Map<number, FrameRequestCallback>(); let frameId = 0;
    Object.defineProperty(view, "requestAnimationFrame", { configurable: true, value: (callback: FrameRequestCallback) => {
      const id = ++frameId; frames.set(id, callback); return id;
    } });
    const flush = () => { const pending = [...frames.values()]; frames.clear(); for (const callback of pending) callback(0); };
    const root = document.createElement("div"); document.body.append(root);
    const preferences: V3PluginPreferences = { ...defaults };
    const savePreferences = vi.fn(async (patch: V3PluginPreferencePatch) => { Object.assign(preferences, patch); });
    const dispose = mountV3PluginSettingsUi({ root, app, mobile: true, version: "0.1.0", isCurrent: () => true, blocked: false,
      getPreferences: () => preferences, savePreferences, previewQuote: quote => quote.quoteTemplate, mountLibrary: () => {} });
    try {
      root.querySelector<HTMLButtonElement>(".obe-v3-plugin-settings-button")!.click();
      const modal = document.querySelector<HTMLElement>(".obe-g2-v3-quote-settings-modal")!;
      const editor = modal.querySelector<HTMLElement>(".obe-v3-quote-editor")!;
      const body = modal.querySelector<HTMLElement>(".obe-v3-quote-editor-body")!;
      const editable = field === "link" ? modal.querySelector<HTMLInputElement>('input[type="text"]')! : modal.querySelector<HTMLTextAreaElement>("textarea")!;
      expect(body.parentElement).toBe(editor);
      expect(modal.querySelector(".obe-v3-quote-editor-fields")?.parentElement).toBe(body);
      const toolbar = modal.querySelector<HTMLElement>(".obe-v3-quote-editor-toolbar")!;
      expect(body.previousElementSibling).toBe(toolbar);
      expect(body.querySelector("fieldset")?.firstElementChild?.classList.contains("obe-v3-quote-editor-preview-group")).toBe(true);
      expect(body.querySelectorAll(".obe-v3-quote-editor-variables button")).toHaveLength(4);
      expect(toolbar.querySelector(".obe-g2-dialog-primary")?.textContent).toBe("Save");
      vi.spyOn(modal.parentElement!, "getBoundingClientRect").mockReturnValue(view.DOMRect.fromRect({ width: 390, height: 844 }));
      vi.spyOn(body, "getBoundingClientRect").mockReturnValue(view.DOMRect.fromRect({ x: 0, y: 120, width: 390, height: 360 }));
      vi.spyOn(editable, "getBoundingClientRect").mockReturnValue(view.DOMRect.fromRect({ x: 0, y: 420, width: 390, height: 44 }));
      expect(modal.querySelector(".obe-v3-quote-hide-keyboard")).toBeNull();
      const cancel = Array.from(toolbar.querySelectorAll<HTMLButtonElement>("button"))
        .find(button => button.textContent === "Cancel")!;
      const dispatchNativeShow = () => view.dispatchEvent(new view.CustomEvent("keyboardWillShow", { detail: { keyboardHeight: 464 } }));
      dispatchNativeShow(); flush();
      expect(modal.hasAttribute("data-viewport-visual-clipped")).toBe(false); // No input in this modal owns it yet.
      editable.value = "draft before keyboard";
      editable.focus();
      expect(document.activeElement).toBe(editable);
      if (signal === "visual") { visual.height = 380; visual.dispatchEvent(new view.Event("resize")); }
      else dispatchNativeShow();
      flush();
      expect(body.scrollTop).toBeGreaterThan(0);
      expect(document.activeElement).toBe(editable);
      expect(document.documentElement.scrollTop).toBe(0);
      expect(modal.dataset.viewportVisualClipped).toBeDefined();
      expect(modal.style.getPropertyValue("--obe-home-library-overlay-bottom")).toBe("464px");
      expect(cancel.dispatchEvent(new view.MouseEvent("mousedown", { bubbles: true, cancelable: true }))).toBe(true);
      cancel.focus(); // jsdom does not perform the native pointer focus transition.
      expect(document.activeElement).toBe(cancel);
      expect(modal.isConnected).toBe(true);
      if (signal === "visual") { visual.height = 844; visual.dispatchEvent(new view.Event("resize")); }
      else view.dispatchEvent(new view.Event("keyboardDidHide"));
      flush();
      expect(modal.hasAttribute("data-viewport-visual-clipped")).toBe(false);
      expect(editable.value).toBe("draft before keyboard");
      cancel.click();
      expect(modal.isConnected).toBe(false);
      expect(savePreferences).not.toHaveBeenCalled();
    } finally {
      dispose(); root.remove();
      if (priorViewport) Object.defineProperty(view, "visualViewport", priorViewport); else Reflect.deleteProperty(view, "visualViewport");
      if (priorHeight) Object.defineProperty(view, "innerHeight", priorHeight); else Reflect.deleteProperty(view, "innerHeight");
      if (priorAnimationFrame) Object.defineProperty(view, "requestAnimationFrame", priorAnimationFrame); else Reflect.deleteProperty(view, "requestAnimationFrame");
    }
  });

  it("prevents a busy statistics clear from closing and restores focus to the switch after success", async () => {
    const { openV3StatsClearDialog } = await loadSettingsUi();
    const trigger = document.createElement("button"), toggle = document.createElement("input");
    document.body.append(trigger, toggle);
    let resolveClear!: (value: boolean) => void;
    const clear = vi.fn(() => new Promise<boolean>(resolve => { resolveClear = resolve; }));
    const close = openV3StatsClearDialog({ app, mobile: true, trigger, clear, returnFocus: () => toggle, message: () => "clear contribution" });
    const modal = document.querySelector<HTMLElement>(".obe-g2-v3-stats-clear-modal")!;
    expect(modal.querySelector(".obe-g2-dialog-intro")?.textContent).toBe("clear contribution");
    modal.querySelector<HTMLButtonElement>(".obe-g2-dialog-danger")!.click();
    expect(clear).toHaveBeenCalledOnce();
    expect(modal.querySelector<HTMLButtonElement>(".obe-g2-sheet-close")!.disabled).toBe(true);
    modal.querySelector<HTMLButtonElement>(".obe-g2-sheet-close")!.click();
    expect(modal.isConnected).toBe(true);
    resolveClear(true);
    await vi.waitFor(() => expect(modal.isConnected).toBe(false));
    expect(document.activeElement).toBe(toggle);
    close();
  });

  it("keeps a failed statistics clear open for retry and returns cancelled focus to the trigger", async () => {
    const { openV3StatsClearDialog } = await loadSettingsUi();
    const trigger = document.createElement("button"), toggle = document.createElement("input");
    document.body.append(trigger, toggle);
    const clear = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const dispose = openV3StatsClearDialog({ app, mobile: false, trigger, clear, returnFocus: () => toggle, message: () => "clear contribution" });
    const modal = document.querySelector<HTMLElement>(".obe-g2-v3-stats-clear-modal")!;
    const confirm = modal.querySelector<HTMLButtonElement>(".obe-g2-dialog-danger")!;
    confirm.click();
    await vi.waitFor(() => expect(modal.querySelector('[role="status"]')?.textContent).toContain("Could not clear local reading statistics"));
    expect(modal.isConnected).toBe(true);
    confirm.click();
    await vi.waitFor(() => expect(modal.isConnected).toBe(false));
    expect(document.activeElement).toBe(toggle);
    dispose();

    const triggerAgain = document.createElement("button");
    document.body.append(triggerAgain);
    const cancelDialog = openV3StatsClearDialog({ app, mobile: false, trigger: triggerAgain, clear: vi.fn(async () => true), returnFocus: () => null, message: () => "clear contribution" });
    document.querySelector<HTMLButtonElement>(".obe-v3-stats-clear-dialog button")!.click();
    expect(document.activeElement).toBe(triggerAgain);
    cancelDialog();
  });

  it("retires a busy native quote editor without refocusing it after its save settles", async () => {
    const f = await fixture();
    let settle!: () => void;
    const pending = new Promise<void>(resolve => { settle = resolve; });
    f.savePreferences.mockImplementationOnce(async patch => {
      await pending;
      Object.assign(f.preferences, patch);
    });
    const trigger = f.root.querySelector<HTMLButtonElement>(".obe-v3-plugin-settings-button")!;
    const triggerFocus = vi.spyOn(trigger, "focus");
    const safeFocus = document.createElement("button");
    document.body.append(safeFocus);
    try {
      trigger.click();
      const modal = document.querySelector<HTMLElement>(".obe-g2-v3-quote-settings-modal")!;
      modal.querySelector<HTMLTextAreaElement>("textarea")!.value = "**{text}**";
      modal.querySelector<HTMLButtonElement>(".obe-g2-dialog-primary")!.click();
      expect(f.savePreferences).toHaveBeenCalledTimes(1);
      expect(modal.querySelector(".obe-v3-quote-editor")?.getAttribute("aria-busy")).toBe("true");
      f.dispose();
      expect(modal.isConnected).toBe(false);
      safeFocus.focus();
      const previewsAtClose = f.previewQuote.mock.calls.length;
      settle();
      await vi.waitFor(() => expect(f.preferences.quoteTemplate).toBe("**{text}**"));
      expect(f.root.childElementCount).toBe(0);
      expect(document.querySelector(".obe-g2-v3-quote-settings-modal")).toBeNull();
      expect(f.previewQuote).toHaveBeenCalledTimes(previewsAtClose);
      expect(triggerFocus).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(safeFocus);
      expect(f.disposeLibrary).toHaveBeenCalledTimes(1);
    } finally { settle(); f.dispose(); safeFocus.remove(); }
  });

  it("retires a busy statistics confirmation without handing focus back on a late successful clear", async () => {
    const { openV3StatsClearDialog } = await loadSettingsUi();
    const trigger = document.createElement("button"), nextView = document.createElement("button");
    document.body.append(trigger, nextView);
    let finish!: (cleared: boolean) => void;
    const held = new Promise<boolean>(resolve => { finish = resolve; });
    const clear = vi.fn(() => held), returnFocus = vi.fn(() => trigger);
    const dispose = openV3StatsClearDialog({ app, mobile: true, trigger, clear, returnFocus, message: () => "clear contribution" });
    const modal = document.querySelector<HTMLElement>(".obe-g2-v3-stats-clear-modal")!;
    modal.querySelector<HTMLButtonElement>(".obe-g2-dialog-danger")!.click();
    expect(clear).toHaveBeenCalledOnce();
    expect(modal.querySelector('.obe-v3-stats-clear-dialog')?.getAttribute('aria-busy')).toBe('true');
    nextView.focus();
    dispose();
    expect(modal.isConnected).toBe(false);
    expect(document.activeElement).toBe(nextView);
    finish(true);
    await held;
    expect(returnFocus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(nextView);
    expect(modal.querySelector('.obe-v3-stats-clear-dialog')?.getAttribute('aria-busy')).toBe('true');
    expect(clear).toHaveBeenCalledOnce();
  });
});
