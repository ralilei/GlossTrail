/// <reference types="vite/client" />
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { createI18n, uiKey } from "../src/i18n";
import { RU_UI_CATALOG } from "../src/i18n/locales/ru";
import { ZH_CN_UI_CATALOG } from "../src/i18n/locales/zh-cn";
import homeUi from "../src/home-library-ui.ts?raw";
import homeModel from "../src/home-library-model.ts?raw";
import homeHost from "../src/home-library-host.ts?raw";
import readerSettings from "../src/reader-settings-ui.ts?raw";
import epubNotes from "../src/epub-presentation-note-ui.ts?raw";
import epubPresentation from "../src/epub-presentation.ts?raw";
import localStats from "../src/local-reading-stats-ui.ts?raw";
import readingGoals from "../src/data/reading-goals.ts?raw";
import localStatsSettings from "../src/local-reading-stats-settings.ts?raw";
import localStatsCore from "../src/data/local-reading-stats.ts?raw";
import localStatsHost from "../src/local-reading-stats-host.ts?raw";
import localStatsStorage from "../src/data/obsidian-local-reading-stats.ts?raw";
import imageViewer from "../src/epub-image-viewer.ts?raw";
import backupUi from "../src/backup-restore-ui.js?raw";
import { combinedRuntimeSource as mainSource } from "./helpers/runtime-sources";

const zh: Readonly<Record<string, string>> = ZH_CN_UI_CATALOG;
const ru: Readonly<Record<string, string>> = RU_UI_CATALOG;
const sources = { homeUi, homeModel, homeHost, readerSettings, epubNotes, epubPresentation, readingGoals, localStats, localStatsSettings, imageViewer, backupUi, mainSource };
const parsed = Object.fromEntries(Object.entries(sources).map(([name, value]) => [name,
  ts.createSourceFile(`${name}.ts`, value, ts.ScriptTarget.Latest, true)])) as Record<keyof typeof sources, ts.SourceFile>;
// The pending book-count dash is punctuation, not locale-dependent copy.
const neutral = new Set(["Georgia", "Lora", "Inter", "1.4", "1.6", "1.8", "2.1", "60", "70", "80", "90", "—"]);
function literals(node: ts.Node | undefined): string[] {
  if (!node) return [];
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text ? [node.text] : [];
  if (ts.isConditionalExpression(node)) return [...literals(node.whenTrue), ...literals(node.whenFalse)];
  return [];
}
function calls(source: ts.SourceFile, names: readonly string[], index = 0): string[] {
  const result: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && names.includes(node.expression.text)) result.push(...literals(node.arguments[index]));
    ts.forEachChild(node, visit);
  }
  visit(source); return result;
}
function dictionaryValues(source: ts.SourceFile, names: readonly string[]): string[] {
  const result: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && names.includes(node.name.text) && node.initializer) {
      const value = ts.isAsExpression(node.initializer) ? node.initializer.expression : node.initializer;
      if (ts.isObjectLiteralExpression(value)) for (const property of value.properties) if (ts.isPropertyAssignment(property)) result.push(...literals(property.initializer));
    }
    ts.forEachChild(node, visit);
  }
  visit(source); return result;
}
function choiceLabels(source: ts.SourceFile, name: string, argument: number, columns: readonly number[]): string[] {
  const result: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) {
      const choices = node.arguments[argument];
      if (choices && ts.isArrayLiteralExpression(choices)) for (const row of choices.elements) {
        if (ts.isArrayLiteralExpression(row)) for (const column of columns) result.push(...literals(row.elements[column]));
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source); return result;
}
function statsErrorMessages(source: string): string[] {
  const parsed = ts.createSourceFile("statistics.ts", source, ts.ScriptTarget.Latest, true);
  const result: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && ["Error", "UnknownLocalReadingStatsValue"].includes(node.expression.text)) {
      result.push(...literals(node.arguments?.[0]));
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const name = ts.isPropertyAccessExpression(node.left) ? node.left.name.text : ts.isIdentifier(node.left) ? node.left.text : "";
      if (["error", "ownershipReason", "hostError", "startupError"].includes(name)) result.push(...literals(node.right));
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "message"
      && node.initializer && ts.isArrowFunction(node.initializer)) result.push(...literals(node.initializer.body));
    ts.forEachChild(node, visit);
  }
  visit(parsed); return result;
}
function placeholders(value: string) { return (value.match(/\{(?:\d+|[A-Za-z][A-Za-z0-9_]*)\}/g) || []).sort(); }
function covered(key: string, context: string) {
  if (neutral.has(key)) return;
  expect(Object.hasOwn(zh, key), `${context}: missing Chinese key ${key}`).toBe(true);
  expect(Object.hasOwn(ru, key), `${context}: missing Russian fallback entry ${key}`).toBe(true);
  expect(zh[key], `${context}: empty Chinese translation ${key}`).toBeTruthy();
  expect(placeholders(zh[key]), key).toEqual(placeholders(key));
  expect(placeholders(ru[key]), key).toEqual(placeholders(key));
}

describe("v1.4 unified UI Chinese catalog", () => {
  it("covers actual literal and conditional uiText/text calls in the explicitly listed UI modules", () => {
    for (const [name, source] of Object.entries(parsed)) for (const key of new Set(calls(source, ["uiText", "text"]))) covered(key, name);
  });
  it("covers indirect state/sort/tab labels, settings controls, metrics and restore-purpose choices", () => {
    const keys = [
      ...dictionaryValues(parsed.homeUi, ["statusLabels", "sortLabels"]),
      ...dictionaryValues(parsed.readerSettings, ["TAB_NAMES"]),
      ...calls(parsed.homeUi, ["action"], 1),
      ...calls(parsed.readerSettings, ["hint", "group"], 1),
      ...calls(parsed.readerSettings, ["choose"], 3),
      ...choiceLabels(parsed.readerSettings, "choose", 2, [1]),
      ...calls(parsed.localStats, ["metric"], 1),
      ...calls(parsed.localStats, ["t", "setPanelTitle"]),
      ...calls(parsed.readingGoals, ["t"]),
      ...calls(parsed.localStatsSettings, ["button"]),
      ...calls(parsed.imageViewer, ["button"], 1),
      ...calls(parsed.backupUi, ["choiceRows"], 3),
      ...choiceLabels(parsed.backupUi, "choiceRows", 2, [1, 2]),
    ];
    for (const key of new Set(keys)) covered(key, "indirect UI label");
    const reason = "Reading statistics are recording in another instance";
    expect(localStatsCore).toContain(reason); covered(reason, "statistics ownership reason");
  });
  it("covers fixed errors rendered dynamically by local statistics settings", () => {
    const keys = new Set([...statsErrorMessages(localStatsCore), ...statsErrorMessages(localStatsStorage), ...statsErrorMessages(localStatsHost)]);
    expect(keys.size).toBeGreaterThan(10);
    expect(keys.has("Reading statistics are recording in another instance")).toBe(true);
    expect(keys.has("Local reading statistics are unavailable")).toBe(true);
    expect(keys.has("Local statistics readback did not match the saved snapshot")).toBe(true);
    expect(keys.has("Safe cross-window statistics ownership is unavailable; recording is paused")).toBe(true);
    for (const key of keys) covered(key, "dynamic statistics error");
  });
  it("states the active reading scope and clear impact without old retention or backup caveats", () => {
    expect(zh["Record your reading time in this library. Turn on multi-device sync to view totals for this library across devices. Turning recording off keeps history."])
      .toBe("记录你在本库的阅读时间。开启多端同步可查看各设备的合计；关闭记录不会删除历史。");
    expect(zh["Totals combine reading time for this library across devices. Reading on two devices at once counts both. Time is approximate and pauses while viewing statistics, after leaving the book, or after five minutes without a reading action."])
      .toContain("合计各设备阅读本库的时间");
    expect(zh["Clear reading time and goal history on this device for the current library? Goals and recording settings stay; books and reading data are unchanged."])
      .toBe("清除本机当前阅读库的阅读时长和目标历史？每日目标与记录开关保留；书籍、札记、高亮、书签和阅读位置不变。");
    expect(Object.values(zh).join(" ")).not.toMatch(/近 90|90 个本地日期|不参与同步或备份/);
    for (const key of ["Local statistics preference was not saved", "Device-local statistics were not saved", "Device-local statistics preference was not saved"]) {
      expect(zh[key]).toMatch(/^无法确认.*已保存$/);
    }
    expect(zh["Local statistics have not been saved yet"]).toBe("本机统计尚未保存");
    expect(zh["Local statistics could not be saved. Your reading assets were not changed."]).toBe("无法确认本机统计已保存，阅读资产未更改。");
  });
  it("keeps positional values intact and names attached notes as a subset of highlights", () => {
    const i18n = createI18n({ initialLocale: "zh-CN", uiCatalogs: { "zh-CN": zh } });
    expect(i18n.uiText("{0} highlights, including {1} with notes", 12, 3)).toBe("12 条高亮，其中 3 条有札记");
    expect(i18n.uiText("Read {0}: {1}", "书名", "第二章")).toBe("阅读《书名》：第二章");
    expect(i18n.uiText("{0} matching books{1}", 4, i18n.uiText(" · partial results"))).toBe("找到 4 本图书 · 部分结果");
    expect(i18n.uiText("New books added: {0} · Existing books restored: {1} · Already present: {2} · Needs review: {3} · Not processed: {4}", 1, 2, 3, 4, 5))
      .toBe("已新增 1 本 · 已恢复已有书籍 2 本 · 已存在 3 本 · 需核对 4 本 · 未处理 5 本");
  });
  it("never translates a prepared or shared backup as a confirmed durable save", () => {
    const saved = zh["Backup saved and independently verified"], prepared = zh["Backup file prepared; waiting to save or share"], shared = zh["Handed to system share; final saving is not confirmed"];
    expect(saved).toContain("已保存"); expect(saved).toContain("独立验证");
    expect(prepared).toContain("等待保存或分享"); expect(prepared).not.toContain("已保存");
    expect(shared).toContain("最终保存尚未确认"); expect(shared).not.toContain("已保存");
    const handoff = zh["The panel prepares and verifies a ZIP, then opens the system save or share interface if the device allows it. System sharing does not confirm final saving."];
    expect(handoff).toContain("设备允许时直接打开");
    expect(handoff).toContain("不代表文件已保存");
    expect(zh["Closing this panel does not stop the task."]).toBe("关闭此面板不会停止任务。");
  });
  it("distinguishes authored EPUB notes from the canonical Markdown book note and attached user notes", () => {
    expect(zh["Book note"]).toBe("原书注释"); expect(zh["Close book note"]).toBe("关闭原书注释");
    expect(zh["Note target unavailable"]).toBe("注释目标暂不可用"); expect(zh["View large image"]).toBe("查看大图");
    expect(zh["Open book note"]).toBe("打开本书笔记"); expect(zh["With notes"]).toBe("含札记");
    expect(zh["Want to read"]).toBe("欲读"); expect(zh["Completed"]).toBe("已读完"); expect(zh["Previously read"]).toBe("之前读过");
  });
  it("resolves the actual E-ink theme label without aliasing legacy keys", () => {
    expect(choiceLabels(parsed.readerSettings, "choose", 2, [1])).toContain("E-ink");
    expect(uiKey("E-ink")).toBe("E-ink");
    const expectations = [
      ["en", "E-ink"],
      ["ru", "E-ink"],
      ["zh-CN", "墨水屏"],
    ] as const;
    for (const [locale, theme] of expectations) {
      const i18n = createI18n({ initialLocale: locale, uiCatalogs: { ru, "zh-CN": zh } });
      expect(i18n.uiText("E-ink")).toBe(theme);
      expect(i18n.uiText(uiKey("E-ink"))).toBe(theme);
    }
  });
  it("preserves reviewed keys, font names and full Russian/Chinese localization coverage", () => {
    const english = createI18n({ uiCatalogs: { ru, "zh-CN": zh } }), russian = createI18n({ initialLocale: "ru", uiCatalogs: { ru, "zh-CN": zh } });
    for (const key of ["Home", "Import books", "Pagination", "Search library", "Library actions", "Handed to system share; final saving is not confirmed"]) {
      expect(english.uiText(key)).toBe(key);
      expect(russian.uiText(key)).not.toBe(key);
    }
    expect(russian.uiText("Reading statistics")).toBe("Статистика чтения");
    expect(zh.Library).toBe("书库");
    expect(zh["Currently reading books"]).toBe("在读"); expect(ru["Currently reading books"]).toBe("Читаю сейчас");
    expect(zh["{0} · {1}"]).toBe("{0} · {1}"); expect(ru["{0} · {1}"]).toBe("{0} · {1}");
    const untranslatedRu = Object.entries(ru).filter(([k, v]) => k === v && k !== "E-ink" && /[A-Za-z]{2,}/.test(k));
    expect(untranslatedRu).toEqual([["GlossTrail", "GlossTrail"]]);
    expect(zh.GlossTrail).toBe("循页");
    const chinese = createI18n({ initialLocale: "zh-CN", uiCatalogs: { "zh-CN": zh } });
    for (const key of neutral) expect(chinese.uiText(key)).toBe(key);
    expect(russian.uiText("Missing new diagnostic {0}", 3)).toBe("Missing new diagnostic 3");
    expect(Object.keys(zh)).toEqual(Object.keys(ru));
  });
});
