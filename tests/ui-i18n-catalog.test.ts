/// <reference types="vite/client" />

import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { combinedRuntimeSource as mainSource, findRuntimeClass } from "./helpers/runtime-sources";
import backupRestoreUiSource from "../src/backup-restore-ui.js?raw";
import bookRecordImportUiSource from "../src/book-record-import-ui.ts?raw";
import initializationUiSource from "../src/initialization-ui.ts?raw";
import initializationSampleUiSource from "../src/initialization-sample-ui.ts?raw";
import { READER_LOADING_TEXT_KEYS } from "../src/reader-loading";
import { createI18n, setUiLocale } from "../src/i18n";
import { uiResultMessage } from "../src/v3-reader-orchestration";
import { RU_CONTENT_CATALOG } from "../src/i18n/content/ru";
import { RU_UI_CATALOG } from "../src/i18n/locales/ru";
import { ZH_CN_UI_CATALOG } from "../src/i18n/locales/zh-cn";
import { INITIALIZATION_RU_UI_CATALOG, INITIALIZATION_ZH_CN_UI_CATALOG } from "../src/i18n/locales/initialization";

const uiCatalog: Readonly<Record<string, string>> = RU_UI_CATALOG;
const zhCatalog: Readonly<Record<string, string>> = ZH_CN_UI_CATALOG;
const contentCatalog: Readonly<Record<string, string>> = RU_CONTENT_CATALOG;
// G4 adds source/note availability and external-file feedback without changing earlier keys.
// Workspace association, technical-explorer, recovery confirmation, and dynamic status copy add 54 keys.
// v1.4 adds 288 Chinese UI keys; their Russian entries preserve the existing English fallback.
// Phase 1 V3 cleanroom pruned 483 removed-legacy UI keys; Phase 5 pruned dead overlapping legacy entries and integrated the 124 clean-room entries.
// The registered guide command and S3A's disabled-workspace message are public UI keys.
// Include the saved-tab workspace warning in both UI catalogs.
// Backup and restore provide 14 singular message forms.
// Three confirmation strings for legacy repeated scroll positions.
const uiKeyCount = 1881;
const mainFile = ts.createSourceFile(
  "src/main.js",
  mainSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.JS,
);
const backupRestoreUiFile = ts.createSourceFile(
  "src/backup-restore-ui.js",
  backupRestoreUiSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.JS,
);
const initializationUiFile = ts.createSourceFile("src/initialization-ui.ts", initializationUiSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const initializationSampleUiFile = ts.createSourceFile("src/initialization-sample-ui.ts", initializationSampleUiSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

function own(catalog: Readonly<Record<string, string>>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(catalog, key);
}

function placeholders(value: string): number[] {
  const result: number[] = [];
  const pattern = /\{(\d+)\}/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value)) !== null) result.push(Number(match[1]));
  return result.sort((left, right) => left - right);
}

function allPlaceholders(value: string): string[] {
  const result: string[] = [];
  const pattern = /\{(?:\d+|[A-Za-z][A-Za-z0-9_]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value)) !== null) result.push(match[0]);
  return result.sort();
}

function structureTokens(value: string): string[] {
  const tokens = value.match(/<\/?[A-Za-z][^>]*>|\[\[|\]\]|\*\*|^#{1,6}(?=\s|$)|^>\s?/gm) || [];
  const lineBreaks = value.match(/\n/g)?.length || 0;
  return [...tokens, `line-breaks:${lineBreaks}`].sort();
}

function findFunction(name: string): ts.FunctionDeclaration {
  let found: ts.FunctionDeclaration | undefined;
  function visit(node: ts.Node): void {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
    if (!found) ts.forEachChild(node, visit);
  }
  visit(mainFile);
  if (!found) throw new Error(`Function not found: ${name}`);
  return found;
}

function findClassExpression(name: string): ts.ClassDeclaration | ts.ClassExpression {
  return findRuntimeClass(mainFile, name);
}

function findMethod(classNode: ts.ClassDeclaration | ts.ClassExpression, name: string): ts.MethodDeclaration {
  const method = classNode.members.find(
    (member): member is ts.MethodDeclaration => ts.isMethodDeclaration(member)
      && member.name
      && ts.isIdentifier(member.name)
      && member.name.text === name,
  );
  if (!method) throw new Error(`Method not found: ${name}`);
  return method;
}

function collectCalls(node: ts.Node, functionName: string): ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  function visit(current: ts.Node): void {
    if (
      ts.isCallExpression(current)
      && ts.isIdentifier(current.expression)
      && current.expression.text === functionName
    ) {
      calls.push(current);
    }
    ts.forEachChild(current, visit);
  }
  visit(node);
  return calls;
}

function literalStrings(expression: ts.Expression): string[] {
  if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) return [expression.text];
  if (ts.isConditionalExpression(expression)) return [...literalStrings(expression.whenTrue), ...literalStrings(expression.whenFalse)];
  if (ts.isParenthesizedExpression(expression)) return literalStrings(expression.expression);
  return [];
}

function initializationUiTextKeys(): string[] {
  const keys: string[] = [];
  for (const source of [initializationUiFile, initializationSampleUiFile]) {
    for (const name of ["text", "report", "button"]) {
      for (const call of collectCalls(source, name)) {
        if (call.arguments[0]) keys.push(...literalStrings(call.arguments[0]));
      }
    }
    function visit(node: ts.Node): void {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
        && ["addKey", "openKey", "enterKey"].includes(node.name.text) && node.initializer) keys.push(...literalStrings(node.initializer));
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && ts.isIdentifier(node.left) && ["addKey", "openKey", "enterKey"].includes(node.left.text)) keys.push(...literalStrings(node.right));
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return Array.from(new Set(keys.filter(Boolean)));
}

function findVariable(name: string): ts.VariableDeclaration {
  let found: ts.VariableDeclaration | undefined;
  function visit(node: ts.Node): void {
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.name.text === name
    ) {
      found = node;
    }
    if (!found) ts.forEachChild(node, visit);
  }
  visit(mainFile);
  if (!found) throw new Error(`Variable not found: ${name}`);
  return found;
}

function literalArgument(call: ts.CallExpression): string | null {
  const first = call.arguments[0];
  return first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))
    ? first.text
    : null;
}

function lineOf(node: ts.Node): number {
  return mainFile.getLineAndCharacterOfPosition(node.getStart(mainFile)).line + 1;
}

const MISSING_ENGLISH_EXPECTATIONS = Object.freeze({
  "Book note missing; highlight records were kept.": "Заметка книги отсутствует; технические записи выделений сохранены.",
  "Book note moved to an unsupported location; restore its original path.": "Заметка книги перемещена в неподдерживаемое место; восстановите исходный путь.",
  "Book note could not be verified; highlight records were kept.": "Не удалось проверить заметку книги; технические записи выделений сохранены.",
  "{0} highlight records in the last verified book data. Restore the note to its original path, then refresh.": "В последних проверенных данных книги — {0} записей выделений. Восстановите заметку по исходному пути, затем обновите.",
  "Book source changed; notes and saved positions were kept.": "Исходный файл книги изменён; заметки и сохранённые позиции сохранены.",
  "Book source missing; notes and saved positions were kept.": "Исходный файл книги отсутствует; заметки и сохранённые позиции сохранены.",
  "Could not process external file change: {0}": "Не удалось обработать внешнее изменение файла: {0}",
  "GlossTrail uses the selected reading library folder and keeps older book data intact.": "GlossTrail использует выбранную папку библиотеки и сохраняет прежние данные книг.",
  "Delete highlight": "Удалить выделение",
  Display: "Вид",
  "Reading mode": "Как листать",
  Scrolling: "Прокрутка",
  Auto: "Авто",
  "Delete book?": "Удалить книгу?",
  "“{0}” will be removed from the vault along with its reading progress and highlights. The book note will remain.": "Из хранилища будут удалены «{0}», позиция чтения и выделения. Файл заметки останется.",
  "Removed {0}": "Удалено: {0}",
  "Book deletion failed": "Не удалось удалить книгу",
  "Delete book": "Удалить книгу",
});

const COLLISION_EXPECTATIONS = Object.freeze({
  "Page navigation": "Листание",
});

it("preserves the reviewed translations for singular and plural backup counts", () => {
  const backupCounts = [
    ["Package: {0} · {1} book", "Package: {0} · {1} books"],
    ["{0} · {1} book", "{0} · {1} books"],
    ["{0} file", "{0} files"],
    ["Restore {0} original", "Restore {0} originals"],
    ["Original book files included: {0} for {1} book record. A package does not imply that other Vault books are present.",
      "Original book files included: {0} for {1} book records. A package does not imply that other Vault books are present."],
    ["Checked {0} file. {1}", "Checked {0} files. {1}"],
    ["Preserved {0} selected file without changing the originals.", "Preserved {0} selected files without changing the originals."],
    ["Showing the first {0} file of {1}.", "Showing the first {0} files of {1}."],
    ["Checked {0} of {1} book", "Checked {0} of {1} books"],
    ["Processed {0} of {1} book", "Processed {0} of {1} books"],
    ["{0} of {1} file", "{0} of {1} files"],
    ["{0} of {1} byte", "{0} of {1} bytes"],
    ["{0} ({1} byte)", "{0} ({1} bytes)"],
    ["byte", "bytes"],
  ] as const;
  for (const catalog of [uiCatalog, zhCatalog]) {
    for (const [singular, plural] of backupCounts) {
      expect(catalog[singular], singular).toEqual(catalog[plural]);
      expect(catalog[singular], singular).toBeTruthy();
      expect(catalog[singular], singular).not.toEqual(singular);
    }
  }
});

describe("production Russian catalogs", () => {
  it("has the reviewed UI, content, and shared key counts", () => {
    const uiKeys = Object.keys(RU_UI_CATALOG);
    const contentKeys = Object.keys(RU_CONTENT_CATALOG);
    const sharedKeys = uiKeys.filter((key) => own(RU_CONTENT_CATALOG, key));

    expect(uiKeys).toHaveLength(uiKeyCount);
    expect(contentKeys).toEqual([
      "\n\n— from [[{0}]]", " *(p. {0})*", "## Notes from highlights", "## Quotes", ", p. {0}",
      "Note", "{0} — p. {1}", "— from [[{0}]], p. {1}", "↪ to this spot in the book",
    ]);
    expect(sharedKeys).toEqual(["Note"]);
    expect(RU_UI_CATALOG).not.toBe(RU_CONTENT_CATALOG);
    expect(Object.isFrozen(RU_UI_CATALOG)).toBe(true);
    expect(Object.isFrozen(RU_CONTENT_CATALOG)).toBe(true);
  });

  it("keeps initialization and sample UI source keys translated in both plugin locales", () => {
    expect(Object.keys(INITIALIZATION_ZH_CN_UI_CATALOG)).toHaveLength(167);
    expect(Object.keys(INITIALIZATION_RU_UI_CATALOG)).toHaveLength(167);
    const keys = initializationUiTextKeys();
    expect(keys.length).toBeGreaterThan(50);
    for (const key of keys) for (const catalog of [uiCatalog, zhCatalog]) {
      expect(own(catalog, key), key).toBe(true);
      expect(catalog[key]).not.toBe(key);
      expect(placeholders(catalog[key]), key).toEqual(placeholders(key));
    }
    expect(zhCatalog["Set up a reading library"]).toBe("设置阅读库");
    expect(zhCatalog["Reading library location"]).toBe("书库位置");
    expect(zhCatalog["Existing library location: {0}"]).toBe("已有书库位置：{0}");
    expect(zhCatalog["Library location: {0} · Change"]).toBe("书库位置：{0} · 更改");
    expect(zhCatalog["Back to library"]).toBe("返回书库");
    expect(zhCatalog["Return to the library"]).toBe("返回书库");
    expect(zhCatalog["Open library"]).toBe("打开书库");
    expect(zhCatalog["Open Library"]).toBe("打开书库");
    expect(zhCatalog["Open reading library"]).toBe("打开书库");
    const sampleSource = keys.find((key) => key.startsWith("An original short story about a river bend"));
    expect(zhCatalog[sampleSource ?? ""]).toEqual(expect.stringContaining("循页（GlossTrail）"));
    expect(zhCatalog["Could not verify the reading library association. Check the configuration first."]).toBe("无法确认阅读库关联，请先检查配置。");
    expect(zhCatalog["No reading library is associated yet."]).toBe("尚未关联阅读库。");
    expect(zhCatalog["Create a reading library elsewhere"]).toBe("在其他位置建立阅读库");
    expect(zhCatalog["Add a sample book"]).toBe("添加样书");
    expect(zhCatalog["Choose a folder in the current Vault"]).toBe("选择当前 Vault 内的文件夹");
    expect(zhCatalog["Current Vault"]).toBe("当前 Vault");
  });

  it("has exactly the same frozen UI key set as the Russian UI catalog", () => {
    expect(Object.keys(ZH_CN_UI_CATALOG)).toHaveLength(uiKeyCount);
    expect(Object.keys(ZH_CN_UI_CATALOG)).toEqual(Object.keys(RU_UI_CATALOG));
    const staleBook = "This book changed. Reopen its backup menu.";
    expect(zhCatalog[staleBook]).toContain("备份菜单");
    expect(uiCatalog[staleBook]).toContain("меню резервного копирования");
    const staleExport = "The selected backup changed. Select it again before exporting.";
    expect(zhCatalog[staleExport]).toContain("导出");
    expect(uiCatalog[staleExport]).toContain("экспортом");
    const wrongWorkspace = "This saved reader tab belongs to an unavailable reading library. Open the book from its Library.";
    const confirmLibrary = "This old tab did not save its library. Only open book {0} here if {1} is the original library. Otherwise, reopen it from the original Library.";
    expect(zhCatalog[confirmLibrary]).toContain("原阅读库");
    expect(uiCatalog[confirmLibrary]).toContain("исходная библиотека");
    expect(zhCatalog["Open in this library"]).toBe("在此阅读库中打开");
    expect(uiCatalog["Open in this library"]).toBe("Открыть в этой библиотеке");
    expect(zhCatalog[wrongWorkspace]).toContain("阅读标签页");
    expect(uiCatalog[wrongWorkspace]).toContain("вкладка");
    expect(Object.isFrozen(ZH_CN_UI_CATALOG)).toBe(true);
    expect(zhCatalog["Open the guide"]).toBe("打开阅读指南");
    expect(uiCatalog["Open the guide"]).toBe("Открыть руководство");
  });

  it("localizes in-plugin EPUB recovery and manual guidance when safe copying is not supported", () => {
    for (const catalog of [ZH_CN_UI_CATALOG, RU_UI_CATALOG]) {
      for (const key of ["Restore original EPUB", "Original EPUB restored.", "The original EPUB is already in place and verified.",
        "Original EPUB restored. A temporary copy may remain in workspace/artifacts.",
        "This vault cannot confirm a safe, no-overwrite copy. The original EPUB was not placed.",
        "If the destination is empty, copy the exact original EPUB to {0} without overwriting any file. Then refresh the list.",
        "Restore from the library’s verified full backup", "Restoring the original EPUB from the library backup…"]) expect(own(catalog, key)).toBe(true);
      expect(own(catalog, "Check the file I placed")).toBe(false);
    }
  });

  it("localizes the deletion menu and errors but leaves the prompt to Obsidian", () => {
    for (const catalog of [zhCatalog, uiCatalog]) {
      expect(own(catalog, "Delete original file")).toBe(true);
      expect(own(catalog, "Obsidian could not confirm the result. Check the original file.")).toBe(true);
      expect(own(catalog, "Preparing and verifying the backup…")).toBe(false);
    }
    expect(zhCatalog["Delete original file"]).toBe("删除原文件");
  });

  it("localizes invalid Book metadata errors in both plugin locales", () => {
    expect(uiCatalog["Book metadata is invalid"]).toBe("Метаданные книги недействительны");
    expect(zhCatalog["Book metadata is invalid"]).toBe("书籍元数据无效");
  });

  it("localizes Home Library new-book and unknown-progress labels", () => {
    expect(zhCatalog["Reading wishlist"]).toBe("欲读清单");
    expect(zhCatalog["Want to read"]).toBe("欲读");
    expect(zhCatalog["New"]).toBe("新增");
    expect(zhCatalog["Reading progress unavailable"]).toBe("阅读进度未知");
    expect(uiCatalog["New"]).not.toBe("New");
    expect(uiCatalog["Reading progress unavailable"]).not.toBe("Reading progress unavailable");
    expect(uiCatalog["New"]).toMatch(/[А-Яа-яЁё]/);
    expect(uiCatalog["Reading progress unavailable"]).toMatch(/[А-Яа-яЁё]/);
  });

  it("localizes the native Library filter groups and options", () => {
    for (const key of ["Reset", "Reading status", "Record status", "All", "Currently reading books", "Want to read",
      "Completed", "With notes", "Original unavailable"]) for (const catalog of [zhCatalog, uiCatalog]) {
      expect(catalog[key]?.trim().length, key).toBeGreaterThan(0);
    }
    expect(zhCatalog["Reset"]).toBe("重置");
    expect(zhCatalog["Reading status"]).toBe("阅读状态");
    expect(zhCatalog["Record status"]).toBe("记录状态");
  });

  it("localizes the Vault import drawer and its explicit outcome copy", () => {
    const keys = [
      "Search your library", "Display settings", "Reset", "{0} books{1}", "{0} filters", "Hide keyboard",
      "Import paused: {0} accepts only .epub files directly in that folder. Move {1} outside that folder, then refresh and retry.",
      "Import paused: could not verify the library folder {0}. Check the folder, then refresh and retry.",
      "Backup verified; no restore has been performed.", "Restore impact checked; waiting for confirmation.",
      "Candidate files: {0}", "Import results: {0} successful, {1} failed. Only failed files remain selected.", "Retry failed files",
      "Clear all filters", "Close search", "Display and management", "Manage", "Sort", "Close removed books and saved records",
      "Start typing a title or author to search.", "Try another search or clear filters to browse more books.",
      "Could not import EPUB: the file may be invalid, incomplete, or missing required metadata.",
      "Book metadata is invalid",
      "The reading library association is saved",
      "Obsidian has not indexed the saved reading library yet. Recheck the original location when its files appear in Obsidian.",
      "Filter", "Display mode", "Import from Vault", "Close Vault import",
      "Choose files not yet imported into the library.", "Search Vault files", "No unimported EPUB files found.",
      "No files match your search.", "Change or clear the Vault search to see files.", "Select {0}", "Selected {0} files",
      "Import", "Importing…", "Some selected files are no longer available. The list was refreshed.",
      "Could not verify selected files. Refresh the list before importing.",
      "Import stopped after {0} confirmed files. Remaining selections were kept.",
      "Files were imported, but the library could not be refreshed: {0}", "Import cancelled."];
    for (const key of keys) for (const catalog of [zhCatalog, uiCatalog]) {
      expect(own(catalog, key), key).toBe(true);
      expect(catalog[key].trim().length, key).toBeGreaterThan(0);
      expect(placeholders(catalog[key]), key).toEqual(placeholders(key));
    }
    expect(zhCatalog["Import from Vault"]).toBe("从 Vault 导入");
    expect(zhCatalog["Selected {0} files"]).toBe("已选 {0} 个文件");
    expect(zhCatalog["Import cancelled."]).toBe("已取消导入。");
  });

  it("localizes the sample-import action, removed-record section, and explicit source choice", () => {
    const keys = ["Import sample book", "Removed books and saved records",
      "Open removed books and saved records in the library.", "Saved records without an EPUB",
      "Files for removed books", "Workspace files available for deletion",
      "Choose a source file", "Choose a source file for {0}",
      "The selected source is no longer available. Choose a current path.",
      "Choose a source file before importing."];
    for (const key of keys) for (const catalog of [uiCatalog, zhCatalog]) {
      expect(own(catalog, key), key).toBe(true);
      expect(catalog[key].trim().length, key).toBeGreaterThan(0);
      expect(placeholders(catalog[key]), key).toEqual(placeholders(key));
    }
    expect(zhCatalog["Import sample book"]).toBe("导入样书");
    expect(zhCatalog["Choose a source file for {0}"]).toContain("{0}");
  });

  it("translates the reading-record dialog, including conditional action labels and warnings", () => {
    const source = ts.createSourceFile("dialog.ts", bookRecordImportUiSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const check = (expression: ts.Expression): void => {
      if (ts.isConditionalExpression(expression)) { check(expression.whenTrue); check(expression.whenFalse); return; }
      if (!ts.isStringLiteral(expression)) return;
      for (const catalog of [zhCatalog, uiCatalog]) {
        const key = expression.text;
        expect(own(catalog, key), key).toBe(true);
        expect(catalog[key].trim(), key).not.toBe("");
        expect(placeholders(catalog[key]), key).toEqual(placeholders(key));
      }
    };
    for (const call of collectCalls(source, "uiText")) check(call.arguments[0]);
    expect(zhCatalog["Choose external backup ZIP"]).toBe("选择外部备份ZIP");
    expect(zhCatalog["No Vault backup found"]).toBe("未识别到仓库中备份");
    expect(zhCatalog["Choose a Vault backup"]).toBe("选择此仓库中的备份");
  });

  it("adds translated removal, membership, missing-book and backup labels to both catalogs", () => {
    const keys = ["Back to book list", "There are no items in this list yet.", "Pending import", "Your library is empty",
      "Open the Pending import tab in the library.",
      "Books with unknown membership are hidden until the library check finishes.",
      "Reading states are being checked. Some groups may be incomplete.",
      "Library and reading states are being checked. Some groups may be incomplete.",
      "{0} was moved out of your library.", "Undo removing {0}", "Remove from library", "Put back in library",
      "Back up this book", "Back up reading data",
      "This book is removed from your library; its saved reading data is retained.",
      "The original book is unavailable; a backup can include saved reading data only."];
    for (const key of keys) {
      expect(own(uiCatalog, key), key).toBe(true); expect(own(zhCatalog, key), key).toBe(true);
      expect(placeholders(uiCatalog[key])).toEqual(placeholders(key));
      expect(placeholders(zhCatalog[key])).toEqual(placeholders(key));
    }
    expect(zhCatalog["Pending import"]).toBe("待入库");
    expect(zhCatalog["Remove from library"]).toBe("移出书库");
    expect(zhCatalog["Put back in library"]).toBe("放回书库");
    expect(zhCatalog["Back up reading data"]).toBe("备份阅读数据");
    expect(zhCatalog["{0} was moved out of your library."]).toBe("《{0}》已从书库移出。");
  });

  it("localizes the existing Not imported view, candidate scan states and record recovery copy", () => {
    const keys = ["Refresh list", "Files and saved records found outside the active library.",
      "Scanning book files…", "Candidate scan was cancelled. Refresh the list to try again.", "Could not scan book files: {0}",
      "Could not scan book files.", "Partial scan: some files could not be checked.", "Scan issue at {0}: {1}", "Scan issue: {0}",
      "The scan request was invalid", "The workspace folder could not be checked", "Library records are incomplete",
      "A library record could not be checked", "A book-file entry could not be checked", "An unsafe book-file path was skipped",
      "Book files could not be listed", "A book file could not be read", "A file could not be verified", "A file changed during the scan",
      "The book-file index changed during the scan", "The library changed during the scan", "No confirmed candidates",
      "Only items confirmed by the scan are shown.", "No unimported books found.", "The library and workspace files are up to date.",
      "{0} items found", "EPUB file found", "Original missing", "Original changed", "{0} copies contain the same verified EPUB.",
      "View saved reading records for {0}", "View saved reading records", "Import original EPUB", "Import {0}",
      "The file changed. Refresh the list and try again.", "Could not verify the operation result.", "The reading workspace could not be verified.",
      "The original EPUB is in place, but adding the book to the library was not confirmed. Refresh and check the book.",
      "Reading records deleted.", "Deletion stopped. Confirmed removed: {0}. Not confirmed removed: {1}. Refresh the list before continuing.",
      "The original EPUB for {0} will be checked before the book is put back in the library. Your notes and reading progress will not change.",
      "To place the original EPUB yourself, use your file manager to copy it to {0} without replacing any file.",
      "Verify the placed EPUB", "No EPUB was found at the registered path."];
    for (const key of keys) {
      expect(own(uiCatalog, key), key).toBe(true); expect(own(zhCatalog, key), key).toBe(true);
      expect(uiCatalog[key]).not.toBe(key); expect(zhCatalog[key]).not.toBe(key);
      expect(placeholders(zhCatalog[key])).toEqual(placeholders(key));
    }
    expect(zhCatalog["Pending import"]).toBe("待入库");
  });

  it("distinguishes pending memory changes and read-only backup sources from durable saves", () => {
    const keys = ["Changes waiting to save", "Saving changes…", "Could not save changes; pending changes were kept",
      "Highlight waiting to save", "Save pending changes", "Discard unsaved change", "Pending changes",
      "Backup source verified and selected", "Keep a backup copy in this Vault (advanced)",
      "Select the original backup source again after restarting the plugin.", "Read-only backup note preview", "Close preview",
      "The backup source was verified without creating a Vault copy. Select books or restore below."];
    for (const catalog of [uiCatalog, zhCatalog]) for (const key of keys) {
      expect(own(catalog, key)).toBe(true); expect(catalog[key]).not.toBe(key);
    }
    expect(zhCatalog["Changes waiting to save"]).not.toBe(zhCatalog["Highlight saved"]);
    expect(zhCatalog["Could not save changes; pending changes were kept"]).toContain("本次会话");
    expect(zhCatalog["Read-only backup note preview"]).toContain("只读");
  });

  it("HLR-I18N separates preparing, checking, committed and presentation feedback in both catalogs", () => {
    const keys = ["Preparing highlight…", "Checking highlight…", "Highlight saved; display is updating…",
      "Highlight saved; display could not be confirmed"];
    for (const catalog of [uiCatalog, zhCatalog]) {
      const values = keys.map(key => {
        expect(own(catalog, key)).toBe(true);
        expect(catalog[key].trim().length).toBeGreaterThan(0);
        expect(catalog[key]).not.toBe(key);
        expect(catalog[key].match(/\{\d+\}/g) || []).toEqual([]);
        return catalog[key];
      });
      expect(new Set(values).size).toBe(4);
      expect(values[0]).not.toBe(catalog["Changes waiting to save"]);
      expect(values[0]).not.toBe(catalog["Saving changes…"]);
    }
    expect(zhCatalog[keys[0]]).not.toContain("已保存");
    expect(zhCatalog[keys[1]]).not.toContain("已保存");
    expect(zhCatalog[keys[2]]).toContain("已保存");
    expect(zhCatalog[keys[3]]).toContain("未能确认显示");
  });

  it("localizes the visible note label, draft state and keyboard help without claiming a save", () => {
    const keys = ["My note", "Not saved yet", "Your edits are kept in this panel.",
      "Ctrl / ⌘ + Enter to save; Esc to return."];
    for (const catalog of [uiCatalog, zhCatalog]) for (const key of keys) {
      expect(own(catalog, key)).toBe(true); expect(catalog[key]).not.toBe(key);
    }
    expect(zhCatalog["My note"]).toBe("我的札记");
    expect(zhCatalog["Not saved yet"]).toBe("尚未保存");
    expect(zhCatalog[keys[2]]).not.toBe(zhCatalog["Note saved"]);
    expect(zhCatalog[keys[2]]).not.toBe(zhCatalog["Could not save the note"]);
  });

  it("distinguishes externally saved backups from temporary files and system handoff", () => {
    const keys = ["Backup saved and verified", "Choose location and back up", "Choose location and back up saved data only",
      "Choose where to save or share", "No permanent backup folder was created in this Vault.",
      "The ZIP backup was saved and verified at the selected location.",
      "The verified ZIP is prepared temporarily. Choose a system destination to save or share it.",
      "System saving was cancelled. The verified backup is still ready to save or share.",
      "The selected destination may contain an incomplete file. It was not confirmed as a backup.",
      "The selected contents exceed the ZIP size or entry limits. Nothing was silently skipped.",
      "This device does not provide a supported file destination or temporary file sharing capability.",
      "Create backup folder in this Vault (advanced)"];
    for (const catalog of [uiCatalog, zhCatalog]) for (const key of keys) {
      expect(own(catalog, key)).toBe(true); expect(catalog[key]).not.toBe(key);
    }
    expect(zhCatalog["Backup saved and verified"]).not.toBe(zhCatalog["Backup file ready to save"]);
    expect(zhCatalog["Choose location and back up"]).toBe("选择位置并备份");
  });

  it("localizes V3 quote labels and keeps missing links distinct from clipboard failure", () => {
    const keys = ["Quote copied ✓ — no return link is available", "Note:", "Return to text",
      "This quote is no longer available. Select the passage again.", "“{0}”"];
    for (const catalog of [uiCatalog, zhCatalog]) for (const key of keys) {
      expect(own(catalog, key)).toBe(true); expect(catalog[key]).not.toBe(key);
    }
    expect(zhCatalog["Copy as quote"]).toBe("复制为引文");
    expect(zhCatalog["Note:"]).toBe("札记："); expect(zhCatalog["Return to text"]).toBe("返回原文");
    expect(zhCatalog["“{0}”"]).toBe("《{0}》");
    expect(zhCatalog[keys[0]]).not.toBe(zhCatalog["Could not copy"]);
  });

  it("localizes selection management without suggesting an implemented share action", () => {
    const keys = ["Select records", "Cancel selection", "Share (planned)", "Selected: {0}", "Select bookmarks",
      "Select highlights", "Deleting selected records…", "Delete selected records", "Today", "Yesterday", "The day before yesterday",
      "Page {0} of {1}", "Page {0} of {1} · {2}%", "Reading position unavailable", "Select record", "Delete {0} selected records?",
      "Attached notes will also be deleted. This cannot be undone.", "This cannot be undone.",
      "Deleted {0}; awaiting confirmation or recovery {1}; not processed {2}", "Deletion saved, but the current list could not be refreshed",
      "Section {0} (no chapter title in this book)", "Highlight saved at the end; existing Markdown order was kept"];
    for (const key of keys) {
      expect(own(uiCatalog, key), key).toBe(true); expect(own(zhCatalog, key), key).toBe(true);
      expect(uiCatalog[key]).not.toBe(key); expect(zhCatalog[key]).not.toBe(key);
      expect(placeholders(uiCatalog[key])).toEqual(placeholders(key));
      expect(placeholders(zhCatalog[key])).toEqual(placeholders(key));
    }
    expect(zhCatalog["Share (planned)"]).toBe("分享（规划中）");
  });

  it("localizes every loading-surface control and the one-shot soft-timeout feedback", () => {
    expect(READER_LOADING_TEXT_KEYS).toHaveLength(5);
    for (const key of READER_LOADING_TEXT_KEYS) {
      expect(own(uiCatalog, key), key).toBe(true); expect(own(zhCatalog, key), key).toBe(true);
      expect(uiCatalog[key]).not.toBe(key); expect(zhCatalog[key]).not.toBe(key);
      expect(placeholders(uiCatalog[key])).toEqual(placeholders(key));
      expect(placeholders(zhCatalog[key])).toEqual(placeholders(key));
    }
    expect(zhCatalog[READER_LOADING_TEXT_KEYS[1]]).toContain("30 秒");
    expect(zhCatalog["Continue waiting"]).toBe("继续等待");
    expect(zhCatalog["Retry"]).toBe("重试");
  });

  it("localizes backlink failure classifications in both UI catalogs", () => {
    const keys = ["Invalid book-note link", "This link belongs to another workspace", "The reader is unavailable",
      "The highlight is not available in a consistent state", "Book data could not be verified",
      "Book data changed while opening the highlight", "Opening the highlight was cancelled", "Book data is incomplete",
      "Could not open the highlight", "The highlight location is unavailable"];
    for (const key of keys) {
      expect(own(RU_UI_CATALOG, key), key).toBe(true);
      expect(own(ZH_CN_UI_CATALOG, key), key).toBe(true);
      expect(uiCatalog[key]).not.toBe(zhCatalog[key]);
    }
  });

  it("G4 navigation localizes the shared return, missing TOC and distinct typed target feedback", () => {
    const keys = ["Back to previous location", "Unavailable: target is missing",
      "Only an approximate location was found; navigation was not changed",
      "Several possible locations were found; navigation was not changed", "Navigation target is missing",
      "Book source changed; navigation was not changed", "Book source is missing; navigation was not changed"];
    for (const key of keys) {
      expect(own(uiCatalog, key), key).toBe(true); expect(own(zhCatalog, key), key).toBe(true);
      expect(uiCatalog[key]).not.toBe(key); expect(zhCatalog[key]).not.toBe(key);
      expect(placeholders(uiCatalog[key])).toEqual(placeholders(key));
      expect(placeholders(zhCatalog[key])).toEqual(placeholders(key));
    }
    expect(new Set(keys.slice(2).map((key) => uiCatalog[key])).size).toBe(5);
    expect(new Set(keys.slice(2).map((key) => zhCatalog[key])).size).toBe(5);
  });

  it("G4 history localizes current and original page labels without changing typed failures", () => {
    const keys = ["Back to page {0}", "Back to original page {0}", "Original {0}"];
    for (const key of keys) {
      expect(own(uiCatalog, key), key).toBe(true); expect(own(zhCatalog, key), key).toBe(true);
      expect(uiCatalog[key]).not.toBe(key); expect(zhCatalog[key]).not.toBe(key);
      expect(placeholders(uiCatalog[key])).toEqual([0]); expect(placeholders(zhCatalog[key])).toEqual([0]);
    }
    expect(zhCatalog["Back to page {0}"]).toBe("返回第{0}页");
    expect(zhCatalog["Original {0}"]).toBe("原 {0}");
  });

  it("G4 return window localizes the right-return direction without changing page placeholders", () => {
    const keys = ["Forward to previous location", "Forward to page {0}", "Forward to original page {0}", "Forward"];
    for (const key of keys) {
      expect(own(uiCatalog, key), key).toBe(true); expect(own(zhCatalog, key), key).toBe(true);
      expect(uiCatalog[key]).not.toBe(key); expect(zhCatalog[key]).not.toBe(key);
      expect(placeholders(uiCatalog[key])).toEqual(placeholders(key));
      expect(placeholders(zhCatalog[key])).toEqual(placeholders(key));
    }
    expect(zhCatalog[keys[1]]).toBe("返回刚才的第{0}页");
    expect(zhCatalog[keys[1]]).not.toBe(zhCatalog["Back to page {0}"]);
  });

  it("localizes retained state-copy diagnostics without offering automatic adoption", () => {
    const keys = ["Canonical state: {0}", "Canonical state error: {0}", "More state copies are not shown here.",
      "Reading position saving is paused: the canonical state is unavailable and extra copies were found.",
      "Extra reading-state copies: {0}. Only the canonical state is used; copies were not read or changed.",
      "Could not inspect extra reading-state copies: {0}", "Resolve unsaved reading position",
      "Extra reading-state copies were retained: {0}. Open the affected book for details."];
    for (const key of keys) {
      expect(own(uiCatalog, key), key).toBe(true); expect(own(zhCatalog, key), key).toBe(true);
      expect(uiCatalog[key]).not.toBe(key); expect(zhCatalog[key]).not.toBe(key);
      expect(placeholders(uiCatalog[key])).toEqual(placeholders(key));
      expect(placeholders(zhCatalog[key])).toEqual(placeholders(key));
    }
    expect(zhCatalog[keys[3]]).toContain("未自动采用副本");
    expect(zhCatalog[keys[4]]).toContain("未读取或更改副本");
  });

  it("G4 navigation localizes its safe generic fallback separately from typed target states", () => {
    const feedbackKey = Function(`${findFunction("v3NavigationFeedbackKey").getText(mainFile)}; return v3NavigationFeedbackKey;`)();
    const key = "Navigation target is unavailable";
    for (const code of ["failed", "partial", "security-rejected", "cancelled", "controlled-private-cause"]) {
      expect(feedbackKey(code)).toBe(key);
    }
    expect(uiCatalog[key]).toBe("Место назначения недоступно");
    expect(zhCatalog[key]).toBe("跳转目标不可用");
    expect(placeholders(uiCatalog[key])).toEqual([]);
    expect(placeholders(zhCatalog[key])).toEqual([]);
  });

  it("localizes committed-note recovery separately from an unsent draft", () => {
    expect(RU_UI_CATALOG["Note saved; reader refresh is incomplete"])
      .toBe("Заметка сохранена; обновление читалки не завершено");
    expect(RU_UI_CATALOG["Saved note awaiting reader refresh"])
      .toBe("Сохранённая заметка ожидает обновления читалки");
    expect(ZH_CN_UI_CATALOG["Note saved; reader refresh is incomplete"])
      .toBe("札记已保存；阅读器刷新尚未完成");
    expect(ZH_CN_UI_CATALOG["Saved note awaiting reader refresh"])
      .toBe("已保存的札记等待阅读器刷新");
  });

  it("G4 localizes missing and unsupported notes without implying Markdown recovery", () => {
    const expected = {
      "Book note missing; highlight records were kept.": "书籍笔记缺失；高亮技术记录仍保留。",
      "Book note moved to an unsupported location; restore its original path.": "书籍笔记已移至不支持的位置；请恢复其原路径。",
      "Book note could not be verified; highlight records were kept.": "无法验证书籍笔记；高亮技术记录仍保留。",
      "{0} highlight records in the last verified book data. Restore the note to its original path, then refresh.": "上次验证的书籍数据中有 {0} 条高亮技术记录。请将笔记恢复到原路径，然后刷新。",
    };
    for (const [key, value] of Object.entries(expected)) {
      expect(zhCatalog[key]).toBe(value); expect(placeholders(zhCatalog[key])).toEqual(placeholders(key));
      expect(own(uiCatalog, key)).toBe(true); expect(placeholders(uiCatalog[key])).toEqual(placeholders(key));
    }
  });

  it("U7 localizes explicit single-book recovery and honest pending-deletion consent", () => {
    const keys = ["Recover pending highlights", "Recover pending highlights?",
      "Finish pending creation or deletion for this book only. Pending deletion may remove its matching highlight and attached note. Changed or unverified data will remain unresolved.",
      "Recovering pending highlights…", "Could not recover pending highlights",
      "Recovery is incomplete; pending highlights remain unresolved", "Recovery completed",
      "Recovery finished; reader refresh is incomplete"];
    for (const key of keys) {
      expect(own(RU_UI_CATALOG, key), key).toBe(true); expect(own(ZH_CN_UI_CATALOG, key), key).toBe(true);
      expect(uiCatalog[key]).not.toBe(key); expect(zhCatalog[key]).not.toBe(key);
      expect(placeholders(uiCatalog[key])).toEqual(placeholders(key)); expect(placeholders(zhCatalog[key])).toEqual(placeholders(key));
    }
    expect(RU_UI_CATALOG["Recover pending highlights"]).toBe("Восстановить незавершённые выделения");
    expect(ZH_CN_UI_CATALOG["Recover pending highlights"]).toBe("恢复待完成的高亮");
    const recovery = findFunction("recoverV3PendingBook").getText(mainFile);
    for (const key of keys.filter((key) => key !== "Recover pending highlights")) expect(recovery).toContain(key);
    expect(findFunction("renderV3PendingRecovery").getText(mainFile)).toContain("Recover pending highlights");
  });

  it("localizes the read-only mobile diagnostic copy action", () => {
    expect(RU_UI_CATALOG["Copy diagnostics"]).toBe("Копировать диагностику");
    expect(RU_UI_CATALOG["Diagnostics copied"]).toBe("Диагностика скопирована");
    expect(RU_UI_CATALOG["Could not copy diagnostics"]).toBe("Не удалось скопировать диагностику");
    expect(ZH_CN_UI_CATALOG["Copy diagnostics"]).toBe("复制诊断");
    expect(ZH_CN_UI_CATALOG["Diagnostics copied"]).toBe("诊断已复制");
    expect(ZH_CN_UI_CATALOG["Could not copy diagnostics"]).toBe("无法复制诊断");
  });

  it("localizes the unfinished-restore continuation and retained-file boundary warnings", () => {
    const keys = ["An unfinished restore was found. Inspect it, then explicitly continue the original operation.",
      "The retained original files are not included in backups of the active workspace."];
    for (const key of keys) for (const catalog of [uiCatalog, zhCatalog]) {
      expect(own(catalog, key)).toBe(true);
      expect(catalog[key]).not.toBe(key);
      expect(placeholders(catalog[key])).toEqual([]);
    }
    expect(zhCatalog[keys[0]]).toContain("先检查");
    expect(zhCatalog[keys[0]]).toContain("明确");
    expect(zhCatalog[keys[1]]).toContain("不包含");
  });

  it("localizes the reviewed workspace recovery paths, maintenance consent and incomplete outcomes", () => {
    const keys = [
      "Recover workspace", "Copy workspace diagnostics", "Includes file names; no book or note contents.",
      "Could not refresh the recovered library", "Workspace recovered",
      "An unfinished workspace recovery requires review before startup.",
      "Workspace recovery checkpoint is invalid; files were left unchanged.",
      "Recovery is unavailable while this reader has active sessions or pending drafts.",
      "Other devices are closed and sync is paused", "Choose the original workspace.json",
      "Inspect original marker", "Inspect identity rebuild", "Inspect pending recovery", "Checking workspace…",
      "Reading workspace marker…", "Choose a marker file before inspection",
      "This creates a new workspace identity. Old external links may stop working.",
      "The marker's origin cannot be verified automatically.",
      "I confirm this is the original marker for this workspace", "I understand this creates a new workspace identity",
      "Confirm recovery", "Preparing a verified recovery copy…", "Saving the recovery checkpoint…",
      "Activating the verified workspace…", "Workspace files were retained; recovery is not complete.",
      "Recovery is running. Closing this window does not cancel dispatched file operations.",
      "Recovery completed. The original files were retained at {0}.", "Workspace identity: {0}", "Marker timestamp: {0}",
      "Recovery inventory: {0} books, {1} notes, {2} states, {3} bookmarks", "Recovery blocked: {0}",
      "Review the blockers before continuing. No existing files were changed.",
      "Recovery details are incomplete; do not activate this workspace.",
      "The checkpoint changed; inspect the pending recovery again.", "The recovered workspace could not be enabled.",
      "Recovery checkpoint could not be settled; validated files were retained.", "Workspace marker file is too large",
      "Original marker does not match the verified workspace identity",
      "Choose a recovery method. Inspection does not change existing files.", "Original files will be retained at {0}.",
      "Original workspace is unchanged; the recovery copy is not active.",
      "Original workspace is retained; the verified recovery copy is awaiting activation.",
      "The recovered workspace is active; validation and startup are still pending.",
      "Recovery roots changed; inspect the conflict before continuing.",
      "Original marker restored; the existing workspace was not moved.",
      "After successful recovery, resume sync and let it finish, then reload every shared device before reading.",
      "Could not read the workspace recovery record; files were left unchanged.",
    ];
    expect(keys).toHaveLength(47);
    for (const key of keys) {
      expect(own(uiCatalog, key), key).toBe(true); expect(own(zhCatalog, key), key).toBe(true);
      expect(uiCatalog[key]).not.toBe(key); expect(zhCatalog[key]).not.toBe(key);
      expect(placeholders(uiCatalog[key])).toEqual(placeholders(key)); expect(placeholders(zhCatalog[key])).toEqual(placeholders(key));
    }
  });

  it("localizes bookmark actions and the three contents tabs", () => {
    const keys = [
      "Add bookmark", "Bookmark action is not confirmed",
      "Bookmark removed", "Bookmark saved", "Bookmarks", "Bookmarks and highlights",
      "Bookmarks are unavailable because the source changed",
      "Bookmarks changed; review the list before changing them", "Bookmarks unavailable",
      "Cancel pending action", "Chapters", "Checking bookmarks…",
      "Could not capture the current bookmark position", "Could not load bookmarks: {0}",
      "Could not save bookmark: {0}", "Could not save change: {0}",
      "Could not search the book. Retry the same search.",
      "Loading bookmarks…", "Manage current-page bookmarks", "Edit",
      "No bookmarks yet. Add the current reading position from the menu.", "Page {0}",
      "Reading position", "Reading position changed; reopen the menu before adding a bookmark",
      "Remove bookmark", "Resolve bookmark action",
      "Retry keeps the original position and snapshot. Cancel affects only this pending action, not bookmarks already saved.",
      "Saving bookmark…",
    ];
    for (const key of keys) {
      for (const [locale, catalog] of [["RU", uiCatalog], ["zh-CN", zhCatalog]] as const) {
        expect(own(catalog, key), `Missing ${locale} UI key: ${key}`).toBe(true);
        expect(catalog[key], `${locale} fallback for ${key}`).not.toBe(key);
        expect(placeholders(catalog[key]), `${locale} placeholders for ${key}`).toEqual(placeholders(key));
      }
    }
    expect(ZH_CN_UI_CATALOG["Notes and exports"]).toBe("高亮与札记");
    expect(ZH_CN_UI_CATALOG["Annotate this quote"]).toBe("札记");
    expect(ZH_CN_UI_CATALOG["Write a note about this passage…"]).toBe("写下你的想法…");
    expect(ZH_CN_UI_CATALOG["Note saved"]).toBe("札记已保存");
    expect(RU_UI_CATALOG["Notes and exports"]).toBe("Заметки и экспорт");
  });

  it("uses non-empty English keys and Russian string values", () => {
    for (const catalog of [RU_UI_CATALOG, RU_CONTENT_CATALOG]) {
      for (const [key, value] of Object.entries(catalog)) {
        expect(key.length).toBeGreaterThan(0);
        expect(typeof value).toBe("string");
        expect(value.length).toBeGreaterThan(0);
        expect(key).not.toMatch(/\p{Script=Cyrillic}/u);
      }
    }
  });

  it("uses non-empty Chinese values distinct from Russian values", () => {
    for (const [key, value] of Object.entries(zhCatalog)) {
      expect(key.length).toBeGreaterThan(0);
      expect(typeof value).toBe("string");
      expect(value.length).toBeGreaterThan(0);
      // This locale-neutral two-part formatter contains no translatable prose.
      if (key === "{0} · {1}") expect(value).toBe(key);
      else expect(value).not.toBe(uiCatalog[key]);
    }
  });

  it("preserves positional placeholder multisets", () => {
    for (const catalog of [RU_UI_CATALOG, RU_CONTENT_CATALOG]) {
      for (const [key, value] of Object.entries(catalog)) {
        expect(placeholders(value), key).toEqual(placeholders(key));
      }
    }
  });

  it("preserves every positional and named placeholder in the Chinese UI", () => {
    for (const [key, value] of Object.entries(zhCatalog)) {
      expect(allPlaceholders(value), key).toEqual(allPlaceholders(key));
      expect(allPlaceholders(value), key).toEqual(allPlaceholders(uiCatalog[key]));
    }
  });

  it("preserves basic HTML and Markdown structure and excludes content-only keys", () => {
    for (const [key, value] of Object.entries(zhCatalog)) {
      expect(structureTokens(value), key).toEqual(structureTokens(key));
    }

    const contentOnlyKeys = Object.keys(RU_CONTENT_CATALOG)
      .filter((key) => !own(RU_UI_CATALOG, key));
    expect(contentOnlyKeys).toHaveLength(8);
    for (const key of contentOnlyKeys) {
      expect(own(ZH_CN_UI_CATALOG, key), key).toBe(false);
    }
  });

  it("contains every reviewed missing-English override", () => {
    for (const [key, value] of Object.entries(MISSING_ENGLISH_EXPECTATIONS)) {
      expect(uiCatalog[key]).toBe(value);
    }
  });

  it("contains disambiguated English keys without overwrite collisions", () => {
    for (const [key, value] of Object.entries(COLLISION_EXPECTATIONS)) {
      expect(uiCatalog[key]).toBe(value);
    }

    expect(RU_UI_CATALOG.Appearance).toBe("Оформление");
    expect(RU_UI_CATALOG["Interface language"]).toBe("Язык интерфейса");
    expect(RU_UI_CATALOG["Books: {0}"]).toBe("Книг: {0}");
    expect(own(RU_UI_CATALOG, "books")).toBe(false);
    expect(RU_UI_CATALOG.Sepia).toBe("Сепия");
    expect(RU_UI_CATALOG["E-ink"]).toBe("E-ink");
    expect(ZH_CN_UI_CATALOG["E-ink"]).toBe("墨水屏");
  });

  it("keeps UI-only, content-only, and shared messages separated", () => {
    expect(ZH_CN_UI_CATALOG["Fit image"]).toBe("平铺");
    expect(ZH_CN_UI_CATALOG["Actual image size"]).toBe("原大小");
    expect(RU_UI_CATALOG["Theme and settings"]).toBe("Тема и настройки");
    expect(own(RU_CONTENT_CATALOG, "Theme and settings")).toBe(false);

    expect(RU_CONTENT_CATALOG["## Quotes"]).toBe("## Цитаты");
    expect(own(RU_UI_CATALOG, "## Quotes")).toBe(false);

    expect(own(RU_UI_CATALOG, "↪ to this spot in the book")).toBe(false);
    expect(RU_CONTENT_CATALOG["↪ to this spot in the book"]).toBe("↪ к месту в книге");
  });
});

describe("V3 reader localization checks", () => {
  it("formats UI dates with the selected Intl locale", () => {
    expect(mainSource).toContain("getIntlLocale()");
    expect(mainSource).not.toContain('toLocaleString("ru-RU"');
    expect(mainSource).not.toContain('toLocaleDateString("ru-RU"');
  });

  it("sorts UI lists with the selected Intl locale", () => {
    expect(mainSource).toContain("titleOf(a).localeCompare(titleOf(b), localeArg)");
    expect(mainSource).toContain('authorsOf(a).join(", ").localeCompare(authorsOf(b).join(", "), localeArg)');
    expect(mainSource).toContain("searchSortG2LibraryBooks(books, ui.input.value, getIntlLocale())");
    expect(mainSource).not.toMatch(/localeCompare\([^)]*,\s*["']ru["']/);
  });

  it("maps domain failures before showing UI notices", () => {
    expect(mainSource).toContain("const UI_RESULT_ERROR_KEYS");
    expect(mainSource).toContain('"stale-session": "Comment could not be saved"');
    expect(mainSource).toContain('"book-note-not-bound": "No Markdown note has been generated for this book yet"');
    expect(mainSource).toContain("function uiResultMessage(result, fallbackKey)");
    expect(mainSource).not.toContain("new Notice(result.message");
    expect(mainSource).not.toContain('uiText("Error: {0}", e.message)');
  });

  it.each([
    ["en", "No Markdown note has been generated for this book yet"],
    ["ru", "Заметка Markdown для этой книги ещё не создана"],
    ["zh-CN", "此书尚未生成 Markdown 笔记"],
  ] as const)("uses the current missing-note guidance in %s", (locale, expected) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      setUiLocale(locale);
      expect(uiResultMessage({ code: "book-note-not-bound" }, "fallback")).toBe(expected);
      expect(uiResultMessage({ message: "book-note-not-bound" }, "fallback")).toBe(expected);
      expect(uiResultMessage({ code: "unknown" }, "fallback")).toBe("fallback");
    } finally { warn.mockRestore(); setUiLocale("en"); }
  });

  it("keeps UiBindings local to a component lifecycle", () => {
    expect(mainSource).toMatch(/import \{ createUiBindings \} from "\.\.?\/i18n\/ui-bindings";/);
    expect(mainSource).toContain("this._uiBindings = createUiBindings();");
    expect(mainSource).toContain("this._uiBindings.refresh()");
    expect(mainSource).toContain("this._uiBindings.clear();");
    expect(mainSource).not.toContain("registerUiBindings");
    expect(mainSource).not.toContain("createUiBindingRegistry");
  });
});

describe("complete English-key migration", () => {
  it("removes every legacy translator and keeps the direct locale lifecycle", () => {
    expect(collectCalls(mainFile, "__ertr")).toHaveLength(0);
    expect(mainSource).not.toContain("__erEN");
    expect(mainSource).not.toContain("__erLang");
    expect(mainSource).not.toContain("__erSetLang");
    expect(mainSource).not.toContain("__ertr");
    expect(mainSource).toContain("this.settings.language = resolveUiLocale({");
    expect(mainSource).toContain("setUiLocale(this.settings.language);");
    expect(mainSource).toContain("setUiLocale(resolveUiLocale({ systemLocale: obsidianUiLanguage() }));");
  });

  it("keeps every literal UI key in the Russian catalog", () => {
    const calls = collectCalls(mainFile, "uiText");
    const dynamic: ts.CallExpression[] = [];
    for (const call of calls) {
      const key = literalArgument(call);
      if (key === null) {
        dynamic.push(call);
        continue;
      }
      expect(key).not.toMatch(/\p{Script=Cyrillic}|\p{Script=Han}/u);
      for (const [locale, catalog] of [["RU", RU_UI_CATALOG], ["zh-CN", ZH_CN_UI_CATALOG]] as const) {
        expect(own(catalog, key), `Missing ${locale} UI key at src/main.js:${lineOf(call)}: ${key}`).toBe(true);
      }
    }
    const staticKeys = collectCalls(mainFile, "uiKey");
    expect(staticKeys).toHaveLength(0);
    expect(dynamic.map((call) => call.arguments[0].getText(mainFile))).toEqual(expect.arrayContaining([
      "nameKey",
      "entry.nameKey",
      "reader._v3StatusKey",
    ]));
  });

  it("keeps every literal backup and restore UI key translated in both catalogs", () => {
    for (const call of collectCalls(backupRestoreUiFile, "uiText")) {
      const key = literalArgument(call);
      if (key === null) continue;
      expect(key).not.toMatch(/\p{Script=Cyrillic}|\p{Script=Han}/u);
      for (const [locale, catalog] of [["RU", RU_UI_CATALOG], ["zh-CN", ZH_CN_UI_CATALOG]] as const) {
        expect(own(catalog, key), `Missing ${locale} UI key at src/backup-restore-ui.js: ${key}`).toBe(true);
      }
    }
    const dynamicKeys = [
      "ZIP file", "Folder in this Vault", "Existing backup in this Vault", "Change backup", "Choose a backup",
      "Processed {0} of {1} books", "Selected-book import stopped", "Selected-book task finished", "Selected-book task ended early",
      "Creating ZIP backup…",
      ...["The original book operation could not be verified. Files were left unchanged.", "Checking the original book operation…",
        "Completing the original book operation…", "Continue an interrupted book operation",
        "Inspect and explicitly select an original operation. Confirmed files are not imported again; unknown or conflicting files are kept.",
        "Inspect this original book operation", "Confirmed roles: {0} · Remaining roles: {1}",
        "This original operation restores the backup's saved reading position.", "This original import keeps its original reset-position policy.",
        "The original candidate is incomplete. Select the matching backup above and check it before continuing. No second import folder will be created.",
        "Check selected backup for this original operation",
        "All book files are already present. Only the original receipt and process cleanup remain; book files will not be copied or moved.",
        "Only the original operation's remaining files will be published. Already confirmed files and current reading progress are kept.",
        "I confirm continuing only this verified original book operation.", "Settle original book operation", "Continue original book operation",
        "The original operation did not complete. Keep its files, inspect it again, and do not start another import of this book.",
        "Original book operations checked", "Original book operation did not complete", "Original book operation completed",
        "Check original book operations", "No original book operations need attention."],
      ...["Recover missing books and saved positions", "Recovering selected missing books…", "Recover selected missing books",
        "Recover missing books from this backup. Saved reading positions are restored only for books that are actually absent; existing books and their progress are kept.",
        "The backup contains a saved reading position.", "This backup has no saved reading position for this book.",
        "I confirm recovering these missing books and their saved reading positions without replacing existing books.",
        "The book and its saved reading position were recovered.", "The book was recovered, but the backup contained no saved reading position."],
      ...["Backup imported and selected", "Backup import did not complete", "Backup file ready to save", "Backup export did not complete",
        "Data restored; reload Obsidian to start reading", "Restore did not complete", "Backup task result", "Stop backup", "Checked when selected"],
      ...["Selected files preserved; this is not a restorable backup", "File preservation did not complete", "Stop preservation task"],
      ...["Books and reading data (recommended)", "Reading data only, without original books", "Readable Markdown notes only"],
      ...["Backup created and verified", "Backup creation did not complete", "Backup list updated", "Could not find backups",
        "Restore preview verified", "Restore preview could not be verified", "Verified recovery copy prepared; it is not restored or ready to read",
        "Recovery copy was not prepared", "Prepared recovery copy checked", "Prepared recovery copy check failed",
        "Backup package verified", "Backup package could not be verified", "Saved data meets current package checks",
        "Saved data check found issues", "Saved data check failed", "Book list loaded", "Could not list books",
        "Restore completed; reading library ready", "Data restored; reading library is not ready", "Restore activation did not complete",
        "Reading library could not be enabled", "Enable the reading library before completing the restore, then verify this recovery copy again.",
        "This Vault already has a reading library or protected recovery state. Restore into another empty Vault instead."],
      ...["Not yet verified", "Incomplete package", "Invalid package", "Profile unavailable", "Current task", "Latest result"],
      ...["Working…", "Waiting for saved changes to finish…", "Checking data…", "Copying files…", "Checking captured source data…",
        "Verifying the backup copy…", "Checking saved reading positions…", "Confirming the result…", "Checked {0} of {1} books"],
      "The operation stopped after settling. Any incomplete new folder is retained; existing data was not replaced.",
      "The operation did not complete: {0}",
      "Backup capture is in progress. New saves are waiting; closing or switching books may wait.",
    ];
    for (const key of dynamicKeys) {
      for (const [locale, catalog] of [["RU", uiCatalog], ["zh-CN", zhCatalog]] as const) {
        expect(own(catalog, key), `Missing ${locale} dynamic backup UI key: ${key}`).toBe(true);
        expect(catalog[key], `${locale} fallback for ${key}`).not.toBe(key);
      }
    }
  });

  it("localizes dynamic workspace, recovery, EPUB, and confirmation keys", () => {
    const keys = [
      "Could not change the workspace association: {0}", "Workspace association saved",
      "Workspace association saved; reader startup still requires attention.",
      "This EPUB has an interrupted import", "Continue {0}", "Unsent note draft", "Unsent reading position draft",
      "The workspace association record is invalid. Inspect and explicitly repair it below; the current files are retained.",
      "This association record belongs to an unsupported version. Use a compatible plugin or explicitly repair the association below.",
      "Incomplete", "Invalid",
      "Continue setup and replace the previous association?",
      "Continue original setup {0} for workspace {1}. The previous association changes only after setup completes. Already confirmed steps are not replayed.",
      "Reassociate this reading library?",
      "Change the association from {0} to {1} ({2} books). Existing books and notes are not changed. This does not recover the previous library.",
      "The reading library identity at {0} does not match the saved association",
      "The folder {0} contains a different reading library identity. The saved association and all existing files are unchanged. Check the workspace identity or its original recovery operation before continuing.",
      "Recheck the reading library", "Current workspace identity: {0}", "Selected workspace identity: {0}",
      "The reading library at {0} has changed. The current association has not changed. Recheck the selected library.",
      "Could not verify the selected reading library at {0}. Recheck it before continuing.",
      "Change the reading library association from {0} to {1}? The books and files in both locations remain where they are. This does not recover or move the previous library. The selected library contains {2} books.",
      "Create a new empty reading library?",
      "This creates a new identity and replaces the previous association only after creation succeeds. It will not recover previous books or notes. Existing nonempty data is never overwritten.",
      "Create an empty reading library here? This will not recover any previously deleted books or notes.", "Create",
      "Prepare a recovery copy for another workspace?",
      "Prepare a recovery copy of workspace {1}. The current association {0} is kept. Activation will require another confirmation.",
      "Prepare recovery copy", "Restore and replace the previous workspace association?",
      "Restore workspace {1} from the selected backup, then change the association from {0} to {1}. This does not recover workspace {0}. Existing nonempty data is never overwritten.",
      "Restore", "Continue interrupted restore?", "Continue workspace setup?",
      "Continue the original operation in {0} ({1}/{2} steps confirmed). Existing books and notes will not be overwritten.",
      "Continue", "Cancel", "Confirm",
    ];
    const products = `${mainSource}\\n${backupRestoreUiSource}`;
    for (const key of keys) {
      expect(products, `Expected a dynamic UI reference for ${key}`).toContain(key);
      for (const [locale, catalog] of [["RU", uiCatalog], ["zh-CN", zhCatalog]] as const) {
        expect(own(catalog, key), `Missing ${locale} dynamic UI key: ${key}`).toBe(true);
        expect(catalog[key], `${locale} fallback for ${key}`).not.toBe(key);
        expect(placeholders(catalog[key]), `${locale} placeholders for ${key}`).toEqual(placeholders(key));
      }
    }
  });

  it("keeps static data untranslated until render time", () => {
    const colors = findVariable("hlColors");
    expect(collectCalls(colors, "uiText")).toHaveLength(0);
    expect(collectCalls(colors, "uiKey")).toHaveLength(0);
    expect(mainSource).toContain('uiText("{0} — Library", getPluginDisplayName(this, uiText("Book reader")))');
  });

  it("uses explicit UI keys for device labels", () => {
    const device = findFunction("deviceName").getText(mainFile);
    expect(device).toContain('case "tablet": return uiText("tablet");');
    expect(device).toContain('case "phone": return uiText("phone");');
    expect(device).toContain('case "desktop": return uiText("computer");');
    expect(device).toContain('default: return uiText("computer");');
  });

  it("keeps the language transaction and locale refresh component-scoped", () => {
    expect(mainSource).toContain("onUiLocaleChange(");
    expect(mainSource).toContain("subscribeUiLocale");
    expect(mainSource).toContain("refreshLocale()");
    expect(mainSource).toContain("this._localeUnsubscribe?.();");
    expect(mainSource).not.toContain("registerUiBindings");
    expect(mainSource).not.toContain("createUiBindingRegistry");
  });

  it("keeps Reader locale refresh out of content and pagination paths", () => {
    const forbidden = [
      "buildDOM()",
      "_buildDOM()",
      "paginate(",
      "repaginate(",
      "_loadBook(",
      "_repaginate(",
      "reloadView(",
      "areaEl.empty()",
      "beginLoad(",
      "createReaderSession(",
      "releaseReaderSession(",
      "renderMarkdownAnnotations(",
    ];
    for (const className of ["ReaderView", "ReaderModal"]) {
      const method = findMethod(findClassExpression(className), "refreshLocale");
      const source = method.getText(mainFile);
      for (const token of forbidden) {
        expect(source, `${className}.refreshLocale must not call ${token}`).not.toContain(token);
      }
    }
  });

  it("localizes GoToPage and clean-room dialog/library UI strings in both zh-CN and ru", () => {
    expect(ZH_CN_UI_CATALOG["Page number"]).toBe("页码");
    expect(RU_UI_CATALOG["Page number"]).toBe("Номер страницы");
    const keys = [
      "Page number",
      "The translation service is busy. Please wait and try again.",
      "The translation service returned an unexpected response.",
      "Translation failed. Check your connection and try again.",
      "Workspace associations",
      "Books: 0",
      "Could not import books: {0}",
      "Drop EPUB files to add them",
      "Library initialization is unavailable",
      "Library unavailable",
      "Skipped {0} folder(s); folders cannot be imported",
      "Unknown error",
      "EPUB files are already handled by another plugin",
      "The reader is not available",
    ];
    for (const key of keys) {
      expect(own(zhCatalog, key), `zh-CN missing ${key}`).toBe(true);
      expect(own(uiCatalog, key), `ru missing ${key}`).toBe(true);
      expect(zhCatalog[key]).not.toBe(key);
      expect(uiCatalog[key]).not.toBe(key);
    }
  });
});

it("omits internal versions from workspace notices without rewriting book titles", () => {
  const { uiText } = createI18n();
  expect(uiText("Workspace unavailable: {0}", "V3 workspace identity changed")).toBe("Workspace unavailable: workspace identity changed");
  expect(uiText("Workspace unavailable: {0}", "invalid V3 marker JSON")).toBe("Workspace unavailable: invalid marker JSON");
  expect(uiText("{0}", "V3 workspace notes")).toBe("V3 workspace notes");
});
