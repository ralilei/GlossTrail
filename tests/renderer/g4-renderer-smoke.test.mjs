import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import JSZip from "jszip";
import { transform } from "esbuild";
import { chromium } from "playwright-core";
import { verifyBuildInputReceipt, verifyBuildTag } from "../../scripts/package-identity.mjs";
import { assertRendererClean, isElementPaintVisible } from "./renderer-assertions.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const artifactEnv = {
  main: "G4_ARTIFACT_MAIN",
  styles: "G4_ARTIFACT_STYLES",
  evidence: "G4_UI_EVIDENCE_DIR",
};
const harnessPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(harnessPath), "../..");

function rendererHostBootstrap(mobile, pluginManifest) {
  const modalStack = [];
  const eventListeners = new Map();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  function addDomHelpers() {
    const proto = HTMLElement.prototype;
    const createElement = (tag, options = {}, callback, parent = null) => {
      if (typeof options === "string") options = { cls: options };
      const element = (parent?.ownerDocument || options.parent?.ownerDocument || document).createElement(tag);
      if (options.cls) element.className = Array.isArray(options.cls) ? options.cls.join(" ") : options.cls;
      if (options.text !== undefined) {
        if (typeof options.text === "string") element.textContent = options.text;
        else element.append(options.text);
      }
      for (const [key, value] of Object.entries(options.attr || {})) {
        if (value !== null && value !== undefined) element.setAttribute(key, String(value));
      }
      for (const key of ["title", "value", "type", "placeholder", "href"]) {
        if (options[key] !== undefined) element[key] = options[key];
      }
      const destination = options.parent || parent;
      if (destination) {
        if (options.prepend) destination.prepend(element);
        else destination.append(element);
      }
      callback?.(element);
      return element;
    };
    proto.createEl = function (tag, options = {}, callback) { return createElement(tag, options, callback, this); };
    // Obsidian exposes detached factories through each Document's owning window.
    Object.defineProperty(Document.prototype, "win", { configurable: true, get() { return this.defaultView; } });
    window.createEl = (tag, options = {}, callback) => createElement(tag, options, callback);
    window.createDiv = (options = "", callback) => createElement("div", options, callback);
    window.createSpan = (options = {}, callback) => createElement("span", options, callback);
    proto.createDiv = function (options = "", callback) { return this.createEl("div", options, callback); };
    proto.createSpan = function (options = {}, callback) { return this.createEl("span", options, callback); };
    proto.createSvg = function (tag, options = {}) {
      const element = this.ownerDocument.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [key, value] of Object.entries(options.attr || {})) element.setAttribute(key, String(value));
      this.append(element);
      return element;
    };
    proto.empty = function () { this.replaceChildren(); };
    proto.setText = function (text) {
      if (typeof text === "string") this.textContent = text;
      else this.replaceChildren(text);
    };
    proto.addClass = function (...names) { this.classList.add(...names); };
    proto.removeClass = function (...names) {
      this.classList.remove(...names.flatMap((name) => String(name).split(/\s+/).filter(Boolean)));
    };
    proto.toggleClass = function (names, value) {
      for (const name of (Array.isArray(names) ? names : String(names).split(/\s+/).filter(Boolean))) this.classList.toggle(name, value);
    };
    proto.hasClass = function (name) { return this.classList.contains(name); };
    proto.setAttr = function (name, value) { this.setAttribute(name, value); };
    proto.getAttr = function (name) { return this.getAttribute(name); };
    proto.setAttrs = function (values) { for (const [name, value] of Object.entries(values)) this.setAttribute(name, value); };
    proto.setCssStyles = function (values) { Object.assign(this.style, values); };
    proto.show = function () { this.style.display = ""; };
    proto.hide = function () { this.style.display = "none"; };
    proto.detach = function () { this.remove(); };
    proto.find = function (selector) { return this.querySelector(selector); };
    proto.findAll = function (selector) { return Array.from(this.querySelectorAll(selector)); };
  }

  class HostFile {
    constructor(filePath, bytes) {
      this.path = filePath;
      this.stat = { ctime: Date.now(), mtime: Date.now(), size: bytes?.byteLength || 0 };
    }
    get name() { return this.path.split("/").at(-1); }
    get basename() { return this.name.replace(/\.[^.]+$/, ""); }
    get extension() { return this.name.includes(".") ? this.name.split(".").at(-1) : ""; }
  }
  class HostFolder {
    constructor(filePath, vault) { this.path = filePath; this.vault = vault; }
    get name() { return this.path.split("/").at(-1); }
    get children() {
      const prefix = `${this.path}/`;
      return [...this.vault.nodes.values()].filter((node) => node.path.startsWith(prefix)
        && !node.path.slice(prefix.length).includes("/"));
    }
  }
  class HostVault {
    constructor() {
      this.nodes = new Map();
      this.bytes = new Map();
      this.listeners = new Map();
      this.adapter = Object.fromEntries(["read", "write", "exists", "mkdir", "list"].map((name) => [name, async () => {
        throw new Error(`Unexpected legacy Vault adapter call: ${name}`);
      }]));
    }
    check(filePath) {
      if (typeof filePath !== "string" || !/^ob-ebook(?:\/|$)|^ob-ebook-(?:staging|empty)-/.test(filePath)) {
        throw new Error(`Synthetic Vault rejected external path: ${String(filePath)}`);
      }
    }
    getAbstractFileByPath(filePath) {
      // The synthetic Vault has no legacy statistics. Allow only these read-only upgrade lookups.
      if (typeof filePath === "string" && /^ob-ebook-reading-stats\/[A-Za-z0-9_-]{1,128}(?:\.move\.json)?$/.test(filePath)) return null;
      this.check(filePath);
      return this.nodes.get(filePath) || null;
    }
    getFiles() { return [...this.nodes.values()].filter((node) => node instanceof HostFile); }
    async createFolder(filePath) {
      this.check(filePath);
      const parts = filePath.split("/");
      let current = "";
      for (const part of parts) {
        current = current ? `${current}/${part}` : part;
        if (this.nodes.has(current)) {
          if (!(this.nodes.get(current) instanceof HostFolder)) throw new Error(`Vault path is not a folder: ${current}`);
          continue;
        }
        const folder = new HostFolder(current, this);
        this.nodes.set(current, folder);
        this.emit("create", folder);
      }
      return this.nodes.get(filePath);
    }
    async createBinary(filePath, input) {
      this.check(filePath);
      if (this.nodes.has(filePath)) throw new Error(`Vault path already exists: ${filePath}`);
      const bytes = new Uint8Array(input).slice();
      const file = new HostFile(filePath, bytes);
      this.nodes.set(filePath, file);
      this.bytes.set(filePath, bytes);
      this.emit("create", file);
      return file;
    }
    async readBinary(file) {
      this.check(file?.path);
      if (!(file instanceof HostFile) || this.nodes.get(file.path) !== file) throw new Error("Synthetic Vault file identity mismatch");
      const bytes = this.bytes.get(file.path);
      if (!bytes) throw new Error(`Synthetic Vault file missing: ${file.path}`);
      return bytes.slice().buffer;
    }
    async modifyBinary(file, input) {
      this.check(file?.path);
      if (!(file instanceof HostFile) || this.nodes.get(file.path) !== file) throw new Error("Synthetic Vault file identity mismatch");
      const bytes = new Uint8Array(input).slice();
      this.bytes.set(file.path, bytes);
      file.stat.size = bytes.byteLength;
      file.stat.mtime = Date.now();
      this.emit("modify", file);
      return file;
    }
    async create(filePath, text) {
      const bytes = encoder.encode(text);
      return this.createBinary(filePath, bytes.buffer);
    }
    async read(file) { return decoder.decode(await this.readBinary(file)); }
    async modify(file, text) { return this.modifyBinary(file, encoder.encode(text).buffer); }
    async process(file, update) {
      const current = await this.read(file);
      const proposed = update(current);
      if (typeof proposed !== "string") throw new TypeError("Vault.process callback must return text");
      await this.modify(file, proposed);
      return proposed;
    }
    async rename(file, nextPath) {
      this.check(file?.path);
      this.check(nextPath);
      if (!(file instanceof HostFile || file instanceof HostFolder) || this.nodes.get(file.path) !== file) {
        throw new Error(`Synthetic Vault rename source identity mismatch: ${file?.path}`);
      }
      const previous = file.path;
      if (nextPath === previous || nextPath.startsWith(`${previous}/`)) {
        throw new Error(`Synthetic Vault cannot move a path into itself: ${previous} -> ${nextPath}`);
      }
      const prefix = `${previous}/`;
      const moved = [...this.nodes.entries()].filter(([filePath]) => filePath === previous || filePath.startsWith(prefix));
      const movedPaths = new Set(moved.map(([filePath]) => filePath));
      const destinations = moved.map(([filePath]) => [filePath, `${nextPath}${filePath.slice(previous.length)}`]);
      for (const [, destination] of destinations) {
        if (this.nodes.has(destination) && !movedPaths.has(destination)) {
          throw new Error(`Synthetic Vault rename destination exists: ${destination}`);
        }
      }
      const movedBytes = new Map(moved.filter(([filePath]) => this.bytes.has(filePath))
        .map(([filePath]) => [filePath, this.bytes.get(filePath)]));
      for (const [filePath] of moved) {
        this.nodes.delete(filePath);
        this.bytes.delete(filePath);
      }
      const renamed = new Map(destinations);
      for (const [filePath, node] of moved) {
        const destination = renamed.get(filePath);
        node.path = destination;
        if (node instanceof HostFile) {
          node.stat.mtime = Date.now();
          this.bytes.set(destination, movedBytes.get(filePath));
        }
        this.nodes.set(destination, node);
      }
      this.emit("rename", file, previous);
    }
    async trash(folder) {
      this.check(folder?.path);
      const prefix = `${folder.path}/`;
      for (const [filePath, node] of [...this.nodes]) {
        if (filePath === folder.path || filePath.startsWith(prefix)) {
          this.nodes.delete(filePath);
          this.bytes.delete(filePath);
        }
      }
      this.emit("delete", folder);
    }
    on(name, callback) {
      const callbacks = this.listeners.get(name) || new Set();
      callbacks.add(callback);
      this.listeners.set(name, callbacks);
      return { remove: () => callbacks.delete(callback) };
    }
    offref(ref) { ref.remove(); }
    emit(name, ...args) { for (const callback of [...(this.listeners.get(name) || [])]) callback(...args); }
    summary() {
      return {
        nodeCount: this.nodes.size,
        fileCount: [...this.nodes.values()].filter((node) => node instanceof HostFile).length,
        bookRecords: [...this.bytes].filter(([filePath]) => /^ob-ebook\/workspace\/books\/.+\.json$/.test(filePath)).map(([filePath, bytes]) => ({
          path: filePath, value: JSON.parse(decoder.decode(bytes)),
        })),
        stateRecords: [...this.bytes].filter(([filePath]) => /^ob-ebook\/workspace\/states\/.+\.json$/.test(filePath)).map(([filePath, bytes]) => ({
          path: filePath, value: JSON.parse(decoder.decode(bytes)),
        })),
        paths: [...this.nodes.keys()].sort(),
      };
    }
  }

  class HostComponent {
    constructor() { this.cleanups = []; this.children = []; this.loaded = false; this.loadReady = Promise.resolve(); this.unloadReady = Promise.resolve(); }
    onload() {}
    onunload() {}
    load() {
      if (this.loaded) return;
      this.loaded = true;
      this.loadReady = Promise.resolve(this.onload());
      for (const child of this.children) child.load();
    }
    unload() {
      if (!this.loaded) return;
      this.loaded = false;
      for (const child of [...this.children].reverse()) child.unload();
      this.unloadReady = Promise.resolve(this.onunload());
      for (const cleanup of this.cleanups.splice(0).reverse()) cleanup();
    }
    addChild(child) { this.children.push(child); if (this.loaded) child.load(); return child; }
    removeChild(child) { const index = this.children.indexOf(child); if (index >= 0) this.children.splice(index, 1); child.unload(); return child; }
    register(callback) { this.cleanups.push(callback); }
    registerEvent(ref) { this.register(() => ref?.remove?.()); }
    registerDomEvent(element, name, callback, options) {
      element.addEventListener(name, callback, options);
      this.register(() => element.removeEventListener(name, callback, options));
    }
    registerInterval(timer) { this.register(() => window.clearInterval(timer)); return timer; }
  }

  class HostScope { constructor() { this.keys = []; } register() {} }
  class HostWorkspace {
    constructor(app) {
      this.app = app;
      this.factories = new Map();
      this.leaves = [];
      this.layoutCallbacks = [];
      this.activeLeaf = null;
    }
    onLayoutReady(callback) { this.layoutCallbacks.push(callback); }
    async layoutReady() { for (const callback of this.layoutCallbacks.splice(0)) await callback(); }
    getLeavesOfType(type) { return this.leaves.filter((leaf) => leaf.view?.getViewType?.() === type); }
    getLeaf() { const leaf = new HostLeaf(this.app, this); this.leaves.push(leaf); return leaf; }
    setActiveLeaf(leaf) {
      if (!this.leaves.includes(leaf)) throw new Error("Cannot activate a detached leaf");
      this.activeLeaf = leaf;
    }
    async revealLeaf(leaf) { this.activeLeaf = leaf; }
    getActiveViewOfType(type) { return this.activeLeaf?.view instanceof type ? this.activeLeaf.view : null; }
    getActiveFile() { return null; }
    getActiveLeaf() { return this.activeLeaf; }
    on(name, callback) {
      const listeners = eventListeners.get(name) || new Set();
      listeners.add(callback);
      eventListeners.set(name, listeners);
      return { remove: () => listeners.delete(callback) };
    }
    trigger(name, ...args) { for (const callback of [...(eventListeners.get(name) || [])]) callback(...args); }
    async closeView(view) {
      const leaf = this.leaves.find((candidate) => candidate.view === view);
      if (leaf) await leaf.detach();
    }
  }
  class HostLeaf {
    constructor(app, workspace) {
      this.app = app;
      this.workspace = workspace;
      this.view = null;
      this.containerEl = document.createElement("div");
      this.containerEl.className = "workspace-leaf";
      this.contentEl = document.createElement("div");
      this.contentEl.className = "view-content";
      this.containerEl.append(this.contentEl);
      document.querySelector("#g4-workspace").append(this.containerEl);
    }
    async setViewState(state) {
      if (this.view) {
        await this.view.onClose?.();
        this.view.unload();
        this.containerEl.replaceChildren(this.contentEl);
      }
      const factory = this.workspace.factories.get(state.type);
      if (!factory) throw new Error(`Unregistered original view: ${state.type}`);
      this.view = factory(this);
      this.view.load();
      await this.view.loadReady;
      this.workspace.activeLeaf = this;
      await this.view.onOpen?.();
      if (state.state) await this.view.setState?.(state.state);
    }
    async detach() {
      if (this.view) {
        const view = this.view;
        this.view = null;
        await view.onClose?.();
        view.unload();
        await view.unloadReady;
      }
      this.containerEl.remove();
      const index = this.workspace.leaves.indexOf(this);
      if (index >= 0) this.workspace.leaves.splice(index, 1);
      if (this.workspace.activeLeaf === this) this.workspace.activeLeaf = null;
    }
  }

  class HostView extends HostComponent {}
  class HostItemView extends HostView {
    constructor(leaf) {
      super();
      this.leaf = leaf;
      this.app = leaf.app;
      this.containerEl = leaf.containerEl;
      this.contentEl = leaf.contentEl;
      this.scope = new HostScope();
    }
    async onOpen() {}
    async onClose() {}
    async setState() {}
    getState() { return {}; }
    getDisplayText() { return "Reader"; }
    getIcon() { return "book-open"; }
    addAction(_icon, title, callback) {
      const button = document.createElement("button");
      button.title = title;
      button.addEventListener("click", callback);
      this.containerEl.append(button);
      return button;
    }
  }
  class HostModal {
    constructor(app) {
      this.app = app;
      this.containerEl = document.createElement("div");
      this.containerEl.className = "modal-container";
      this.modalEl = document.createElement("div");
      this.modalEl.className = "modal";
      this.contentEl = document.createElement("div");
      this.contentEl.className = "modal-content";
      this.titleEl = document.createElement("div");
      this.titleEl.className = "modal-title";
      this.scope = new HostScope();
      this.ready = Promise.resolve();
      this.closed = Promise.resolve();
      this._isOpen = false;
      const header = document.createElement("div");
      header.className = "modal-header";
      header.append(this.titleEl);
      this.modalEl.append(header, this.contentEl);
      this.containerEl.append(this.modalEl);
      this.containerEl.addEventListener("click", (event) => { if (event.target === this.containerEl) this.close(); });
    }
    onOpen() {}
    onClose() {}
    onHistoryBack() { this.close(); }
    open() {
      this._isOpen = true;
      document.body.append(this.containerEl);
      modalStack.push(this);
      this.ready = Promise.resolve(this.onOpen());
    }
    close() {
      if (!this._isOpen) return;
      this._isOpen = false;
      this.closed = Promise.resolve(this.onClose());
      this.containerEl.remove();
      const index = modalStack.indexOf(this);
      if (index >= 0) modalStack.splice(index, 1);
    }
    setTitle(text) { this.titleEl.textContent = text; return this; }
  }
  class HostMenu {
    constructor() { this.element = document.createElement("div"); this.element.className = "menu"; this.hidden = null; }
    addItem(configure) {
      const button = document.createElement("button");
      const item = {
        setTitle: (title) => { button.textContent = title; return item; },
        setIcon: () => item,
        setDisabled: (disabled) => { button.disabled = disabled; return item; },
        setWarning: () => item,
        onClick: (callback) => { button.addEventListener("click", () => { this.hide(); callback(); }); return item; },
      };
      configure(item);
      this.element.append(button);
      return this;
    }
    addSeparator() { this.element.append(document.createElement("hr")); return this; }
    onHide(callback) { this.hidden = callback; return this; }
    showAtMouseEvent() { this.showAtPosition(); }
    showAtPosition() { document.body.append(this.element); }
    hide() { this.element.remove(); const callback = this.hidden; this.hidden = null; callback?.(); }
  }
  class HostPlugin extends HostComponent {
    constructor(app, manifest) { super(); this.app = app; this.manifest = manifest; this.commands = new Map(); this.protocolHandlers = new Map(); }
    async loadData() { return structuredClone(this.app.persisted); }
    async saveData(data) { this.app.persisted = structuredClone(data); }
    registerView(type, factory) { this.app.workspace.factories.set(type, factory); }
    registerObsidianProtocolHandler(action, callback) { this.protocolHandlers.set(action, callback); }
    registerExtensions(suffixes, view) {
      if (this.extensionOwner || suffixes.length !== 1 || suffixes[0] !== "epub" || view !== "ob-ebook-reader") {
        throw new Error("Unexpected file association");
      }
      this.extensionOwner = view;
    }
    addCommand(command) { this.commands.set(command.id, command); return command; }
    addRibbonIcon(_icon, label, callback) {
      const button = document.createElement("button");
      button.setAttribute("aria-label", label);
      button.addEventListener("click", callback);
      document.querySelector("#g4-ribbon").append(button);
      return button;
    }
    addSettingTab() {}
  }
  class HostPluginSettingTab { constructor(app, plugin) { this.app = app; this.plugin = plugin; this.containerEl = document.createElement("div"); } }
  class HostSetting {}
  class HostFuzzySuggestModal extends HostModal {}
  class HostAbstractInputSuggest {}
  class HostNotice { constructor(message) { (window.__g4Host.notices ||= []).push(String(message)); } }

  addDomHelpers();
  document.body.classList.toggle("is-mobile", mobile);
  const vault = new HostVault();
  const app = { vault, workspace: null, persisted: { settings: {
    v3DataEnabled: true, language: "en", languagePicked: true, onboarded: true,
    lastSeenVersion: "3.1.0", deviceProfiles: {}, useDeviceProfiles: false,
  } } };
  const workspace = new HostWorkspace(app);
  app.workspace = workspace;
  const pluginDirectory = ".fixture-config/plugins/glosstrail";
  const rejectOtherAdapterReads = vault.adapter.read;
  vault.adapter.read = (path) => path === `${pluginDirectory}/data.json`
    ? Promise.resolve(JSON.stringify(app.persisted)) : rejectOtherAdapterReads(path);
  const platform = { isMobile: mobile, isDesktop: !mobile, isMobileApp: mobile, isDesktopApp: !mobile };
  const externals = [];
  const bridgedExternals = [];
  const rejectedExternals = [];
  const sdk = {
    Plugin: HostPlugin, View: HostView, ItemView: HostItemView, Modal: HostModal, TFile: HostFile, TFolder: HostFolder,
    Platform: platform, Notice: HostNotice, PluginSettingTab: HostPluginSettingTab,
    AbstractInputSuggest: HostAbstractInputSuggest, FuzzySuggestModal: HostFuzzySuggestModal,
    Scope: HostScope, Setting: HostSetting, Menu: HostMenu,
    setIcon: (element, name) => window.__g4SdkIcons.setSdkIcon(element, name),
    addIcon: (name, contents) => window.__g4SdkIcons.addSdkIcon(name, contents),
    MarkdownRenderer: { render: async (_app, markdown, element) => { element.textContent = markdown; } },
    getLanguage: () => "en", normalizePath: (value) => value.replace(/\\/g, "/"),
    requestUrl: async () => { throw new Error("G4 renderer host rejects network requests"); },
  };
  // Resolve a persisted caret against the rendered text, including split nodes.
  // A paragraph may span multiple spreads and its heading may be off screen.
  window.__g4RangeAt = (paragraph, target) => {
    const text = paragraph.textContent;
    let start = text.indexOf(target);
    if (start < 0 || text.indexOf(target, start + 1) >= 0) return null;
    const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (start >= node.length) { start -= node.length; continue; }
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, Math.min(node.length, start + (/^G4_RENDERER_PARAGRAPH_\d{3}$/.test(target) ? target.length : 1)));
      return range;
    }
    return null;
  };
  const host = {
    sdk, app, vault, workspace, platform, externals, bridgedExternals, rejectedExternals,
    back: () => modalStack.at(-1).onHistoryBack(),
    notices: [], bootStatus: "pending", plugin: null,
    async start(PluginClass) {
      if (typeof PluginClass !== "function") throw new Error("Production CommonJS wrapper did not expose Plugin");
      // Start with a paired, empty workspace. Unconfigured Vaults deliberately
      // need an explicit user action and are exercised by separate startup tests.
      const root = "ob-ebook", workspaceId = "g4-renderer-workspace";
      vault.configDir = ".fixture-config";
      vault.getRoot = () => ({ path: "", children: [...vault.nodes.values()].filter(node => !node.path.includes("/")) });
      app.fileManager = { promptForDeletion: () => { throw new Error("This smoke test must not delete any files"); } };
      for (const dir of ["library", "notes", "workspace/books", "workspace/states"]) await vault.createFolder(`${root}/${dir}`);
      await vault.create(`${root}/workspace/workspace.json`, JSON.stringify({ kind: "ob-ebook-workspace", dataModel: "ob-ebook-v3",
        schemaVersion: 2, bookNoteOwnership: "paired-v1", workspaceId, createdAt: "2026-11-11T00:00:00.000Z" }));
      app.persisted.v3WorkspaceBinding = { version: 2, root, workspaceId };
      const plugin = new PluginClass(app, { ...pluginManifest, dir: pluginDirectory });
      this.plugin = plugin;
      app.plugins = { plugins: { [pluginManifest.id]: plugin } };
      plugin.load();
      await plugin.loadReady;
      await workspace.layoutReady();
      await plugin._v3Startup;
      if (plugin._v3RuntimeState?.enabled !== true) throw new Error(`G4 V3 runtime did not enable: ${JSON.stringify(plugin._v3RuntimeState)}`);
      if (plugin.extensionOwner !== "ob-ebook-reader") throw new Error("Missing production EPUB association");
      const command = plugin.commands.get("open-library");
      if (!command) throw new Error("Production open-library command was not registered");
      await command.callback();
      await new Promise((resolve) => window.requestAnimationFrame(() => resolve()));
      this.bootStatus = "ready";
    },
    summary() {
      const plugin = this.plugin;
      const readers = [...workspace.getLeavesOfType("ob-ebook-reader").map((leaf) => leaf.view), plugin?._openReaderModal].filter(Boolean);
      const library = workspace.getLeavesOfType("ob-ebook-library").at(-1)?.view;
      return {
        mode: mobile ? "mobile-container" : "desktop",
        platform: { isMobile: platform.isMobile, isDesktop: platform.isDesktop, appHasIsMobile: Object.hasOwn(app, "isMobile") },
        bootStatus: this.bootStatus,
        runtimeState: plugin?._v3RuntimeState?.enabled ?? null,
        externalResolution: { requested: externals.slice(), bridged: bridgedExternals.slice(), rejected: rejectedExternals.slice() },
        registeredViewTypes: [...workspace.factories.keys()],
        libraryState: library?._g2LibraryState ?? null,
        readerCount: readers.length,
        readers: readers.map((reader) => ({ bookId: reader._v3BookId, bookTitle: reader._v3BookTitle,
          currentSpread: reader.pager?.spread ?? null, totalSpreads: reader.pager?.total ?? null,
          builtWidth: reader.pager?.builtWidth ?? null, sessionBookId: reader._v3Session?.currentBookId ?? null,
          areaConnected: !!reader.areaEl?.isConnected, areaRect: reader.areaEl?.getBoundingClientRect?.().toJSON?.() ?? null,
          status: { key: reader._v3StatusKey ?? null, hidden: reader._v3Status?.hidden ?? null },
          bodyText: reader.areaEl?.innerText?.slice(0, 600) ?? "" })),
        vault: vault.summary(),
        modalCount: modalStack.length,
        notices: this.notices.slice(),
      };
    },
  };
  window.__g4Host = host;
  window.addEventListener("unhandledrejection", (event) => {
    (window.__g4UnhandledErrors ||= []).push({ type: "unhandledrejection", message: String(event.reason?.stack || event.reason) });
  });
  window.addEventListener("error", (event) => {
    (window.__g4UnhandledErrors ||= []).push({ type: "error", message: String(event.error?.stack || event.message) });
  });
  return host;
}

function shellStyles() {
  return `
    :root { color-scheme: light; }
    html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; }
    body { background: #f2f3f5; color: #222; font-family: system-ui, sans-serif; }
    #g4-app { width: 100vw; height: 100vh; height: 100dvh; overflow: hidden; position: relative; }
    #g4-workspace { width: 100%; height: 100%; position: relative; overflow: hidden; }
    .workspace-leaf { position: absolute; inset: 0; min-width: 0; min-height: 0; overflow: hidden; }
    .view-content { width: 100%; height: 100%; min-width: 0; min-height: 0; overflow: hidden; }
    .modal-container { position: fixed; inset: 0; z-index: 100; display: flex; align-items: center; justify-content: center; padding: 24px; box-sizing: border-box; background: rgba(0,0,0,.45); }
    .modal { width: min(920px, 100%); height: min(760px, 100%); min-width: 0; min-height: 0; overflow: hidden; position: relative; background: #fff; }
    .modal-content { width: 100%; height: 100%; min-height: 0; overflow: hidden; box-sizing: border-box; }
    body.is-mobile { --safe-area-inset-top:47px; --safe-area-inset-bottom:24px; }
    body[data-g4-reader-host-layout="header-and-margin"] .modal > .modal-header { height:48px; padding-top:12px; }
    body[data-g4-reader-host-layout="header-and-margin"] .modal > .modal-content {
      margin:18px 12px; height:calc(100% - 48px); min-height:80px; max-height:75%; border:2px solid;
    }
    #g4-ribbon { position: absolute; left: -10000px; top: 0; }
  `;
}

async function readBoundInput(value, label) {
  if (!value || !path.isAbsolute(value) || path.resolve(value) !== value) {
    throw new Error(`${label} must be an absolute canonical path`);
  }
  const stat = await lstat(value);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${label} must point to a regular non-symlink file`);
  if (await realpath(value) !== value) throw new Error(`${label} path cannot traverse symlinks`);
  return { role: label, path: value, bytes: await readFile(value) };
}

async function requireInputFile(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be set to an absolute canonical path`);
  return readBoundInput(value, name);
}

async function createRunBinding() {
  const main = await requireInputFile(artifactEnv.main);
  const styles = await requireInputFile(artifactEnv.styles);
  const installDir = path.dirname(main.path);
  if (styles.path !== path.join(installDir, "styles.css")) {
    throw new Error(`${artifactEnv.styles} must select the styles.css sibling of ${artifactEnv.main}`);
  }
  const manifest = await readBoundInput(path.join(installDir, "manifest.json"), "plugin-manifest");
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const mainText = decoder.decode(main.bytes);
  const manifestText = decoder.decode(manifest.bytes);
  const buildTag = verifyBuildTag(mainText, manifest.bytes, styles.bytes);
  const { inputsSha256 } = verifyBuildInputReceipt(mainText, manifest.bytes, styles.bytes, { required: true });
  const pluginManifest = JSON.parse(manifestText);
  if (pluginManifest?.id !== "glosstrail") throw new Error("Renderer smoke requires the GlossTrail plugin manifest");
  const testInputs = await Promise.all([
    readBoundInput(harnessPath, "renderer-harness"),
    readBoundInput(path.join(repoRoot, "tests/fixtures/F1-MixedText.epub"), "f1-epub"),
    readBoundInput(path.join(repoRoot, "tests/fixtures/F2-Images.epub"), "f2-epub"),
    readBoundInput(path.join(repoRoot, "tests/renderer/renderer-assertions.mjs"), "renderer-assertions"),
    readBoundInput(path.join(repoRoot, "tests/helpers/obsidian-icons.ts"), "sdk-icon-fixture"),
    readBoundInput(path.join(repoRoot, "scripts/package-identity.mjs"), "package-identity"),
    readBoundInput(path.join(repoRoot, "package.json"), "package-manifest"),
    readBoundInput(path.join(repoRoot, "package-lock.json"), "dependency-lockfile"),
  ]);
  const iconFixture = testInputs.find((input) => input.role === "sdk-icon-fixture");
  const { code: sdkIcons } = await transform(iconFixture.bytes.toString("utf8"), {
    loader: "ts", format: "iife", globalName: "__g4SdkIcons", target: "es2020",
  });
  const evidence = process.env[artifactEnv.evidence];
  if (!evidence || !path.isAbsolute(evidence) || path.resolve(evidence) !== evidence) {
    throw new Error(`${artifactEnv.evidence} must be set to an absolute canonical new directory`);
  }
  if (await realpath(path.dirname(evidence)) !== path.dirname(evidence)) {
    throw new Error(`${artifactEnv.evidence} parent must be real and cannot traverse symlinks`);
  }
  await mkdir(evidence, { mode: 0o700 });
  await mkdir(path.join(evidence, "cases"), { mode: 0o700 });
  const artifacts = [main, manifest, styles].map(({ path: filePath, bytes }) => ({
    path: filePath, bytes: bytes.byteLength, sha256: sha256(bytes),
  }));
  const testInputBindings = testInputs.map(({ role, path: filePath, bytes }) => ({
    role, path: filePath, bytes: bytes.byteLength, sha256: sha256(bytes),
  }));
  const testFixtureBytes = await makeEpub();
  const inputBinding = {
    mode: "production-artifact-renderer-fake-sdk-vault",
    nativeObsidian: false,
    buildTag,
    buildInputsSha256: inputsSha256,
    artifacts,
    testInputs: testInputBindings,
    testFixture: { name: "g4-renderer-smoke.epub", bytes: testFixtureBytes.byteLength, sha256: sha256(testFixtureBytes) },
    sdkIconFixture: { sourceSha256: sha256(iconFixture.bytes), compiledSha256: sha256(Buffer.from(sdkIcons)) },
    playwrightCore: "1.57.0",
    browser: "Chromium via Playwright",
    sandbox: { enabled: process.env.G4_RENDERER_ALLOW_NO_SANDBOX !== "1", explicitNoSandboxOptIn: process.env.G4_RENDERER_ALLOW_NO_SANDBOX === "1" },
    privateRuntimeLibraryRoot: process.env.G4_RENDERER_PRIVATE_LIB_ROOT || null,
  };
  return {
    evidence, mainText, manifestText, pluginManifest, styles, testFixtureBytes, sdkIcons, inputBinding,
    f1: testInputs.find(input => input.role === "f1-epub").bytes,
    f2: testInputs.find(input => input.role === "f2-epub").bytes,
    inputBindingSha256: sha256(Buffer.from(JSON.stringify(inputBinding))),
    startedAt: new Date().toISOString(),
  };
}

async function makeEpub() {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file("META-INF/container.xml", '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  zip.file("OPS/content.opf", '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">g4-renderer-smoke</dc:identifier><dc:title>G4 Renderer Smoke Book</dc:title><dc:creator>Renderer Fixture</dc:creator><dc:language>en</dc:language><meta property="dcterms:modified">2026-10-14T00:00:00Z</meta></metadata><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>');
  const paragraphs = Array.from({ length: 72 }, (_, index) => {
    const marker = `G4_RENDERER_PARAGRAPH_${String(index + 1).padStart(3, "0")}`;
    // An exact reload needs a unique two-sided context. Keep the dense flow
    // and paragraph count while making every individual sentence distinct.
    const text = Array.from({ length: index === 0 ? 7 : 5 }, (_, sentence) => {
      const id = String(index + 1).padStart(3, "0") + "." + sentence;
      return `Passage ${id} uses real EPUB content for page layout and geometry checks in the reader. `;
    }).join("");
    return `<p><strong>${marker}</strong> ${text}</p>`;
  }).join("");
  zip.file("OPS/chapter.xhtml", `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>G4 Renderer Smoke Book</title></head><body><h1>Renderer fixture</h1>${paragraphs}</body></html>`);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

async function startHostServer(mainText, manifestText, stylesBytes, sdkIcons) {
  const requests = [];
  const bootstrapText = `(${rendererHostBootstrap.toString()})`;
  // Preserve JSON parsing semantics and keep manifest text inside the script element.
  const manifestLiteral = JSON.stringify(manifestText).replaceAll("<", "\\u003c");
  const server = createServer((request, response) => {
    const url = new URL(request.url || "/", "http://127.0.0.1");
    requests.push({ method: request.method, path: url.pathname, host: request.headers.host || "" });
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { "content-type": "text/plain" }); response.end("Method not allowed"); return;
    }
    if (url.pathname === "/") {
      const mobile = url.searchParams.get("mode") === "mobile-container";
      const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><link rel="stylesheet" href="/styles.css"><style>${shellStyles()}</style></head><body><div id="g4-app"><div id="g4-workspace"></div></div><div id="g4-ribbon"></div><script src="/sdk-icons.js"></script><script>window.__g4IsElementPaintVisible = (${isElementPaintVisible.toString()}); window.__g4Bootstrap = ${bootstrapText}; window.__g4Bootstrap(${mobile}, JSON.parse(${manifestLiteral}));</script><script src="/production-main.js"></script><script>window.__g4StartPromise = window.__g4Host.start(window.__g4PluginClass);</script></body></html>`;
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); response.end(html); return;
    }
    if (url.pathname === "/styles.css") {
      response.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" }); response.end(stylesBytes); return;
    }
    if (url.pathname === "/sdk-icons.js") {
      response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" }); response.end(sdkIcons); return;
    }
    if (url.pathname === "/production-main.js") {
      const wrapper = `(function(){\nconst module = { exports: {} };\nconst exports = module.exports;\nconst require = (name) => { window.__g4Host.externals.push(name); if (name === "obsidian") { window.__g4Host.bridgedExternals.push(name); return window.__g4Host.sdk; } window.__g4Host.rejectedExternals.push(name); throw new Error("Rejected non-Obsidian production external: " + name); };\n(function(require, module, exports) {\n${mainText}\n})(require, module, exports);\nwindow.__g4PluginClass = module.exports.default;\n})();`;
      response.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" }); response.end(wrapper); return;
    }
    response.writeHead(404, { "content-type": "text/plain" }); response.end("Not found");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Renderer host did not bind an ephemeral TCP port");
  return { server, origin: `http://127.0.0.1:${address.port}`, requests };
}

function pluginSnapshot(page) {
  return page.evaluate(() => window.__g4Host?.summary?.() || { bootStatus: "not-started" });
}

async function waitForReader(page, content = { selector: ".obe-flow p strong", marker: "G4_RENDERER_PARAGRAPH_" }) {
  await page.waitForFunction(() => {
    const host = window.__g4Host;
    if (!host || host.bootStatus !== "ready") return false;
    const reader = host.platform.isMobile ? host.plugin?._openReaderModal
      : host.workspace.getLeavesOfType("ob-ebook-reader").at(-1)?.view;
    return !!reader?.areaEl?.isConnected && !!reader.areaEl.querySelector(".obe-flow");
  }, null, { timeout: 30000 });
  await page.waitForFunction(({ selector, marker }) => {
    const host = window.__g4Host;
    const reader = host.platform.isMobile ? host.plugin?._openReaderModal
      : host.workspace.getLeavesOfType("ob-ebook-reader").at(-1)?.view;
    return !!reader?._v3LayoutReady && reader._v3Session?.currentBookId === reader._v3BookId
      && reader.areaEl?.querySelector(selector)?.textContent?.includes(marker)
      && reader._v3ActionsEnabled === true;
  }, content, { timeout: 30000 });
  const layout = await page.evaluate(async () => {
    const host = window.__g4Host;
    const reader = host.platform.isMobile ? host.plugin._openReaderModal
      : host.workspace.getLeavesOfType("ob-ebook-reader").at(-1)?.view;
    const ready = await reader._v3LayoutReady;
    return { bookId: reader._v3BookId, sessionBookId: reader._v3Session?.currentBookId,
      layoutBookId: ready?.bookId ?? null, layoutSessionMatches: ready?.session === reader._v3Session };
  });
  assert.ok(layout.bookId && layout.sessionBookId === layout.bookId && layout.layoutBookId === layout.bookId
    && layout.layoutSessionMatches, `Reader Session layout readiness did not settle: ${JSON.stringify(layout)}`);
  await page.waitForFunction(() => {
    const host = window.__g4Host;
    const reader = host.platform.isMobile ? host.plugin?._openReaderModal
      : host.workspace.getLeavesOfType("ob-ebook-reader").at(-1)?.view;
    const area = reader?.areaEl;
    const openingStatusVisible = reader?._v3StatusKey === "Opening book…" && reader._v3Status
      && !reader._v3Status.hidden && getComputedStyle(reader._v3Status).display !== "none";
    return !!area?.isConnected && !area.classList.contains("obe-booting")
      && !area.querySelector(".obe-loading") && !area.querySelector('[aria-busy="true"]')
      && !reader._v3Overlay?.classList.contains("obe-overlay-on") && !openingStatusVisible;
  }, null, { timeout: 10000 });
}

async function geometryFor(page, marker) {
  return page.evaluate((targetMarker) => {
    const host = window.__g4Host;
    const reader = host.platform.isMobile ? host.plugin?._openReaderModal
      : host.workspace.getLeavesOfType("ob-ebook-reader").at(-1)?.view;
    if (!reader?.areaEl) return null;
    const area = reader.areaEl;
    const areaRect = area.getBoundingClientRect();
    const text = [...area.querySelectorAll("p")].find((paragraph) => paragraph.textContent.includes(targetMarker));
    if (!text) return { missingText: true, areaRect: areaRect.toJSON() };
    const range = window.__g4RangeAt(text, targetMarker);
    if (!range) return { missingText: true, areaRect: areaRect.toJSON() };
    const rangeRect = range.getBoundingClientRect();
    const clientRects = [...range.getClientRects()].map((rect) => rect.toJSON());
    const left = Math.max(0, areaRect.left);
    const right = Math.min(window.innerWidth, areaRect.right);
    const top = Math.max(0, areaRect.top);
    const bottom = Math.min(window.innerHeight, areaRect.bottom);
    const intersects = right > left && bottom > top && clientRects.some((rect) => rect.width > 0 && rect.height > 0
      && rect.right > left && rect.left < right && rect.bottom > top && rect.top < bottom);
    const visible = window.__g4IsElementPaintVisible(range.startContainer.parentElement);
    return {
      areaRect: areaRect.toJSON(), rangeRect: rangeRect.toJSON(), clientRects,
      intersects, visible, marker: text.querySelector("strong")?.textContent || "",
      spread: reader.pager?.spread ?? null, total: reader.pager?.total ?? null,
      builtWidth: reader.pager?.builtWidth ?? null,
    };
  }, marker);
}

async function waitForTargetVisible(page, marker, timeout = 12000) {
  await page.waitForFunction((targetMarker) => {
    const host = window.__g4Host;
    const reader = host.platform.isMobile ? host.plugin?._openReaderModal
      : host.workspace.getLeavesOfType("ob-ebook-reader").at(-1)?.view;
    const area = reader?.areaEl;
    if (!area) return false;
    const areaRect = area.getBoundingClientRect();
    const paragraph = [...area.querySelectorAll("p")].find((item) => item.textContent.includes(targetMarker));
    const range = paragraph && window.__g4RangeAt(paragraph, targetMarker);
    if (!range || !window.__g4IsElementPaintVisible(range.startContainer.parentElement)) return false;
    const left = Math.max(0, areaRect.left);
    const right = Math.min(window.innerWidth, areaRect.right);
    const top = Math.max(0, areaRect.top);
    const bottom = Math.min(window.innerHeight, areaRect.bottom);
    return right > left && bottom > top && [...range.getClientRects()].some((rect) => rect.width > 0 && rect.height > 0
      && rect.right > left && rect.left < right && rect.bottom > top && rect.top < bottom);
  }, marker, { timeout });
  return geometryFor(page, marker);
}

async function waitForReaderIdle(page, { reflow = false } = {}) {
  await page.waitForFunction((requireReflowSettlement) => {
    const host = window.__g4Host;
    const reader = host.platform.isMobile ? host.plugin?._openReaderModal
      : host.workspace.getLeavesOfType("ob-ebook-reader").at(-1)?.view;
    const area = reader?.areaEl;
    if (!area?.isConnected) return false;
    const statusVisible = reader._v3Status && !reader._v3Status.hidden
      && getComputedStyle(reader._v3Status).display !== "none";
    const statusText = String(reader._v3Status?.textContent || "").trim();
    const openingStatus = statusVisible && reader._v3StatusKey === "Opening book…";
    const failureStatus = statusVisible && /could not|failed|draft retained|unavailable/i.test(statusText);
    const busy = area.classList.contains("obe-booting") || !!area.querySelector(".obe-loading,[aria-busy=\"true\"]")
      || !!reader._v3Overlay?.classList.contains("obe-overlay-on") || openingStatus || failureStatus;
    const turning = area.querySelector(".obe-flow")?.getAnimations().some((animation) =>
      animation.playState === "running" || animation.pending);
    if (busy || turning || reader._v3Closing || reader._v3LayoutInProgress) return false;
    if (!requireReflowSettlement) return true;
    return !reader._resizeTimer && !reader._resizeRelayoutRequest
      && !reader.contentEl.classList.contains("obe-relayouting")
      && reader.pager?.builtWidth > 0 && reader.pager.builtWidth === area.clientWidth;
  }, reflow, { timeout: 20000 });
}

async function vaultByteFingerprint(page) {
  const files = await page.evaluate(() => [...window.__g4Host.vault.bytes]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([filePath, bytes]) => [filePath, Array.from(bytes)]));
  return files.map(([filePath, bytes]) => ({ path: filePath, bytes: bytes.length, sha256: sha256(Buffer.from(bytes)) }));
}

async function stageAndCreateProductHighlight(page, marker, mobile) {
  const selection = await page.evaluate((targetMarker) => {
    const flow = document.querySelector(".obe-flow");
    const paragraph = [...(flow?.querySelectorAll("p") || [])].find((item) => item.textContent.includes(targetMarker));
    const text = paragraph?.querySelector("strong");
    if (!text) return null;
    const range = document.createRange();
    range.selectNodeContents(text);
    const selected = window.getSelection();
    selected.removeAllRanges();
    selected.addRange(range);
    return { text: selected.toString(), rect: range.getBoundingClientRect().toJSON() };
  }, marker);
  assert.equal(selection?.text, marker, `a real browser Range must stage only the visible marker: ${JSON.stringify(selection)}`);

  await page.waitForFunction(() => !!document.querySelector(".obe-hl-popup-on"), null, { timeout: 12000 });
  if (mobile) {
    const highlightButton = page.locator(".obe-hl-popup-on").getByRole("menuitem", { name: "Highlight", exact: true });
    await highlightButton.tap();
  } else {
    const highlightSwatch = page.locator(".obe-hl-popup-on .obe-hl-sw[aria-label]").first();
    await highlightSwatch.click();
  }
  await page.waitForFunction((targetMarker) => [...document.querySelectorAll(
    ".obe-flow span.obe-hl[role=button][data-obe-v3-highlight][data-hl-id]")].some((mark) =>
      mark.textContent.includes(targetMarker) && mark.getAttribute("data-obe-v3-highlight") === mark.getAttribute("data-hl-id")),
  marker, { timeout: 20000 });
  await waitForReaderIdle(page);
  const highlight = await page.evaluate((targetMarker) => {
    const mark = [...document.querySelectorAll(".obe-flow span.obe-hl[role=button][data-obe-v3-highlight]")]
      .find((item) => item.textContent.includes(targetMarker));
    return mark ? { id: mark.getAttribute("data-obe-v3-highlight"), text: mark.textContent,
      role: mark.getAttribute("role"), legacyId: mark.getAttribute("data-hl-id") } : null;
  }, marker);
  assert.ok(highlight?.id && highlight.id === highlight.legacyId && highlight.role === "button",
    `the normal product selection action must paint an interactive stored highlight: ${JSON.stringify(highlight)}`);
  return highlight;
}

async function visibleHighlightPoint(page, annotationId) {
  const geometry = await page.evaluate((id) => {
    const area = document.querySelector(".obe-area");
    const mark = [...(area?.querySelectorAll(".obe-flow span.obe-hl[data-obe-v3-highlight]") || [])]
      .find((item) => item.getAttribute("data-obe-v3-highlight") === id);
    if (!area || !mark) return null;
    const areaRect = area.getBoundingClientRect();
    const rect = [...mark.getClientRects()].map((item) => item.toJSON()).find((item) => item.width > 0 && item.height > 0
      && item.right > Math.max(0, areaRect.left) && item.left < Math.min(innerWidth, areaRect.right)
      && item.bottom > Math.max(0, areaRect.top) && item.top < Math.min(innerHeight, areaRect.bottom));
    if (!rect) return { visible: false, area: areaRect.toJSON() };
    const left = Math.max(0, areaRect.left, rect.left), right = Math.min(innerWidth, areaRect.right, rect.right);
    const top = Math.max(0, areaRect.top, rect.top), bottom = Math.min(innerHeight, areaRect.bottom, rect.bottom);
    return { visible: window.__g4IsElementPaintVisible(mark), rect, area: areaRect.toJSON(),
      point: { x: (left + right) / 2, y: (top + bottom) / 2 } };
  }, annotationId);
  assert.ok(geometry?.visible && geometry.point?.x > 0 && geometry.point?.y > 0,
    `touch input must target a paint-visible fragment of the actual highlight: ${JSON.stringify(geometry)}`);
  return geometry;
}

async function dispatchRealTouchSwipe(page, point, deltaX) {
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ id: 1, x: point.x, y: point.y }] });
    await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ id: 1, x: point.x + deltaX, y: point.y }] });
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally { await session.detach(); }
}

async function readerNavigation(page) {
  return page.evaluate(() => {
    const host = window.__g4Host;
    const reader = host.platform.isMobile ? host.plugin?._openReaderModal
      : host.workspace.getLeavesOfType("ob-ebook-reader").at(-1)?.view;
    return { spread: reader?.pager?.spread ?? null, total: reader?.pager?.total ?? null,
      location: document.querySelector(".obe-loc")?.textContent || "" };
  });
}

async function exerciseHighlightQuoteInteractions(page, marker, mobile) {
  await awaitPositionSaves(page);
  const highlight = await stageAndCreateProductHighlight(page, marker, mobile);
  let beforeSwipe = await readerNavigation(page);
  let swipe = null;
  if (mobile) {
    assert.ok(beforeSwipe.spread > 0 && beforeSwipe.spread < beforeSwipe.total - 1,
      `the visible highlight must have a neighboring spread in both directions: ${JSON.stringify(beforeSwipe)}`);
    const geometry = await visibleHighlightPoint(page, highlight.id);
    const deltaX = geometry.point.x > 110 ? -100 : 100;
    await dispatchRealTouchSwipe(page, geometry.point, deltaX);
    await page.waitForFunction((previous) => document.querySelector(".obe-loc")?.textContent !== previous.location,
      beforeSwipe, { timeout: 10000 });
    await waitForReaderIdle(page);
    await awaitPositionSaves(page);
    const afterSwipe = await readerNavigation(page);
    assert.equal(afterSwipe.spread, beforeSwipe.spread + (deltaX < 0 ? 1 : -1),
      "a real touch swipe beginning inside the highlight must turn exactly one adjacent spread");
    assert.equal(await page.locator(".obe-hl-popup-on,.menu").count(), 0,
      "settled horizontal highlight input must not leave a ghost-click control layer or SDK menu");

    const body = await page.locator(".obe-area").boundingBox();
    assert.ok(body?.width > 0 && body.height > 0, "return swipe must use the real reader viewport");
    await dispatchRealTouchSwipe(page, { x: body.x + body.width / 2, y: body.y + body.height / 2 }, -deltaX);
    await page.waitForFunction((previous) => document.querySelector(".obe-loc")?.textContent !== previous.location,
      afterSwipe, { timeout: 10000 });
    await waitForReaderIdle(page);
    await awaitPositionSaves(page);
    const returned = await waitForTargetVisible(page, marker);
    assert.equal(returned.spread, beforeSwipe.spread, "the opposite real touch swipe must return to the highlighted spread");
    swipe = { point: geometry.point, deltaX, before: beforeSwipe, after: afterSwipe, returned };
    beforeSwipe = await readerNavigation(page);
  }

  await awaitPositionSaves(page);
  const protectedBefore = await vaultByteFingerprint(page);
  const bookId = await page.evaluate(() => {
    const host = window.__g4Host;
    return (host.platform.isMobile ? host.plugin?._openReaderModal
      : host.workspace.getLeavesOfType("ob-ebook-reader").at(-1)?.view)?._v3BookId;
  });
  const readingStateBefore = await readPersistedReadingState(page, bookId);
  const point = await visibleHighlightPoint(page, highlight.id);
  if (mobile) await page.touchscreen.tap(point.point.x, point.point.y);
  else await page.locator(`[data-obe-v3-highlight="${highlight.id}"]`).click();
  await page.waitForFunction(() => !!document.querySelector(".obe-hl-popup-on"), null, { timeout: 12000 });
  const afterTap = await readerNavigation(page);
  assert.equal(afterTap.spread, beforeSwipe.spread, "a short real highlight tap/click must open controls without turning the page");
  assert.equal(afterTap.location, beforeSwipe.location);
  assert.deepEqual(await vaultByteFingerprint(page), protectedBefore, "opening highlight controls must not mutate Vault bytes");
  assert.deepEqual(await readPersistedReadingState(page, bookId), readingStateBefore,
    "opening highlight controls must preserve exact ReadingState bytes");

  const copiedNotice = "Quote copied for notes";
  const copyNoticeCount = await page.evaluate((message) => window.__g4Host.notices.filter((notice) => notice === message).length, copiedNotice);
  if (mobile) {
    const more = page.locator(".obe-hl-mobile-panel-root").getByRole("menuitem", { name: "More", exact: true });
    await more.tap();
    const copy = page.locator(".obe-hl-mobile-panel-more").getByRole("menuitem", { name: "Copy as quote", exact: true });
    await copy.tap();
  } else {
    await page.locator(".obe-hl-popup .obe-hl-menu").click();
    const copy = page.locator("body > .menu").getByRole("button", { name: "Copy as quote", exact: true });
    await copy.click();
  }
  const identity = await page.evaluate((id) => {
    const host = window.__g4Host;
    const reader = host.platform.isMobile ? host.plugin?._openReaderModal
      : host.workspace.getLeavesOfType("ob-ebook-reader").at(-1)?.view;
    return { workspaceId: reader?.plugin?._v3WorkspaceId, bookId: reader?._v3BookId, annotationId: id };
  }, highlight.id);
  assert.ok(identity.workspaceId && identity.bookId && identity.annotationId,
    `the saved highlight must have a same-workspace return identity: ${JSON.stringify(identity)}`);
  const returnUri = `obsidian://ob-ebook-open?workspace=${encodeURIComponent(identity.workspaceId)}`
    + `&book=${encodeURIComponent(identity.bookId)}&annotation=${encodeURIComponent(identity.annotationId)}`;
  // Underscores remain literal Markdown text; this EPUB has no navigation document.
  const quotedMarker = marker.replace(/_/g, "\\_");
  const expected = `> ${quotedMarker} [↩︎](${returnUri})\n\n— “G4 Renderer Smoke Book” · Renderer Fixture · Section 1 (no chapter title in this book)`;
  await page.waitForFunction(({ message, previousCount }) => window.__g4Host.notices.filter((notice) => notice === message).length > previousCount,
    { message: copiedNotice, previousCount: copyNoticeCount }, { timeout: 8000 });
  const clipboardText = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(clipboardText, expected, "the real quote menu must write complete default Markdown with fixture author, chapter, and annotation backlink");
  const notices = (await pluginSnapshot(page)).notices;
  assert.ok(notices.includes("Quote copied for notes"), `copy action must report success: ${JSON.stringify(notices)}`);
  if (!mobile) assert.equal(await page.locator(".menu").count(), 0, "SDK Menu must run its normal hide lifecycle after selection");
  else assert.equal(await page.locator(".obe-hl-popup-on").count(), 0, "mobile quote action must close its real control layer");
  assert.deepEqual(await vaultByteFingerprint(page), protectedBefore, "copying a quote must not mutate any Vault bytes");
  assert.deepEqual(await readPersistedReadingState(page, bookId), readingStateBefore,
    "copying a quote must preserve exact ReadingState bytes");
  return { highlightId: highlight.id, spread: afterTap.spread, swipe,
    readingStateSha256: readingStateBefore.sha256, vaultFiles: protectedBefore.length,
    clipboardSha256: sha256(Buffer.from(clipboardText)) };
}

async function awaitPositionSaves(page) {
  const settled = await page.evaluate(async () => {
    const host = window.__g4Host;
    const reader = host.platform.isMobile ? host.plugin?._openReaderModal
      : host.workspace.getLeavesOfType("ob-ebook-reader").at(-1)?.view;
    if (!reader?._v3PendingPositionSaves) return false;
    // Admission resolves before the buffered writer. Observe that writer's
    // natural completion without forcing a flush or changing product timing.
    await reader._v3PendingPositionSaves;
    const commits = [...(reader._v3BufferedPositionCommits || [])];
    if (commits.length) await Promise.all(commits);
    return reader._v3PositionAttempt?.outcome === "committed";
  });
  assert.equal(settled, true, "a real page-turn must schedule and settle a Reader position-save promise");
}

async function readPersistedReadingState(page, bookId) {
  const raw = await page.evaluate((id) => {
    const filePath = `ob-ebook/workspace/states/${id}.json`;
    const bytes = window.__g4Host.vault.bytes.get(filePath);
    return bytes ? { path: filePath, bytes: Array.from(bytes) } : null;
  }, bookId);
  assert.ok(raw?.bytes?.length, `persisted ReadingState bytes are missing for ${bookId}`);
  const bytes = Buffer.from(raw.bytes);
  return { path: raw.path, byteLength: bytes.byteLength, sha256: sha256(bytes), state: JSON.parse(bytes.toString("utf8")) };
}

async function assertLoadedUi(page, marker, { inViewport = false } = {}) {
  const state = await page.evaluate(() => {
    const host = window.__g4Host;
    const reader = host.platform.isMobile ? host.plugin?._openReaderModal
      : host.workspace.getLeavesOfType("ob-ebook-reader").at(-1)?.view;
    if (!reader) return { reader: null };
    const areaRect = reader.areaEl?.getBoundingClientRect();
    return {
      readerType: reader.getViewType?.() || "modal",
      title: reader._v3BookTitle || reader.titleEl?.textContent || "",
      toolbar: reader.contentEl.classList.contains("obe-reader-v2")
        && reader.contentEl.querySelectorAll(".obe-reader-ui-top,.obe-reader-ui-bottom").length === 2,
      areaCount: reader.contentEl.querySelectorAll(".obe-area").length,
      areaRect: areaRect?.toJSON?.() || null,
      areaVisible: window.__g4IsElementPaintVisible(reader.areaEl),
      bodyText: reader.areaEl?.innerText?.slice(0, 600) || "",
      sessionBookId: reader._v3Session?.currentBookId || null,
      bookId: reader._v3BookId || null,
      total: reader.pager?.total || 0,
      spread: reader.pager?.spread ?? null,
      builtWidth: reader.pager?.builtWidth ?? null,
      builtHeight: reader.pager?.builtHeight ?? null,
      clipHeight: reader.pager?.clip?.getBoundingClientRect().height ?? null,
      flowPaddingTop: reader.pager?.flow ? getComputedStyle(reader.pager.flow).paddingTop : null,
      flowPaddingBottom: reader.pager?.flow ? getComputedStyle(reader.pager.flow).paddingBottom : null,
      statusKey: reader._v3StatusKey || null,
      statusText: reader._v3Status?.textContent || "",
      openingStatusVisible: reader._v3StatusKey === "Opening book…" && !!reader._v3Status
        && !reader._v3Status.hidden && getComputedStyle(reader._v3Status).display !== "none",
      failureStatusVisible: !!reader._v3Status && !reader._v3Status.hidden
        && getComputedStyle(reader._v3Status).display !== "none"
        && /could not|failed|draft retained|unavailable/i.test(reader._v3Status.textContent || ""),
      booting: reader.areaEl?.classList.contains("obe-booting") || false,
      loading: !!reader.areaEl?.querySelector(".obe-loading"),
      overlayOn: !!reader._v3Overlay?.classList.contains("obe-overlay-on"),
      actionsEnabled: reader._v3ActionsEnabled === true,
      originalHostClass: reader.constructor?.name || "",
      mainStyleLoaded: [...document.styleSheets].some((sheet) => sheet.href?.endsWith("/styles.css")),
    };
  });
  assert.ok(state.readerType === "ob-ebook-reader" || state.readerType === "modal", `Original reader host is missing: ${JSON.stringify(state)}`);
  assert.equal(state.toolbar, true, "the original reader host must contain the shared floating chrome");
  assert.equal(state.areaCount, 1, "exactly one original reader area must be present");
  assert.equal(state.flowPaddingTop, "0px", "V3 must not spend its vertical inset twice");
  assert.equal(state.flowPaddingBottom, "0px", "V3 must not retain legacy bottom flow padding");
  assert.ok(state.builtHeight > 0 && Math.abs(state.builtHeight - state.clipHeight) <= 1,
    `the paginator height budget must match its actual clip: ${JSON.stringify(state)}`);
  assert.ok(state.areaVisible && state.areaRect?.width > 0 && state.areaRect?.height > 0, `original reader area must have real layout: ${JSON.stringify(state)}`);
  assert.ok(state.bodyText.includes(marker), `original EPUB body text must render: ${JSON.stringify(state)}`);
  assert.ok(state.total > 1, `fixture must paginate to more than one spread: ${JSON.stringify(state)}`);
  assert.equal(state.sessionBookId, state.bookId, "original Reader Session must own the imported book");
  assert.equal(state.actionsEnabled, true, "original reader actions must be ready");
  assert.equal(state.booting, false, "reader boot curtain must be removed after readiness");
  assert.equal(state.loading, false, "reader loading placeholder must be removed after readiness");
  assert.equal(state.overlayOn, false, "no persistent reader overlay may remain");
  assert.equal(state.openingStatusVisible, false, `reader must not remain in its opening state: ${JSON.stringify(state)}`);
  assert.equal(state.failureStatusVisible, false, `reader must not retain a failure status: ${JSON.stringify(state)}`);
  assert.equal(state.mainStyleLoaded, true, "the bound production stylesheet must be loaded in the browser context");
  const range = await geometryFor(page, marker);
  assert.ok(range?.rangeRect?.width > 0 && range?.rangeRect?.height > 0, `real Range geometry must be non-zero: ${JSON.stringify(range)}`);
  assert.equal(range.visible, true, `body text must be paint-visible through its ancestry: ${JSON.stringify(range)}`);
  if (inViewport) assert.equal(range.intersects, true, `initial body target must be in the visible viewport: ${JSON.stringify(range)}`);
  return { state, range };
}

async function assertHiddenBodyRejected(page, marker) {
  const style = await page.addStyleTag({ content: ".obe-flow { opacity: 0 !important; }" });
  let hidden;
  try {
    hidden = await geometryFor(page, marker);
    assert.ok(hidden.rangeRect.width > 0 && hidden.rangeRect.height > 0 && hidden.intersects,
      "negative visibility control must preserve real in-viewport layout");
    assert.equal(hidden.visible, false, "transparent body must not be classified as paint-visible");
    await assert.rejects(() => assertLoadedUi(page, marker, { inViewport: true }), /body text must be paint-visible/);
  } finally {
    await style.evaluate((element) => element.remove());
    await style.dispose();
  }
  await assertLoadedUi(page, marker, { inViewport: true });
  return { rejected: true, hiddenGeometry: hidden };
}

async function showReaderChrome(page) {
  await page.locator(".obe-reader-v2").focus();
  await page.keyboard.press("Tab");
}

async function closeReader(page, mobile, { forced = false } = {}) {
  if (forced) {
    await page.evaluate(async () => {
      const host = window.__g4Host;
      if (host.platform.isMobile) {
        const modal = host.plugin._openReaderModal;
        modal.close();
        await modal.closed;
      } else {
        await host.workspace.getLeavesOfType("ob-ebook-reader").at(-1).detach();
      }
    });
    return;
  }
  await showReaderChrome(page);
  if (mobile) {
    await page.evaluate(() => { window.__g4ClosingModal = window.__g4Host.plugin._openReaderModal; });
    await page.locator(".obe-reader-close-button").tap();
    await page.waitForFunction(() => window.__g4ClosingModal?._isOpen === false, null, { timeout: 15000 });
    await page.evaluate(async () => {
      await window.__g4ClosingModal.closed;
      delete window.__g4ClosingModal;
    });
  } else {
    await page.locator(".obe-reader-close-button").click();
    await page.waitForFunction(() => window.__g4Host.workspace.getLeavesOfType("ob-ebook-reader").length === 0,
      null, { timeout: 15000 });
  }
}

async function assertShellGeometry(page, marker, mobile, caseDir) {
  const snapshot = async () => ({
    geometry: await geometryFor(page, marker),
    layout: await page.evaluate(() => {
      const host = window.__g4Host;
      const reader = host.platform.isMobile ? host.plugin._openReaderModal
        : host.workspace.getLeavesOfType("ob-ebook-reader").at(-1).view;
      const flow = reader.pager.flow;
      const style = getComputedStyle(flow);
      const bytes = host.vault.bytes.get(`ob-ebook/workspace/states/${reader._v3BookId}.json`);
      return { clip: reader.pager.clip.getBoundingClientRect().toJSON(),
        columnWidth: style.columnWidth, columnGap: style.columnGap,
        total: reader.pager.total, spread: reader.pager.spread,
        builtWidth: reader.pager.builtWidth, builtHeight: reader.pager.builtHeight,
        positionBytes: bytes ? Array.from(bytes) : null };
    }),
  });
  const before = await snapshot();
  const controls = await page.evaluate(() => {
    const root = document.querySelector(".obe-reader-v2");
    const rect = (selector) => root.querySelector(selector).getBoundingClientRect().toJSON();
    const progress = root.querySelector(".obe-reader-percent-display");
    const range = document.createRange(); range.selectNodeContents(progress);
    const style = getComputedStyle(root);
    const topControls = [".obe-reader-close-button", "[data-obe-v3-return]"]
      .filter((selector) => root.querySelector(selector)).map((selector) => ({ selector, rect: rect(selector) }));
    return { area: rect(".obe-area"), title: rect(".obe-reader-title-slot"), root: root.getBoundingClientRect().toJSON(),
      modal: root.closest(".obe-v3-reader-modal")?.getBoundingClientRect().toJSON(),
      nativeHeaderDisplay: root.parentElement.querySelector(":scope > .modal-header")
        ? getComputedStyle(root.parentElement.querySelector(":scope > .modal-header")).display : null,
      progressText: range.getBoundingClientRect().toJSON(), topControls,
      position: rect(".obe-reader-position-button"), menu: rect(".obe-reader-menu-button"),
      edge: parseFloat(style.getPropertyValue("--obe-reader-control-edge")),
      hit: parseFloat(style.getPropertyValue("--obe-reader-control-size")),
      gap: parseFloat(style.getPropertyValue("--obe-reader-body-gap")) };
  });
  assert.equal(controls.edge + controls.hit + controls.gap, 52, "fixed body budget must include the complete controls and gap");
  for (const control of controls.topControls) {
    assert.ok(control.rect.height >= 44 && control.rect.width >= 44, `${control.selector} needs its complete hit target`);
    assert.ok(control.rect.bottom + controls.gap <= controls.area.top + 1, `${control.selector} must clear the body`);
  }
  for (const [name, rect] of [["menu", controls.menu], ["position", controls.position]]) {
    assert.ok(rect.height >= 44 && rect.width >= 44, `${name} needs its complete hit target`);
    assert.ok(rect.top - controls.gap >= controls.area.bottom - 1, `${name} must clear the body`);
  }
  const closeRect = controls.topControls.find((control) => control.selector === ".obe-reader-close-button").rect;
  assert.ok(Math.abs((controls.title.top + controls.title.bottom) / 2 - (closeRect.top + closeRect.bottom) / 2) <= 1,
    "top metadata must be centred beside the close control");
  assert.ok(Math.abs((controls.progressText.top + controls.progressText.bottom) / 2 - (controls.menu.top + controls.menu.bottom) / 2) <= 3,
    "page text must be centred beside the menu control");
  assert.ok(controls.title.bottom <= controls.area.top + 1, "top metadata must not overlap the body");
  assert.ok(controls.progressText.top >= controls.area.bottom - 1, "bottom metadata must not overlap the body");
  if (mobile) {
    assert.ok(controls.modal, "mobile geometry needs the owned modal scope");
    for (const edge of ["top", "right", "bottom", "left"]) {
      assert.ok(Math.abs(controls.root[edge] - controls.modal[edge]) <= 1, `reader root ${edge} must match its modal`);
    }
    assert.equal(controls.nativeHeaderDisplay, "none", "the reader must remove its empty native header from layout");
    await page.evaluate(() => { document.body.dataset.g4ReaderHostLayout = "header-and-margin"; });
    assert.deepEqual(await snapshot(), before, "native header and content margin rules must not displace or repaginate the owned root");
    await page.evaluate(() => { delete document.body.dataset.g4ReaderHostLayout; });
    assert.deepEqual(await snapshot(), before, "returning to the full-bleed fixture must not change the reading area");
  }
  assert.ok(controls.position.width >= 44 && controls.position.height >= 44, "central control needs a full hit target");
  assert.ok(controls.position.right < controls.menu.left, "central page hit target must not overlap the menu");
  assert.match(await page.locator(".obe-reader-percent-display").innerText(), /^\d+ \/ \d+$/);
  await page.screenshot({ path: path.join(caseDir, "shell-chrome.png") });
  const area = page.locator(".obe-area");
  const size = await area.boundingBox();
  assert.ok(size, "reader area must have a real hit target");
  const position = { x: size.width / 2, y: size.height / 2 };
  if (mobile) await area.tap({ position });
  else await area.click({ position });
  assert.equal(await page.locator('[data-obe-chrome="hidden"]').count(), 1, "center tap must hide ordinary chrome");
  assert.match(await page.locator(".obe-reader-page-display").innerText(), /^\d+$/);
  assert.equal(await page.locator(".obe-reader-position-button").isEnabled(), false);
  const immersive = await page.evaluate(() => {
    const root = document.querySelector(".obe-reader-v2");
    const range = document.createRange(); range.selectNodeContents(root.querySelector(".obe-reader-page-display"));
    return { title: root.querySelector(".obe-reader-title-slot").getBoundingClientRect().toJSON(),
      pageText: range.getBoundingClientRect().toJSON() };
  });
  assert.ok(immersive.title.bottom <= controls.area.top + 1, "immersive title must not cover the first body line");
  assert.ok(immersive.pageText.top >= controls.area.bottom - 1, "immersive page number must not cover the last body line");
  assert.deepEqual(await snapshot(), before, "hiding chrome must preserve real geometry and position bytes");
  await page.screenshot({ path: path.join(caseDir, "shell-immersive.png") });
  await showReaderChrome(page);
  const menu = page.locator(".obe-reader-menu-button");
  if (mobile) await menu.tap();
  else await menu.click();
  assert.deepEqual(await snapshot(), before, "menu must overlay rather than resize the reading area");
  await page.screenshot({ path: path.join(caseDir, "shell-menu.png") });
  const toc = page.getByRole("menuitem", { name: "Table of contents", exact: true });
  if (mobile) await toc.tap();
  else await toc.click();
  assert.deepEqual(await snapshot(), before, "panel must preserve columns, line rectangles and state bytes");
  await page.screenshot({ path: path.join(caseDir, "shell-toc.png") });
  const close = page.getByRole("button", { name: "Close panel", exact: true });
  if (mobile) await close.tap();
  else await close.click();
  assert.deepEqual(await snapshot(), before, "closing the panel must not repaginate or save a new position");
  return { before, after: await snapshot(), controls, screenshots: ["shell-chrome.png", "shell-immersive.png", "shell-menu.png", "shell-toc.png"] };
}

async function turnUntilTargetVisible(page, firstMarker, targetMarker, mobile) {
  const first = await geometryFor(page, firstMarker);
  assert.ok(first?.rangeRect?.width > 0 && first?.rangeRect?.height > 0 && first.visible && first.intersects,
    `initial body Range must be paint-visible in the viewport: ${JSON.stringify(first)}`);
  const beforeLocation = await page.locator(".obe-loc").innerText();
  let currentLocation = beforeLocation;
  let target = await geometryFor(page, targetMarker);
  let turns = 0;
  const remainingSpreads = first.total - first.spread - 1;
  assert.ok(Number.isInteger(remainingSpreads) && remainingSpreads > 0, "fixture must have a bounded non-first-page navigation path");
  while (!target?.intersects && turns < remainingSpreads) {
    const area = page.locator(".obe-area");
    const bounds = await area.boundingBox();
    assert.ok(bounds?.width > 44 && bounds?.height > 0, "page turns need an actual edge target");
    const position = { x: bounds.width - 2, y: bounds.height / 2 };
    if (mobile) await area.tap({ position });
    else await area.click({ position });
    turns++;
    await page.waitForFunction((location) => document.querySelector(".obe-loc")?.textContent !== location,
      currentLocation, { timeout: 8000 });
    currentLocation = await page.locator(".obe-loc").innerText();
    // Position labels change before the production transform transition finishes.
    await waitForReaderIdle(page);
    target = await geometryFor(page, targetMarker);
  }
  assert.ok(turns > 0, "at least one real page-turn control must be activated");
  assert.ok(target?.visible && target.intersects, `non-first-page target Range must be paint-visible in the actual reader viewport after page turns: ${JSON.stringify({ turns, target })}`);
  assert.notEqual(currentLocation, beforeLocation, "real page-turn must advance the reader location control");
  return { turns, beforeLocation, afterLocation: currentLocation, first, target };
}

async function importBookAndOpen(page, epubBytes, mobile) {
  const input = page.locator('.obe-lib-as-view input[type="file"][accept*=".epub"]');
  await input.setInputFiles({ name: "g4-renderer-smoke.epub", mimeType: "application/epub+zip", buffer: epubBytes });
  const home = page.locator('.obe-home-library-home-page button[data-action="library"]');
  if (await home.count()) {
    if (mobile) await home.tap();
    else await home.click();
  }
  const article = page.locator(".obe-home-library-library-page article[data-book-id]");
  await article.waitFor({ state: "visible", timeout: 10000 });
  assert.equal(await article.count(), 1);
  assert.equal(await article.locator(".obe-home-library-book-title").innerText(), "G4 Renderer Smoke Book");
  const card = article.locator('button[data-action="read"]');
  if (mobile) await card.tap();
  else await card.click();
  await waitForReader(page);
  return card;
}

// Model the viewport change separately from the host callback. A browser test cannot
// drive Android system bars, but it can measure real columns after delayed resize.
async function exerciseAndroidBarResize(page, fixture) {
  const visible = { width: 360, height: 568 };
  const immersive = { width: 360, height: 640 };
  await page.setViewportSize(visible);
  await page.evaluate(() => {
    const { app, platform } = window.__g4Host;
    platform.isAndroidApp = true;
    document.body.classList.add("is-android");
    app.mobileNavbar = {
      hideNavigation() { document.body.classList.add("is-hidden-nav"); },
      restoreNavigation() { document.body.classList.remove("is-hidden-nav"); },
    };
  });
  await page.locator('.obe-lib-as-view input[type="file"][accept*=".epub"]').setInputFiles({
    name: "manual-r2-F1-MixedText.epub", mimeType: "application/epub+zip", buffer: fixture,
  });
  const card = page.locator(".obe-home-library-library-page article[data-book-id]")
    .filter({ hasText: "混排与唯一锚点测试" }).locator('button[data-action="read"]');
  const open = async () => {
    await card.tap();
    await waitForReader(page, { selector: ".obe-flow p", marker: "LONG-001" });
    await waitForReaderIdle(page);
  };
  const snapshot = async () => page.evaluate(() => {
    const reader = window.__g4Host.plugin._openReaderModal;
    const area = reader.areaEl.getBoundingClientRect();
    const paragraph = [...reader.areaEl.querySelectorAll("p")].find(p => p.textContent.includes("LONG-001"));
    for (const [marker] of paragraph.textContent.matchAll(/LONG-\d{3}/g)) {
      const rect = window.__g4RangeAt(paragraph, marker).getBoundingClientRect();
      if (rect.width && rect.left >= area.left && rect.right <= area.right && rect.top >= area.top && rect.bottom <= area.bottom) {
        return { marker, spread: reader.pager.spread, top: rect.top - area.top, height: area.height, book: reader._v3BookId };
      }
    }
    throw new Error("F1 must have a readable LONG marker on screen");
  });
  const tap = async (fraction) => {
    const area = page.locator(".obe-area");
    const bounds = await area.boundingBox();
    await area.tap({ position: { x: bounds.width * fraction, y: bounds.height / 2 } });
  };
  await open();
  assert.equal((await snapshot()).marker, "LONG-001");
  await tap(0.95);
  await page.waitForFunction(() => window.__g4Host.plugin._openReaderModal.pager.spread === 1);
  await waitForReaderIdle(page);
  await awaitPositionSaves(page);
  const saved = await snapshot();
  await closeReader(page, true, { forced: true });
  await open();
  const before = await snapshot();
  assert.equal(before.marker, saved.marker);
  assert.notEqual(before.marker, "LONG-001");
  const state = await readPersistedReadingState(page, before.book);
  const toggle = async (hidden) => {
    await tap(0.5);
    await page.waitForFunction(value => document.body.classList.contains("is-hidden-nav") === value, hidden);
    await page.setViewportSize(hidden ? immersive : visible);
    await page.waitForTimeout(650);
    await waitForReaderIdle(page, { reflow: true });
    return snapshot();
  };
  const hidden = await toggle(true);
  const rotate = async (viewport, expectedState = state) => {
    await page.setViewportSize(viewport);
    await waitForReaderIdle(page, { reflow: true });
    await page.waitForFunction(() => {
      const reader = window.__g4Host.plugin._openReaderModal;
      return !reader._rsT && !reader._v3LoadingResizeRequest && !reader._v3LayoutInProgress;
    });
    await page.evaluate(async () => { await window.__g4Host.plugin._openReaderModal._v3PendingPositionSaves; });
    assert.equal((await readPersistedReadingState(page, before.book)).sha256, expectedState.sha256);
    assert.ok(await page.evaluate(() => document.body.classList.contains("is-hidden-nav")));
    return snapshot();
  };
  const landscape = await rotate({ width: 640, height: 360 });
  const portrait = await rotate(immersive);
  assert.equal(portrait.marker, hidden.marker, "M07-L: rotation back with bars hidden must restore the first visible marker");
  assert.equal(portrait.spread, hidden.spread);
  const restored = await toggle(false);
  assert.equal(hidden.height - before.height, immersive.height - visible.height);
  assert.equal(restored.height, before.height);
  for (const after of [hidden, restored]) {
    assert.equal(after.marker, before.marker, "M07: the first visible LONG marker must survive system bar resize");
  }
  assert.equal((await readPersistedReadingState(page, before.book)).sha256, state.sha256);
  // Send history requests to the top SDK modal. No Escape events or direct menu calls.
  const back = () => page.evaluate(() => window.__g4Host.back());
  const menu = page.locator(".obe-reader-menu-button");
  const more = page.locator('[data-reader-menu-target="more"]');
  const layers = [];
  for (const view of ["root", "more", "toc"]) {
    await menu.tap();
    if (view === "more") {
      await more.tap();
      assert.ok(await page.locator('[data-reader-menu-view="more"]').isVisible());
      await back();
      assert.ok(await page.locator('[data-reader-menu-view="root"]').isVisible());
      assert.ok(await more.evaluate(el => el === document.activeElement));
    }
    if (view === "toc") {
      await page.locator('[data-reader-action="toc"]').tap();
      await page.getByRole("button", { name: "Close panel", exact: true }).waitFor();
    }
    await back();
    assert.equal(await page.locator(".obe-reader-menu-veil").count(), 0);
    await waitForReaderIdle(page);
    assert.deepEqual(await snapshot(), before);
    assert.ok(await menu.evaluate(el => el === document.activeElement));
    layers.push(view);
  }
  assert.equal((await readPersistedReadingState(page, before.book)).sha256, state.sha256);
  // Reusing a viewport must never replay the earlier reading position.
  await toggle(true);
  await tap(0.95);
  await page.waitForFunction(() => window.__g4Host.plugin._openReaderModal.pager.spread === 2);
  await waitForReaderIdle(page);
  await awaitPositionSaves(page);
  const turned = await snapshot();
  const newState = await readPersistedReadingState(page, before.book);
  assert.notEqual(newState.sha256, state.sha256);
  await rotate({ width: 640, height: 360 }, newState);
  const afterTurn = await rotate(immersive, newState);
  assert.deepEqual(afterTurn, turned);
  assert.equal((await toggle(false)).marker, turned.marker);
  assert.equal((await readPersistedReadingState(page, before.book)).sha256, newState.sha256);
  await back();
  await page.waitForFunction(() => !window.__g4Host.plugin._openReaderModal && !document.querySelector(".obe-area"));
  return { before, hidden, landscape, portrait, restored, turned, afterTurn, layers, stateSha256: state.sha256 };
}

async function exerciseAndroidEndScrollPersistence(context, origin, fixture) {
  const results = [];
  for (const [fontSize, afterReflow] of [[18, false], [24, false], [18, true], [24, true]]) {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 360, height: 640 });
      await page.goto(origin + "/?mode=mobile-container");
      await page.evaluate(async (fontSize) => {
        await window.__g4StartPromise;
        const { platform, plugin } = window.__g4Host;
        platform.isAndroidApp = true;
        document.body.classList.add("is-android");
        document.body.style.setProperty("--safe-area-inset-top", "24px");
        document.body.style.setProperty("--safe-area-inset-bottom", "72px");
        Object.assign(plugin.settings, { theme: "dark", fontSize, readMode: "scroll" });
      }, fontSize);
      await page.locator('.obe-lib-as-view input[type="file"][accept*=".epub"]').setInputFiles({
        name: "manual-r2-F2-Images.epub", mimeType: "application/epub+zip", buffer: fixture,
      });
      const library = page.locator('.obe-home-library-home-page button[data-action="library"]');
      if (await library.count()) await library.tap();
      const article = page.locator(".obe-home-library-library-page article[data-book-id]");
      const card = article.locator('button[data-action="read"]');
      const open = async () => {
        await card.tap();
        await waitForReader(page, { selector: ".obe-flow section", marker: "IMAGES-START" });
        await page.waitForFunction(() => !window.__g4Host.plugin._openReaderModal._v3ProgrammaticScroll);
      };
      await open();
      const bookId = await article.getAttribute("data-book-id");
      const initial = await readPersistedReadingState(page, bookId);
      assert.equal(initial.state.revision, 0);
      const early = fontSize === 24;
      await page.evaluate(async ({ early, afterReflow }) => {
        const reader = window.__g4Host.plugin._openReaderModal;
        const { pager } = reader;
        const clip = pager.clip;
        const before = clip.clientHeight;
        if (afterReflow) {
          // A bar resize has already restored its anchor. Start a real gesture
          // during the quiet period, before the reader accepts ordinary scroll.
          document.body.style.setProperty("--safe-area-inset-bottom", "0px");
          await reader._repaginate();
          window.__g4EndScrollHeights = { before, after: pager.clip.clientHeight };
          const notify = pager.onSpreadChange;
          pager.onSpreadChange = (...args) => {
            window.__g4QuietAtSettle ??= !!reader._v3ProgrammaticScroll;
            notify(...args);
          };
          return;
        }
        const notify = pager.onSpreadChange;
        const resizeAtEnd = () => {
          if (clip.scrollTop < clip.scrollHeight - clip.clientHeight - 0.5) return;
          pager.onSpreadChange = notify;
          clip.removeEventListener("scroll", resizeAtEnd);
          document.body.style.setProperty("--safe-area-inset-bottom", "0px");
          void reader._repaginate().then(() => { window.__g4EndScrollHeights = { before, after: pager.clip.clientHeight }; });
        };
        // The browser signals an actual scroll. On 24px, reflow is triggered
        // before the Paginator's debounce. On 18px, the Paginator has settled
        // but the host still owns a debounced save.
        if (early) clip.addEventListener("scroll", resizeAtEnd);
        else pager.onSpreadChange = (...args) => { notify.apply(pager, args); resizeAtEnd(); };
      }, { early, afterReflow });
      if (early || afterReflow) {
        const cdp = await context.newCDPSession(page);
        try {
          await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 180, y: 400 }] });
          await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 180, y: 313 }] });
          await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        } finally { await cdp.detach(); }
      }
      await page.evaluate(() => {
        const clip = window.__g4Host.plugin._openReaderModal.pager.clip;
        // Supply the final offset of the platform's fling without timing its velocity.
        clip.scrollTo({ top: clip.scrollHeight, behavior: "instant" });
      });
      const heights = await page.waitForFunction(() => window.__g4EndScrollHeights, null, { timeout: 6000 })
        .then(handle => handle.jsonValue());
      assert.ok(heights.after > heights.before, "The settled scroll must be followed by a new viewport");
      await waitForTargetVisible(page, "LINKED-IMAGE-TARGET");
      if (afterReflow) {
        await page.waitForFunction(() => window.__g4QuietAtSettle !== undefined);
        assert.equal(await page.evaluate(() => window.__g4QuietAtSettle), true);
      }
      const quickBack = afterReflow && fontSize === 24;
      if (quickBack) {
        const pending = await page.evaluate(async () => {
          const host = window.__g4Host, reader = host.plugin._openReaderModal;
          const observed = !!reader._v3CommitPendingScroll && !reader._v3PositionAttempt;
          host.back();
          await reader.closed;
          return observed;
        });
        assert.equal(pending, true, "Android Back must interrupt a pending scroll save");
      } else {
        if (afterReflow) await page.waitForFunction(() => window.__g4Host.plugin._openReaderModal._v3PositionAttempt,
          null, { timeout: 3000 });
        await awaitPositionSaves(page);
      }
      const saved = await readPersistedReadingState(page, bookId);
      assert.equal(saved.state.revision, 1);
      assert.equal(saved.state.resume?.progress, 1);
      assert.equal(saved.state.portableView?.readingMode, "scroll");
      if (!quickBack) await closeReader(page, true);
      assert.equal((await readPersistedReadingState(page, bookId)).sha256, saved.sha256);
      await open();
      await waitForTargetVisible(page, "LINKED-IMAGE-TARGET");
      assert.equal((await readPersistedReadingState(page, bookId)).sha256, saved.sha256);
      await closeReader(page, true, { forced: true });
      results.push({ fontSize, early, afterReflow, quickBack, heights, stateSha256: saved.sha256 });
    } finally {
      await page.close();
    }
  }
  return results;
}

async function runCase(browser, hostServer, run, mobile, epubBytes) {
  const label = mobile ? "mobile-container" : "desktop";
  const caseDir = path.join(run.evidence, "cases", label);
  await mkdir(caseDir, { mode: 0o700 });
  const context = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 },
    isMobile: mobile,
    hasTouch: mobile,
    deviceScaleFactor: mobile ? 1 : 1,
  });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: hostServer.origin });
  const network = { allowed: [], denied: [] };
  await context.route("**/*", async (route) => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.origin === hostServer.origin && ["127.0.0.1", "localhost"].includes(requestUrl.hostname)) {
      network.allowed.push(requestUrl.href);
      await route.continue();
    } else {
      network.denied.push(requestUrl.href);
      await route.abort("blockedbyclient");
    }
  });
  const page = await context.newPage();
  const consoleLog = [];
  page.on("console", (message) => consoleLog.push({ type: message.type(), text: message.text().slice(0, 1000) }));
  page.on("pageerror", (error) => consoleLog.push({ type: "pageerror", text: String(error.stack || error).slice(0, 2000) }));
  page.on("requestfailed", (request) => consoleLog.push({ type: "requestfailed", url: request.url(), error: request.failure()?.errorText || "unknown" }));
  await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
  let traceSaved = false;
  let caseReport = { mode: label, status: "FAIL", viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 }, console: consoleLog, network };
  try {
    await page.goto(`${hostServer.origin}/?mode=${encodeURIComponent(label)}`, { waitUntil: "load", timeout: 30000 });
    await page.evaluate(async () => { await window.__g4StartPromise; });
    await page.waitForFunction(() => window.__g4Host?.bootStatus === "ready", null, { timeout: 30000 });
    const hostManifest = await page.evaluate(() => {
      const manifest = { ...window.__g4Host.plugin.manifest };
      delete manifest.dir; // Provided by the synthetic host's install directory.
      return manifest;
    });
    assert.deepEqual(hostManifest, run.pluginManifest, "the browser must start with the captured plugin manifest");
    caseReport.pluginManifest = hostManifest;
    const bridge = await page.evaluate(() => ({
      externals: window.__g4Host.externals.slice(),
      bridged: window.__g4Host.bridgedExternals.slice(),
      rejected: window.__g4Host.rejectedExternals.slice(),
    }));
    assert.ok(bridge.bridged.length > 0 && bridge.bridged.every((name) => name === "obsidian"),
      `only the Obsidian SDK bridge may resolve production externals: ${JSON.stringify(bridge)}`);
    assert.ok(!bridge.rejected.includes("obsidian"), `Obsidian SDK bridge was rejected: ${JSON.stringify(bridge)}`);
    const epub = await epubBytes;
    await importBookAndOpen(page, epub, mobile);
    const firstMarker = "G4_RENDERER_PARAGRAPH_001";
    const targetMarker = "G4_RENDERER_PARAGRAPH_032";
    await waitForReaderIdle(page);
    const loaded = await assertLoadedUi(page, firstMarker, { inViewport: true });
    caseReport.visibilityControl = await assertHiddenBodyRejected(page, firstMarker);
    caseReport.shell = await assertShellGeometry(page, firstMarker, mobile, caseDir);
    const turn = await turnUntilTargetVisible(page, firstMarker, targetMarker, mobile);
    const interaction = await exerciseHighlightQuoteInteractions(page, targetMarker, mobile);
    const current = await pluginSnapshot(page);
    caseReport = { ...caseReport, bridge, loaded, turn, interaction, initialSummary: current, network };

    if (!mobile) {
      const oldWidth = loaded.state.builtWidth;
      assert.ok(Number.isFinite(oldWidth) && oldWidth > 0, `initial paginator width is unavailable: ${JSON.stringify(loaded.state)}`);
      await awaitPositionSaves(page);
      const savedAnchor = await readPersistedReadingState(page, current.readers[0].bookId);
      const anchorMarker = savedAnchor.state.resume?.locator?.quote?.suffix;
      assert.ok(anchorMarker, "the saved semantic caret must provide a forward context before resize");
      const anchorBefore = await waitForTargetVisible(page, anchorMarker);
      await page.setViewportSize({ width: 1000, height: 760 });
      await page.waitForFunction((previous) => {
        const host = window.__g4Host;
        const reader = host.workspace.getLeavesOfType("ob-ebook-reader").at(-1)?.view;
        return reader?.areaEl?.clientWidth > 0 && Math.abs(reader.areaEl.clientWidth - previous) > 100
          && reader.pager?.builtWidth > 0 && Math.abs(reader.pager.builtWidth - previous) > 100;
      }, oldWidth, { timeout: 12000 });
      await waitForReaderIdle(page, { reflow: true });
      const reflow = await assertLoadedUi(page, firstMarker);
      const anchorAfter = await waitForTargetVisible(page, anchorMarker);
      // Reflow preserves the semantic caret, not every paragraph near the old page's end.
      const targetBeforeNavigation = await geometryFor(page, targetMarker);
      const returnNavigation = targetBeforeNavigation?.intersects ? null
        : await turnUntilTargetVisible(page, anchorMarker, targetMarker, false);
      const reflowTarget = await waitForTargetVisible(page, targetMarker);
      caseReport.reflow = { oldWidth, newWidth: reflow.state.builtWidth,
        areaWidth: reflow.state.areaRect.width, range: reflow.range, target: reflowTarget,
        semanticAnchor: { marker: anchorMarker, stateSha256: savedAnchor.sha256, before: anchorBefore, after: anchorAfter },
        targetBeforeNavigation, returnNavigation };
    }

    await waitForTargetVisible(page, targetMarker);
    await awaitPositionSaves(page);
    const oldReader = await page.evaluate(() => {
      const host = window.__g4Host;
      const reader = host.platform.isMobile ? host.plugin._openReaderModal
        : host.workspace.getLeavesOfType("ob-ebook-reader").at(-1)?.view;
      const snapshot = { reader, session: reader?._v3Session, bookId: reader?._v3BookId };
      window.__g4CloseSnapshot = snapshot;
      return { bookId: reader?._v3BookId, sessionBookId: reader?._v3Session?.currentBookId,
        currentSpread: reader?.pager?.spread ?? null, totalSpreads: reader?.pager?.total ?? null,
        viewType: reader?.getViewType?.() || "modal" };
    });
    assert.ok(oldReader.bookId && oldReader.sessionBookId === oldReader.bookId && oldReader.currentSpread > 0,
      `close/reopen must start from a real non-first spread: ${JSON.stringify(oldReader)}`);
    const savedStateBeforeClose = await readPersistedReadingState(page, oldReader.bookId);
    assert.equal(savedStateBeforeClose.state.bookId, oldReader.bookId);
    assert.ok(savedStateBeforeClose.state.revision > 0 && savedStateBeforeClose.state.resume?.locator?.kind === "epub-text"
      && savedStateBeforeClose.state.resume.locator.quote?.exact !== undefined,
      `page-turn position must be present in serialized ReadingState bytes: ${JSON.stringify(savedStateBeforeClose.state)}`);
    await closeReader(page, mobile);
    await page.waitForFunction((isMobile) => {
      const host = window.__g4Host;
      const snapshot = window.__g4CloseSnapshot;
      const hostClosed = isMobile ? !host.plugin._openReaderModal
        : host.workspace.getLeavesOfType("ob-ebook-reader").length === 0;
      return hostClosed && snapshot?.reader?._v3Session === null && !document.querySelector(".obe-area");
    }, mobile, { timeout: 15000 });
    const afterClose = await page.evaluate(() => {
      const host = window.__g4Host;
      return { readerModal: !!host.plugin._openReaderModal,
        readerLeaves: host.workspace.getLeavesOfType("ob-ebook-reader").length,
        readerAreas: document.querySelectorAll(".obe-area").length,
        workspaceLeaves: host.workspace.leaves.length,
        modalCount: document.querySelectorAll(".modal-container").length,
        oldSessionReleased: window.__g4CloseSnapshot.reader._v3Session === null };
    });
    assert.equal(afterClose.readerAreas, 0, "reader DOM must be removed on close");
    assert.equal(afterClose.readerLeaves, 0, "reader host must be removed on close");
    assert.equal(afterClose.oldSessionReleased, true, "closed reader must release its actual Session instance");
    if (mobile) assert.equal(afterClose.readerModal, false, "mobile reader owner must be cleared on close");
    const savedStateAfterClose = await readPersistedReadingState(page, oldReader.bookId);
    assert.deepEqual(savedStateAfterClose.state.resume, savedStateBeforeClose.state.resume,
      "close must preserve the last page-turn bytes instead of deriving a new position from closed geometry");

    const card = page.locator('.obe-home-library-library-page article[data-book-id] button[data-action="read"]');
    if (mobile) await card.tap();
    else await card.click();
    await waitForReader(page);
    const reopened = await assertLoadedUi(page, firstMarker);
    const newReader = await page.evaluate(() => {
      const host = window.__g4Host;
      const reader = host.platform.isMobile ? host.plugin._openReaderModal
        : host.workspace.getLeavesOfType("ob-ebook-reader").at(-1)?.view;
      const snapshot = window.__g4CloseSnapshot;
      return { bookId: reader?._v3BookId, sessionBookId: reader?._v3Session?.currentBookId,
        readerInstanceIsNew: reader !== snapshot.reader, sessionInstanceIsNew: reader?._v3Session !== snapshot.session,
        currentSpread: reader?.pager?.spread ?? null, totalSpreads: reader?.pager?.total ?? null,
        viewType: reader?.getViewType?.() || "modal" };
    });
    assert.equal(newReader.bookId, oldReader.bookId, "reopened view must keep the original imported book identity");
    assert.equal(newReader.sessionBookId, oldReader.bookId, "reopened Session must bind the original imported book");
    assert.equal(newReader.readerInstanceIsNew, true, "reopen must construct a new original reader host instance");
    assert.equal(newReader.sessionInstanceIsNew, true, "reopen must construct a new Reader Session instance");
    assert.ok(newReader.currentSpread > 0, `reading-state bytes must restore a non-first spread: ${JSON.stringify(newReader)}`);
    assert.ok(reopened.range.rangeRect.width > 0, "reopened actual body Range must have non-zero geometry");
    const restoredTarget = await waitForTargetVisible(page, targetMarker);
    assert.ok(restoredTarget.intersects && restoredTarget.spread > 0,
      `saved locator must restore the target into the visible viewport: ${JSON.stringify(restoredTarget)}`);
    caseReport.reopen = { beforeClose: oldReader, afterClose, savedStateBeforeClose, savedStateAfterClose,
      reopened: newReader, geometry: reopened.range, restoredTarget };

    caseReport.finalSummary = await pluginSnapshot(page);
    // Keep the forced SDK lifecycle path as well as the application X above.
    await closeReader(page, mobile, { forced: true });
    await page.waitForFunction((isMobile) => {
      const host = window.__g4Host;
      return !document.querySelector(".obe-area") && (isMobile
        ? !host.plugin._openReaderModal : host.workspace.getLeavesOfType("ob-ebook-reader").length === 0);
    }, mobile, { timeout: 10000 });
    if (mobile) {
      caseReport.androidBarResize = await exerciseAndroidBarResize(page, run.f1);
      caseReport.androidEndScrollPersistence = await exerciseAndroidEndScrollPersistence(context, hostServer.origin, run.f2);
    } else {
      // Simulate an old tab for which the SDK can only supply a book ID.
      // Keep the ordinary card reopen above as a separate route.
      const before = await vaultByteFingerprint(page);
      const pending = await page.evaluate(async (bookId) => {
        const { workspace } = window.__g4Host;
        const leaf = workspace.getLeaf("tab");
        await leaf.setViewState({ type: "ob-ebook-reader", state: { bookId } });
        const reader = leaf.view;
        return { state: reader.getState(), session: Boolean(reader._v3Session), enabled: reader._v3ActionsEnabled,
          settledEmpty: await reader._v3LayoutReady === null, displayed: Boolean(reader._v3Publication) };
      }, oldReader.bookId);
      assert.deepEqual(pending, { state: { bookId: oldReader.bookId }, session: false, enabled: false,
        settledEmpty: true, displayed: false });
      const confirm = page.getByRole("button", { name: "Open in this library", exact: true });
      await confirm.waitFor({ state: "visible", timeout: 5000 });
      const button = await confirm.evaluate(element => {
        const rect = element.getBoundingClientRect(), parent = element.closest('[role="status"]');
        return { width: rect.width, height: rect.height, message: parent?.textContent,
          receivesClick: document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === element };
      });
      assert.ok(button.height >= 44 && button.width >= 44 && button.receivesClick,
        "the library confirmation must be reachable on the actual styled tab");
      assert.ok(button.message.includes("ob-ebook") && button.message.includes(oldReader.bookId));
      assert.deepEqual(await vaultByteFingerprint(page), before, "the pending tab must leave the Vault untouched");
      await confirm.click();
      await waitForReader(page);
      const saved = await page.evaluate(() => {
        const { workspace, plugin } = window.__g4Host;
        const reader = workspace.getLeavesOfType("ob-ebook-reader").at(-1).view;
        return { state: reader.getState(), workspaceId: plugin._v3WorkspaceId, bookId: reader._v3Session.currentBookId };
      });
      assert.ok(saved.workspaceId);
      assert.equal(saved.bookId, oldReader.bookId);
      assert.deepEqual(saved.state, { bookId: oldReader.bookId, workspaceId: saved.workspaceId });
      assert.equal(await confirm.count(), 0);
      const target = await waitForTargetVisible(page, targetMarker);
      assert.ok(target.intersects && target.spread > 0, "confirming a legacy tab must recover the saved semantic target");
      caseReport.legacyTab = { pending, button, saved, target };
      await closeReader(page, false, { forced: true });
    }
    const cleanup = await page.evaluate(async () => {
      const host = window.__g4Host;
      for (const leaf of [...host.workspace.leaves]) await leaf.detach();
      host.plugin.unload();
      await host.plugin.unloadReady;
      return { pluginLoaded: host.plugin.loaded, workspaceLeaves: host.workspace.leaves.length,
        modalCount: document.querySelectorAll(".modal-container").length,
        readerAreas: document.querySelectorAll(".obe-area").length,
        libraryViews: document.querySelectorAll(".obe-lib-as-view, .obe-home-library-library-page, .obe-home-library-home-page").length };
    });
    assert.deepEqual(cleanup, { pluginLoaded: false, workspaceLeaves: 0, modalCount: 0, readerAreas: 0, libraryViews: 0 },
      `reader/plugin close must clean up its host DOM and registrations: ${JSON.stringify(cleanup)}`);
    caseReport.cleanup = cleanup;
    // Observe errors from the completed reader/library/plugin teardown too.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const browserErrors = await page.evaluate(() => window.__g4UnhandledErrors || []);
    assertRendererClean(consoleLog, network, browserErrors);
    caseReport.browserUnhandled = browserErrors;
    caseReport.console = consoleLog;
    caseReport.status = "PASS";
    await context.tracing.stop();
    return caseReport;
  } catch (error) {
    caseReport.status = "FAIL";
    caseReport.error = { name: error?.name || "Error", message: String(error?.message || error), stack: String(error?.stack || "").split("\n").slice(0, 18) };
    caseReport.summary = await pluginSnapshot(page).catch((summaryError) => ({ error: String(summaryError) }));
    caseReport.browserUnhandled = await page.evaluate(() => window.__g4UnhandledErrors || []).catch(() => []);
    caseReport.console = consoleLog;
    caseReport.network = network;
    try {
      if (!page.isClosed()) await page.screenshot({ path: path.join(caseDir, "failure.png"), fullPage: true, timeout: 10000 });
    } catch (screenshotError) { caseReport.screenshotError = String(screenshotError); }
    try {
      await context.tracing.stop({ path: path.join(caseDir, "trace.zip") });
      traceSaved = true;
    } catch (traceError) { caseReport.traceError = String(traceError); }
    await writeFile(path.join(caseDir, "failure.json"), `${JSON.stringify(caseReport, null, 2)}\n`);
    if (!traceSaved && context) {
      try { await context.tracing.stop(); } catch { /* preserve original failure */ }
    }
    throw error;
  } finally {
    caseReport.tracePath = traceSaved ? path.join(caseDir, "trace.zip") : null;
    await writeFile(path.join(caseDir, "case.json"), `${JSON.stringify(caseReport, null, 2)}\n`);
    await context.close().catch(() => {});
  }
}

async function checkRunInputBinding(run) {
  const checkFiles = async (expected, description) => {
    const current = [];
    for (const input of expected) {
      const { bytes } = await readBoundInput(input.path, `bound ${description}`);
      current.push({ ...(input.role ? { role: input.role } : {}), path: input.path,
        bytes: bytes.byteLength, sha256: sha256(bytes) });
    }
    assert.deepEqual(current, expected, `bound ${description} bytes must stay stable throughout the run`);
    return current;
  };
  const artifacts = await checkFiles(run.inputBinding.artifacts, "production artifact");
  const testInputs = await checkFiles(run.inputBinding.testInputs, "renderer test input");
  const testFixture = { ...run.inputBinding.testFixture, sha256: sha256(run.testFixtureBytes) };
  assert.deepEqual(testFixture, run.inputBinding.testFixture, "generated EPUB fixture bytes must stay stable throughout the run");
  return { artifacts, testInputs, testFixture };
}

function conciseResult(report) {
  const caseReports = report.cases || [];
  return {
    status: report.status,
    evidence: report.evidence,
    inputBindingSha256: report.inputBindingSha256,
    artifacts: report.inputBinding?.artifacts,
    testInputs: report.inputBinding?.testInputs,
    testFixture: report.inputBinding?.testFixture,
    cases: caseReports.map((item) => ({ mode: item.mode, status: item.status, error: item.error?.message || null,
      spreads: item.loaded?.state?.total || null, turns: item.turn?.turns || null,
      reflowWidth: item.reflow?.newWidth || null, reopened: !!item.reopen })),
  };
}

test("G4 production-artifact Chromium smoke: desktop and mobile container", async () => {
  let run;
  try {
    run = await createRunBinding();
  } catch (error) {
    throw new Error(`Renderer preflight failed: ${error.message}`, { cause: error });
  }
  const report = {
    schemaVersion: 1, status: "FAIL", evidence: run.evidence, startedAt: run.startedAt,
    inputBinding: run.inputBinding, inputBindingSha256: run.inputBindingSha256,
    environment: { node: process.version, platform: process.platform, arch: process.arch,
      display: process.env.DISPLAY || null, browserMode: "headless Chromium; fake Obsidian SDK + synthetic in-memory Vault" },
    shellCssLimitation: "The host CSS models only the viewport/workspace/modal container contract. It is not Obsidian chrome or a Native/iPhone test.",
    cases: [],
  };
  let browser;
  let hostServer;
  const failures = [];
  try {
    // Default stays sandboxed; the isolated synthetic test requires an explicit, recorded opt-in otherwise.
    browser = await chromium.launch({ headless: true, chromiumSandbox: run.inputBinding.sandbox.enabled });
    report.browser = { name: "Chromium", version: browser.version(), executable: chromium.executablePath() };
    hostServer = await startHostServer(run.mainText, run.manifestText, run.styles.bytes, run.sdkIcons);
    report.host = { origin: hostServer.origin, networkPolicy: "loopback origin only; external requests aborted and recorded" };
    const epubBytes = run.testFixtureBytes;
    for (const mobile of [false, true]) {
      try {
        const result = await runCase(browser, hostServer, run, mobile, epubBytes);
        report.cases.push(result);
      } catch (error) {
        const casePath = path.join(run.evidence, "cases", mobile ? "mobile-container" : "desktop", "failure.json");
        let details = null;
        try { details = JSON.parse(await readFile(casePath, "utf8")); } catch { /* startup failure before page evidence */ }
        report.cases.push(details || { mode: mobile ? "mobile-container" : "desktop", status: "FAIL", error: { message: String(error) } });
        failures.push({ mode: mobile ? "mobile-container" : "desktop", message: String(error?.message || error) });
      }
    }
    report.networkRequests = hostServer.requests;
    report.inputsAfter = await checkRunInputBinding(run);
    report.status = failures.length === 0 ? "PASS" : "FAIL";
    report.failures = failures;
  } catch (error) {
    report.status = "FAIL";
    report.error = { name: error?.name || "Error", message: String(error?.message || error), stack: String(error?.stack || "").split("\n").slice(0, 18) };
    try { report.inputsAfter = await checkRunInputBinding(run); } catch (bindingError) { report.inputBindingError = String(bindingError); }
    throw error;
  } finally {
    await browser?.close().catch(() => {});
    if (hostServer) await new Promise((resolve) => hostServer.server.close(resolve));
    report.finishedAt = new Date().toISOString();
    await writeFile(path.join(run.evidence, "run.json"), `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify(conciseResult(report), null, 2));
  }
  assert.deepEqual(failures, [], `renderer cases failed; inspect ${run.evidence}/run.json`);
});
