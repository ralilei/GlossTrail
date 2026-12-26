import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import {
  installWorkspaceExplorerVisibility,
  WORKSPACE_EXPLORER_HIDDEN_CLASS,
} from "../src/workspace-explorer-visibility";

const WORKSPACE_FOLDER_SELECTOR =
  'body.obe-v3-hide-workspace[data-obe-v3-workspace-root="ob-ebook"] .workspace-leaf-content[data-type="file-explorer"] .nav-folder:has(> .nav-folder-title[data-path="ob-ebook/workspace"])';
const SUPPORT_QUERY = 'selector(:has(> .nav-folder-title[data-path="ob-ebook/workspace"]))';

function createDocument(): Document {
  return new JSDOM("<!doctype html><html><head></head><body></body></html>", { url: "https://workspace-visibility.test/" }).window.document;
}

function setCssSupport(doc: Document, supported: boolean) {
  const supports = vi.fn((query: string) => query === SUPPORT_QUERY && supported);
  Object.defineProperty(doc.defaultView!, "CSS", {
    configurable: true,
    value: { supports },
  });
  return supports;
}

function addExplorerFolder(doc: Document, type: string, path: string) {
  const leaf = doc.createElement("div");
  leaf.className = "workspace-leaf-content";
  leaf.dataset.type = type;
  const folder = doc.createElement("div");
  folder.className = "nav-folder tree-item";
  const title = doc.createElement("div");
  title.className = "nav-folder-title";
  title.dataset.path = path;
  const children = doc.createElement("div");
  children.className = "nav-folder-children";
  const child = doc.createElement("div");
  child.className = "tree-item nav-file";
  children.append(child);
  folder.append(title, children);
  leaf.append(folder);
  doc.body.append(leaf);
  return { leaf, folder, children, child };
}

type RuleWithChildren = CSSRule & { cssRules?: CSSRuleList };
function allRules(rules: CSSRuleList): CSSRule[] {
  return Array.from(rules).flatMap(rule => {
    const nested = (rule as RuleWithChildren).cssRules;
    return [rule, ...(nested ? allRules(nested) : [])];
  });
}

describe("workspace explorer visibility", () => {
  it("consumes the production CSS and scopes the :has rule to the exact built-in explorer folder", () => {
    const doc = createDocument();
    const source = readFileSync("styles.css", "utf8");
    const style = doc.createElement("style");
    style.textContent = source;
    doc.head.append(style);

    const fileExplorerTarget = addExplorerFolder(doc, "file-explorer", "ob-ebook/workspace");
    addExplorerFolder(doc, "file-explorer", "ob-ebook/workspace-archive");
    addExplorerFolder(doc, "file-explorer", "ob-ebook/workspaces");
    addExplorerFolder(doc, "file-explorer", "library/notes");
    addExplorerFolder(doc, "markdown", "ob-ebook/workspace");

    const stylesheet = style.sheet;
    expect(stylesheet).not.toBeNull();
    const cssRule = allRules(stylesheet!.cssRules).find(rule =>
      "selectorText" in rule && (rule as CSSStyleRule).selectorText === WORKSPACE_FOLDER_SELECTOR,
    ) as CSSStyleRule | undefined;
    expect(cssRule).toBeDefined();
    expect(cssRule!.style.getPropertyValue("display")).toBe("none");
    expect(cssRule!.style.getPropertyPriority("display")).toBe("important");

    const supportsRule = allRules(stylesheet!.cssRules).find(rule =>
      "conditionText" in rule && (rule as CSSConditionRule).conditionText === SUPPORT_QUERY,
    );
    expect(supportsRule).toBeDefined();
    setCssSupport(doc, true);
    const visibility = installWorkspaceExplorerVisibility({ doc, defaultHidden: true });
    expect(visibility.cssSupported).toBe(true);
    expect(Array.from(doc.querySelectorAll(WORKSPACE_FOLDER_SELECTOR))).toEqual([fileExplorerTarget.folder]);
    expect(fileExplorerTarget.folder.contains(fileExplorerTarget.children)).toBe(true);
    expect(fileExplorerTarget.children.contains(fileExplorerTarget.child)).toBe(true);
    visibility.dispose();
  });

  it("uses the caller's default preference, supports updates, and releases its marker", () => {
    const doc = createDocument();
    const supports = setCssSupport(doc, true);
    const folder = addExplorerFolder(doc, "file-explorer", "ob-ebook/workspace").folder;
    const visibility = installWorkspaceExplorerVisibility({ doc, defaultHidden: true });

    expect(visibility.cssSupported).toBe(true);
    expect(supports).toHaveBeenCalledOnce();
    expect(supports).toHaveBeenCalledWith(SUPPORT_QUERY);
    expect(doc.body.classList.contains(WORKSPACE_EXPLORER_HIDDEN_CLASS)).toBe(true);
    expect(doc.querySelectorAll(WORKSPACE_FOLDER_SELECTOR)).toHaveLength(1);

    visibility.setHidden(false);
    expect(doc.body.classList.contains(WORKSPACE_EXPLORER_HIDDEN_CLASS)).toBe(false);
    expect(doc.querySelectorAll(WORKSPACE_FOLDER_SELECTOR)).toHaveLength(0);
    visibility.setHidden(true);
    visibility.update();
    expect(doc.querySelectorAll(WORKSPACE_FOLDER_SELECTOR)).toHaveLength(1);

    visibility.dispose();
    expect(doc.body.classList.contains(WORKSPACE_EXPLORER_HIDDEN_CLASS)).toBe(false);
    expect(folder.isConnected).toBe(true);
  });

  it("fails visibly when CSS :has detection is unavailable or unsupported", () => {
    const unsupportedDoc = createDocument();
    const supports = setCssSupport(unsupportedDoc, false);
    const folder = addExplorerFolder(unsupportedDoc, "file-explorer", "ob-ebook/workspace").folder;
    const unsupported = installWorkspaceExplorerVisibility({ doc: unsupportedDoc, defaultHidden: true });
    expect(unsupported.cssSupported).toBe(false);
    expect(supports).toHaveBeenCalledWith(SUPPORT_QUERY);
    expect(unsupportedDoc.body.classList.contains(WORKSPACE_EXPLORER_HIDDEN_CLASS)).toBe(false);
    expect(unsupportedDoc.querySelectorAll(WORKSPACE_FOLDER_SELECTOR)).toHaveLength(0);
    unsupported.setHidden(true);
    expect(unsupportedDoc.body.classList.contains(WORKSPACE_EXPLORER_HIDDEN_CLASS)).toBe(false);
    unsupported.dispose();
    expect(folder.isConnected).toBe(true);

    const missingSupportDoc = createDocument();
    const missingFolder = addExplorerFolder(missingSupportDoc, "file-explorer", "ob-ebook/workspace").folder;
    const missingSupport = installWorkspaceExplorerVisibility({ doc: missingSupportDoc, defaultHidden: true });
    expect(missingSupport.cssSupported).toBe(false);
    expect(missingSupportDoc.body.classList.contains(WORKSPACE_EXPLORER_HIDDEN_CLASS)).toBe(false);
    missingSupport.dispose();
    expect(missingFolder.isConnected).toBe(true);
  });

  it("fences stale handles and prevents disposed or noncurrent instances from marking a Document", () => {
    const doc = createDocument();
    setCssSupport(doc, true);
    addExplorerFolder(doc, "file-explorer", "ob-ebook/workspace");
    const oldHandle = installWorkspaceExplorerVisibility({ doc, defaultHidden: true });
    const currentHandle = installWorkspaceExplorerVisibility({ doc, defaultHidden: true });

    oldHandle.setHidden(false);
    oldHandle.dispose();
    expect(doc.body.classList.contains(WORKSPACE_EXPLORER_HIDDEN_CLASS)).toBe(true);
    expect(doc.querySelectorAll(WORKSPACE_FOLDER_SELECTOR)).toHaveLength(1);
    currentHandle.dispose();
    expect(doc.body.classList.contains(WORKSPACE_EXPLORER_HIDDEN_CLASS)).toBe(false);
    currentHandle.setHidden(true);
    currentHandle.update();
    expect(doc.body.classList.contains(WORKSPACE_EXPLORER_HIDDEN_CLASS)).toBe(false);

    let isCurrent = true;
    const fenced = installWorkspaceExplorerVisibility({ doc, defaultHidden: false, isCurrent: () => isCurrent });
    isCurrent = false;
    fenced.setHidden(true);
    fenced.update();
    expect(doc.body.classList.contains(WORKSPACE_EXPLORER_HIDDEN_CLASS)).toBe(false);
    isCurrent = true;
    fenced.update();
    expect(doc.body.classList.contains(WORKSPACE_EXPLORER_HIDDEN_CLASS)).toBe(true);
    fenced.dispose();
    expect(doc.body.classList.contains(WORKSPACE_EXPLORER_HIDDEN_CLASS)).toBe(false);
  });

  it("keeps main and popout Documents independent and can release a closed window", () => {
    const mainDoc = createDocument();
    const existingPopoutDoc = createDocument();
    const openedWindowDoc = createDocument();
    for (const doc of [mainDoc, existingPopoutDoc, openedWindowDoc]) {
      setCssSupport(doc, true);
      addExplorerFolder(doc, "file-explorer", "ob-ebook/workspace");
    }

    const main = installWorkspaceExplorerVisibility({ doc: mainDoc, defaultHidden: true });
    const existingPopout = installWorkspaceExplorerVisibility({ doc: existingPopoutDoc, defaultHidden: true });
    const openedWindow = installWorkspaceExplorerVisibility({ doc: openedWindowDoc, defaultHidden: true });
    expect(mainDoc.querySelectorAll(WORKSPACE_FOLDER_SELECTOR)).toHaveLength(1);
    expect(existingPopoutDoc.querySelectorAll(WORKSPACE_FOLDER_SELECTOR)).toHaveLength(1);
    expect(openedWindowDoc.querySelectorAll(WORKSPACE_FOLDER_SELECTOR)).toHaveLength(1);

    openedWindow.dispose();
    expect(openedWindowDoc.querySelectorAll(WORKSPACE_FOLDER_SELECTOR)).toHaveLength(0);
    expect(mainDoc.querySelectorAll(WORKSPACE_FOLDER_SELECTOR)).toHaveLength(1);
    expect(existingPopoutDoc.querySelectorAll(WORKSPACE_FOLDER_SELECTOR)).toHaveLength(1);
    main.dispose();
    existingPopout.dispose();
  });

  it("leaves a replacement's custom root alone when the lifecycle callback reenters installation", () => {
    const doc = createDocument();
    setCssSupport(doc, true);
    let replace = false;
    let next: ReturnType<typeof installWorkspaceExplorerVisibility> | undefined;
    const old = installWorkspaceExplorerVisibility({
      doc, defaultHidden: true,
      isCurrent() {
        if (replace) next = installWorkspaceExplorerVisibility({ doc, defaultHidden: true, workspaceRoot: "Personal/Library" });
        return true;
      },
    });
    replace = true;
    old.update();
    expect(next).toBeDefined();
    expect(doc.body.classList.contains(WORKSPACE_EXPLORER_HIDDEN_CLASS)).toBe(true);
    expect(doc.body.getAttribute("data-obe-v3-workspace-root")).toBe("Personal/Library");
    old.dispose();
    expect(doc.head.querySelectorAll("style[data-obe-workspace-visibility]")).toHaveLength(1);
    expect(doc.body.getAttribute("data-obe-v3-workspace-root")).toBe("Personal/Library");
    next!.dispose();
    expect(doc.body.hasAttribute("data-obe-v3-workspace-root")).toBe(false);
  });
});
