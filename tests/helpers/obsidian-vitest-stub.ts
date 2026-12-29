export const Platform = {
  isMobile: false,
  isDesktopApp: true,
  isPhone: false,
  isTablet: false,
  isIosApp: false,
  isAndroidApp: false,
};

export class Plugin {
  app: unknown;
  manifest: unknown;
  constructor(app?: unknown, manifest?: unknown) {
    this.app = app;
    this.manifest = manifest;
  }
  loadData(): Promise<unknown> { return Promise.resolve({}); }
  saveData(): Promise<void> { return Promise.resolve(); }
  register(): void {}
  registerView(): void {}
  registerObsidianProtocolHandler(): void {}
  registerExtensions(): void {}
  addCommand(cmd: unknown): unknown { return cmd; }
  addRibbonIcon(): HTMLElement | null { return null; }
  addSettingTab(): void {}
}

export class PluginSettingTab {
  app: unknown;
  plugin: unknown;
  containerEl: HTMLElement;
  constructor(app?: unknown, plugin?: unknown) {
    this.app = app;
    this.plugin = plugin;
    this.containerEl = typeof document !== "undefined" ? document.createElement("div") : ({} as HTMLElement);
  }
  display(): void {}
  hide(): void {}
}

export class View {
  app: unknown;
  leaf: unknown;
  containerEl: HTMLElement;
  contentEl: HTMLElement;
  constructor(leaf?: { app?: unknown; containerEl?: HTMLElement }) {
    this.leaf = leaf;
    this.app = leaf?.app;
    const makeDiv = (): HTMLElement => (typeof document !== "undefined" ? document.createElement("div") : ({} as HTMLElement));
    this.containerEl = leaf?.containerEl ?? makeDiv();
    this.contentEl = makeDiv();
  }
  getViewType(): string { return ""; }
  getDisplayText(): string { return ""; }
  getIcon(): string { return ""; }
  getState(): Record<string, unknown> { return {}; }
  onPaneMenu(): void {}
  registerDomEvent(target: EventTarget, type: string, listener: EventListener): void {
    target.addEventListener(type, listener);
  }
}

export class ItemView extends View {}

export class Modal {
  app: unknown;
  modalEl: HTMLElement;
  contentEl: HTMLElement;
  containerEl: HTMLElement;
  titleEl: HTMLElement;
  scope: { register: () => unknown; keys: unknown[] };
  constructor(app?: unknown) {
    this.app = app;
    const makeDiv = (): HTMLElement => (typeof document !== "undefined" ? document.createElement("div") : ({} as HTMLElement));
    this.containerEl = makeDiv();
    this.modalEl = makeDiv();
    this.contentEl = makeDiv();
    this.titleEl = makeDiv();
    this.scope = { register: () => ({}), keys: [] };
  }
  open(): void {}
  close(): void {}
  onOpen(): void {}
  onClose(): void {}
}

export class Notice {
  message: string;
  constructor(message: string) {
    this.message = message;
  }
}

export class Menu {
  addItem(cb: (item: Record<string, unknown>) => void): this {
    const item: Record<string, unknown> = {
      setTitle() { return this; },
      setIcon() { return this; },
      setWarning() { return this; },
      onClick() { return this; },
    };
    cb(item);
    return this;
  }
  addSeparator(): this { return this; }
  setParentElement(): this { return this; }
  showAtMouseEvent(): void {}
  hide(): void {}
}

export class Scope {
  keys: unknown[] = [];
  register(): unknown { return {}; }
  unregister(): void {}
}

export class Setting {
  settingEl: HTMLElement;
  constructor(container?: HTMLElement) {
    this.settingEl = typeof document !== "undefined" ? document.createElement("div") : ({} as HTMLElement);
    container?.append(this.settingEl);
  }
  setName(): this { return this; }
  setDesc(): this { return this; }
  setHeading(): this { return this; }
  addToggle(cb: (t: unknown) => void): this {
    cb({ setValue() { return this; }, onChange() { return this; } });
    return this;
  }
  addButton(cb: (b: unknown) => void): this {
    const btn = typeof document !== "undefined" ? document.createElement("button") : ({} as HTMLButtonElement);
    cb({ buttonEl: btn, setButtonText(text: string) { btn.textContent = text; return this; }, onClick() { return this; } });
    return this;
  }
}

export class TFile {
  path = "";
  basename = "";
  extension = "";
}

export class TFolder {
  path = "";
}

export class FileSystemAdapter {}
export class CapacitorAdapter {}
export class FuzzySuggestModal {}

export function setIcon(): void {}
export function addIcon(): void {}
export function getLanguage(): string { return "en"; }
export function requireApiVersion(): boolean { return true; }
export async function requestUrl(): Promise<{ status: number; json?: unknown; text?: string }> {
  return { status: 200, json: [] };
}
