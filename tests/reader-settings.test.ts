import { describe, expect, it } from "vitest";
import {
  applyReaderBookStyle, captureReaderStyle, readReaderPreferences, readerFontSizeStep, readerSettingsDependencies,
  readerThemePatch, READER_RECOMMENDED_STYLE,
} from "../src/reader-settings";

describe("reader settings compatibility", () => {
  it("uses the same preference value for validation and application", () => {
    const initial = { theme: "dark", fontFamily: "inter", readMode: "scroll", columns: "1",
      firstLineIndent: "auto", textAlign: "right", vAlign: "bottom" };
    const source: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(initial)) {
      let first = true;
      Object.defineProperty(source, key, { get() {
        if (!first) return "unvalidated";
        first = false;
        return value;
      } });
    }
    expect(readReaderPreferences(source)).toMatchObject(initial);
  });

  it("captures only the validated theme behind ink mode", () => {
    let reads = 0;
    const source = { einkMode: true, get theme() { return ++reads === 1 ? "sepia" : "unvalidated"; } };
    expect(captureReaderStyle(readReaderPreferences({ einkMode: true }), source).theme).toBe("sepia");
    expect(reads).toBe(1);
  });

  it("keeps customized copies assignable without mutating the frozen recommended style", () => {
    const custom: typeof READER_RECOMMENDED_STYLE = {
      ...READER_RECOMMENDED_STYLE, theme: "dark", readMode: "scroll", fontSize: 21,
    };
    expect(readReaderPreferences(custom)).toMatchObject(custom);
    expect(Object.isFrozen(READER_RECOMMENDED_STYLE)).toBe(true);
    expect(READER_RECOMMENDED_STYLE).toMatchObject({ theme: "auto", readMode: "pages", fontSize: 18 });
  });

  it("keeps old missing-field meaning distinct from an explicit restore", () => {
    const old = readReaderPreferences({});
    expect(old).toMatchObject({ fontSize: 18, lineHeight: 1.8, columns: "2", firstLineIndent: "none", maxLineCh: 0 });
    expect(READER_RECOMMENDED_STYLE).toMatchObject({ fontSize: 18, lineHeight: 1.6, columns: "1", firstLineIndent: "auto" });
  });
  it("retains existing values, storage spellings, and unrelated fields", () => {
    const input = { fontSize: 31, lineHeight: 1.8, columns: "1", fontFamily: "lora", maxLineCh: 70,
      textAlign: "right", readMode: "scroll", navMode: "buttons", timerEnabled: false, dailyGoalMin: 45 };
    const { navMode: _navigation, ...expected } = input;
    expect(readReaderPreferences(input)).toMatchObject(expected);
    expect(input.navMode).toBe("buttons");
  });
  it("resolves eink without overwriting a prior theme and produces an explicit paired patch", () => {
    const source = { theme: "sepia", einkMode: true };
    expect(readReaderPreferences(source).theme).toBe("eink");
    expect(source).toEqual({ theme: "sepia", einkMode: true });
    expect(readerThemePatch("sepia")).toEqual({ theme: "sepia", einkMode: false });
  });
  it("limits reset snapshots to appearance and layout", () => {
    const values = readReaderPreferences({ timerEnabled: false, dailyGoalMin: 75, navMode: "buttons" });
    const snapshot = captureReaderStyle(values);
    expect(snapshot).not.toHaveProperty("timerEnabled"); expect(snapshot).not.toHaveProperty("dailyGoalMin"); expect(snapshot).not.toHaveProperty("navMode");
    expect(snapshot.firstLineIndent).toBe("none");
  });
  it("keeps double-page and vertical preferences during scroll and actual single-page fallback", () => {
    const values = readReaderPreferences({ columns: "2", vAlign: "bottom", readMode: "scroll" });
    expect(readerSettingsDependencies(values, { actualColumns: 1 })).toMatchObject({ paginated: false, singlePageFallback: false });
    expect(readerSettingsDependencies({ ...values, readMode: "pages" }, { actualColumns: 1 }).singlePageFallback).toBe(true);
    expect(values.columns).toBe("2"); expect(values.vAlign).toBe("bottom");
  });
  it("uses 12–36 one-pixel steps and local font stacks without touching UI", () => {
    expect(readerFontSizeStep(12, -1)).toBe(12); expect(readerFontSizeStep(35, 1)).toBe(36); expect(readerFontSizeStep(36, 1)).toBe(36);
    const root = document.createElement("div"), ui = document.createElement("button"), copy = document.createElement("article"); root.append(ui, copy);
    applyReaderBookStyle(copy, readReaderPreferences({ fontFamily: "inter", firstLineIndent: "auto" }));
    expect(copy.style.fontFamily).toContain("Noto Sans CJK SC"); expect(copy.dataset.firstLineIndent).toBe("auto");
    expect(ui.getAttribute("style")).toBeNull(); expect(root.querySelector("link")).toBeNull();
  });
});
