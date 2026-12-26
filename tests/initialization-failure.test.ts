import { afterEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { combinedRuntimeSource as source } from "./helpers/runtime-sources";
import { workspaceActivationFailureDetail } from "../src/data/reader-data-contracts";
import { isInternalArtifactRoot } from "../src/data/v3-paths";
import { workspaceBindingSnapshot } from "../src/workspace-binding";
import { createI18n } from "../src/i18n";
import { ZH_CN_UI_CATALOG } from "../src/i18n/locales/zh-cn";

const file = ts.createSourceFile("main.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function declaration(name: string) {
  const node = file.statements.find((item): item is ts.FunctionDeclaration => ts.isFunctionDeclaration(item) && item.name?.text === name);
  if (!node) throw new Error(`Missing production function ${name}`);
  return node.getText(file);
}
const chineseText = createI18n({ initialLocale: "zh-CN", uiCatalogs: { "zh-CN": ZH_CN_UI_CATALOG } }).uiText;
const englishText = createI18n({ initialLocale: "en" }).uiText;
const describeFailure = new Function("workspaceActivationFailureDetail", "isInternalArtifactRoot", "uiText",
  `${declaration("v3InitializationFailurePresentation")}\nreturn v3InitializationFailurePresentation;`)(workspaceActivationFailureDetail, isInternalArtifactRoot, chineseText);
const describeFailureEnglish = new Function("workspaceActivationFailureDetail", "isInternalArtifactRoot", "uiText",
  `${declaration("v3InitializationFailurePresentation")}\nreturn v3InitializationFailurePresentation;`)(workspaceActivationFailureDetail, isInternalArtifactRoot, englishText);
function element(tag = "div"): any {
  const node: any = document.createElement(tag);
  node.createEl = (childTag: string, options: any = {}) => {
    const child = element(childTag); child.className = options.cls || ""; child.textContent = options.text || ""; node.append(child); return child;
  };
  return node;
}
const bound = workspaceBindingSnapshot({ v3WorkspaceBinding: { version: 2, root: "阅读资料/我的书库", workspaceId: "A" } });
afterEach(() => document.body.replaceChildren());

describe("initialization fault facts and applicable actions", () => {
  it.each([
    [{ _v3WorkspaceBinding: workspaceBindingSnapshot([]) }, "无法读取阅读库配置", "retry", false],
    [{ _v3WorkspaceBinding: workspaceBindingSnapshot({ v3WorkspaceBinding: { broken: true } }) }, "无法确认阅读库关联", "associate", true],
    [{ _v3WorkspaceBinding: workspaceBindingSnapshot({ v3WorkspaceBinding: { version: 999 } }) }, "无法确认阅读库关联", "associate", true],
    [{ _v3WorkspaceBinding: bound, _v3WorkspaceFailure: { error: { code: "missing" } } }, "原阅读库暂时不可用", "retry", true],
    [{ _v3WorkspaceBinding: bound, _v3WorkspaceFailure: { error: { code: "security-rejected" } } }, "阅读库尚不符合启用条件", "recover", true],
    [{ _v3WorkspaceBinding: bound, _v3WorkspaceFailure: { phase: "exception", diagnostics: { truncated: true } } }, "尚未完成阅读库检查", "retry", true],
    [{ _v3WorkspaceSetup: { kind: "pending", locator: { root: "B/原操作" } } }, "上次阅读库设置尚未完成", "setup", false],
    [{ _v3WorkspaceSetup: { kind: "invalid" } }, "无法确认上次设置记录", "retry", false],
    [{ _v3WorkspaceRecoveryState: { checkpoint: { operationId: "original" } } }, "上次阅读库恢复尚未结算", "recover", false],
    [{ _v3RestoreActivationInspection: { blocked: true } }, "备份恢复仍有未完成步骤", "backup", false],
    [{ _v3RestoreReloadRequired: true }, "请完全退出并重新打开 Obsidian", "restore-reload", false],
  ])("explains verified facts without granting new authority (%j)", (facts, title, action, alternatives) => {
    const before = structuredClone(facts), result = describeFailure(facts);
    expect(result).toMatchObject({ title, action, alternatives });
    if (action === "restore-reload") {
      expect(result.message).toContain("只关闭库窗口不能启用恢复后的阅读库");
      expect(result.message).toContain("无需再次恢复");
    }
    expect(result.message).not.toContain("Workspace unavailable");
    const binding = "_v3WorkspaceBinding" in facts ? facts._v3WorkspaceBinding : undefined;
    if (binding?.kind === "invalid" && binding.unsupportedVersion) {
      expect(result.message).toContain("不受支持的版本");
      expect(result.message).toContain("原记录不会被自动替换");
    }
    expect(facts).toEqual(before);
  });
  it("renders the configuration fault and its recovery action consistently in the effective locale", () => {
    const facts = { _v3ConfigurationLoadFailure: new Error("read failed") };
    expect(describeFailureEnglish(facts)).toEqual({
      title: "Could not read the reading library configuration",
      message: "Check that the configuration can be read. Existing settings and files are unchanged; the library will not be reset to the default location.",
      primaryLabel: "Read configuration again", action: "retry", alternatives: false,
    });
    expect(describeFailure(facts)).toMatchObject({
      title: "无法读取阅读库配置", message: "请先检查配置是否可读取。原配置和文件保持不变，不会重置为默认位置。",
      primaryLabel: "重新读取配置", action: "retry", alternatives: false,
    });
  });
  it("uses the translated identity-conflict branch only for a verified different ID at the bound path", () => {
    const conflict = { _v3WorkspaceBinding: bound, _v3WorkspaceFailure: {
      error: { code: "conflict" }, phase: "identity", workspaceIdentityConflict: true, workspaceRoot: bound.root,
    } };
    const english = describeFailureEnglish(conflict);
    expect(english.title).toBe(englishText("The reading library identity at {0} does not match the saved association", bound.root));
    expect(english.message).toBe(englishText("The folder {0} contains a different reading library identity. The saved association and all existing files are unchanged. Check the workspace identity or its original recovery operation before continuing.", bound.root));
    expect(english.primaryLabel).toBe(englishText("Check workspace identity or the original recovery operation"));
    expect(english.action).toBe("recover");
    const ordinaryIdentityFailure = describeFailure({ _v3WorkspaceBinding: bound, _v3WorkspaceFailure: {
      error: { code: "security-rejected", message: "V3 workspace identity changed" }, phase: "identity", workspaceRoot: bound.root,
    } });
    expect(ordinaryIdentityFailure.title).toBe("阅读库关联或启动仍需核对");
    expect(ordinaryIdentityFailure.title).not.toBe(chineseText("The reading library identity at {0} does not match the saved association", bound.root));
    expect(describeFailureEnglish({ _v3WorkspaceBinding: bound, _v3WorkspaceFailure: {
      error: { code: "conflict" }, phase: "identity", workspaceIdentityConflict: true, workspaceRoot: "Different/Path",
    } }).title).not.toBe(english.title);
  });

  it("prioritizes unreadable configuration and known pending work over another association", () => {
    const pending = { _v3WorkspaceSetup: { kind: "pending", locator: { root: "B/原操作" } } };
    expect(describeFailure({ ...pending, _v3WorkspaceBinding: workspaceBindingSnapshot([]) }).action).toBe("retry");
    const result = describeFailure({ ...pending, _v3WorkspaceBinding: workspaceBindingSnapshot({ v3WorkspaceBinding: { version: 999 } }) });
    expect(result.action).toBe("setup"); expect(result.message).toContain("B/原操作"); expect(result.alternatives).toBe(false);
  });
  it.each(["missing", "pending", "unreadable", "reload"])("renders one explanation/primary action and rejects retired callbacks (%s)", kind => {
    const root = element(); document.body.append(root);
    const retry = vi.fn(), dialog = vi.fn(), inspectSetup = vi.fn(), copy = vi.fn(), io = vi.fn(() => { throw new Error("unexpected IO"); });
    const plugin: any = { _v3WorkspaceBinding: bound, _v3WorkspaceFailure: { error: { code: "missing" } },
      _retryV3WorkspaceInitialization: retry, _openV3InitializationDialog: dialog, _inspectV3InterruptedWorkspaceSetup: inspectSetup,
      app: { vault: { read: io, getFiles: io } } };
    if (kind === "pending") plugin._v3WorkspaceSetup = { kind: "pending", locator: { root: "B/原操作" } };
    if (kind === "unreadable") plugin._v3WorkspaceBinding = workspaceBindingSnapshot([]);
    if (kind === "reload") plugin._v3RestoreReloadRequired = true;
    let current = true;
    const render = new Function("v3InitializationFailurePresentation", "invokeV3UiAction", "appendV3WorkspaceFailureFacts", "openV3WorkspaceRecovery", "copyV3WorkspaceDiagnostics", "Notice", "uiText",
      `${declaration("configurationBlocksData")}\n${declaration("appendV3WorkspaceRecoveryActions")}\nreturn appendV3WorkspaceRecoveryActions;`)(describeFailure, (run: () => unknown) => run(), vi.fn(), vi.fn(), copy, class {}, chineseText);
    render(plugin, root, () => current);
    expect(root.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(root.querySelectorAll(':scope > button')).toHaveLength(1);
    expect(root.querySelectorAll('.obe-initialization-primary')).toHaveLength(1);
    expect(root.querySelector('.obe-v3-binding-create')).toBeNull();
    expect(root.querySelector('.obe-initialization-other-actions') !== null).toBe(kind === "missing");
    if (kind === "reload") expect(root.querySelector('.obe-v3-workspace-retry')).toBeNull();
    expect(io).not.toHaveBeenCalled(); expect(dialog).not.toHaveBeenCalled();
    current = false; root.querySelector('button')!.click();
    expect(retry).not.toHaveBeenCalled(); expect(inspectSetup).not.toHaveBeenCalled();
  });

  it("renders localized primary and secondary actions for a same-path identity conflict", () => {
    const root = element(); document.body.append(root);
    const plugin: any = { _v3WorkspaceBinding: bound, _v3WorkspaceFailure: {
      error: { code: "conflict" }, phase: "identity", workspaceIdentityConflict: true, workspaceRoot: bound.root,
    }, app: { vault: {} } };
    const render = new Function("v3InitializationFailurePresentation", "invokeV3UiAction", "appendV3WorkspaceFailureFacts", "openV3WorkspaceRecovery", "copyV3WorkspaceDiagnostics", "Notice", "uiText",
      `${declaration("configurationBlocksData")}\n${declaration("appendV3WorkspaceRecoveryActions")}\nreturn appendV3WorkspaceRecoveryActions;`)(describeFailure, (run: () => unknown) => run(), vi.fn(), vi.fn(), vi.fn(), class {}, chineseText);
    render(plugin, root, () => true);
    expect(root.querySelector("h2")?.textContent).toBe(chineseText("The reading library identity at {0} does not match the saved association", bound.root));
    expect(root.querySelector('[role="status"]')?.textContent).toBe(chineseText("The folder {0} contains a different reading library identity. The saved association and all existing files are unchanged. Check the workspace identity or its original recovery operation before continuing.", bound.root));
    const actions = Array.from(root.querySelectorAll(":scope > button") as NodeListOf<HTMLButtonElement>);
    expect(actions.map(button => button.textContent)).toEqual([
      chineseText("Check workspace identity or the original recovery operation"), chineseText("Recheck the reading library"),
    ]);
  });
});
