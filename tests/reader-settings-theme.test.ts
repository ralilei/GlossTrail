import { describe, expect, it } from "vitest";
// @ts-ignore Node-only stylesheet fixture; production has no Node ambient types.
import { readFileSync } from "node:fs";
import { createReaderSettingsUi } from "../src/reader-settings-ui";

const css = readFileSync("styles.css", "utf8");
const scope = ".obe-reader-v2 .obe-reader-settings.obe-reader-sheet";

// CSS ownership evidence, not browser color/contrast or Native geometry. JSDOM
// drops valid color-mix declarations, so inspect the literal production rules;
// never treat its missing computed color as evidence about Chromium rendering.
function declaration(selector: string, property: string) {
  const block = css.replace(/\/\*[\s\S]*?\*\//g, "").split("}").find(value => {
    const start = value.lastIndexOf("{");
    return value.slice(0, start).split(",").some(candidate => candidate.trim() === selector);
  });
  expect(block, `Missing Reader-owned rule: ${selector}`).toBeDefined();
  const value = block!.slice(block!.lastIndexOf("{") + 1).split(";")
    .find(candidate => candidate.slice(0, candidate.indexOf(":")).trim() === property);
  return value?.slice(value.indexOf(":") + 1).trim();
}

describe("Reader settings host-theme isolation", () => {
  it("owns button colors and surfaces without changing the primary check or host buttons", () => {
    const root = document.createElement("div"); root.className = "obe-reader-v2"; document.body.append(root);
    const ui = createReaderSettingsUi({ root, getPreferences: () => ({ fontSize: 18 }),
      applyPreferences: async () => {}, getLayoutState: () => ({ actualColumns: 1 }), isCurrent: () => true,
      uiText: value => value, icon: () => {} });
    try {
      expect(ui.show()).toBe(true); expect(ui.panel.matches(`${scope}`)).toBe(true);
      const normal = `${scope} button:not(.obe-reader-sheet-action)`;
      expect(declaration(normal, "color")).toBe("var(--obe-text)");
      expect(declaration(normal, "background")).toBe("transparent");
      expect(declaration(normal, "box-shadow")).toBe("none");
      const option = ui.panel.querySelector<HTMLButtonElement>(".obe-reader-settings-option")!;
      expect(option.matches(normal)).toBe(true);
      const primary = ui.panel.querySelector<HTMLButtonElement>(".obe-reader-sheet-primary")!;
      expect(primary.matches(normal)).toBe(false);
      expect(declaration(".obe-reader-v2 .obe-reader-sheet button.obe-reader-sheet-primary", "--obe-control-ink")).toBe("var(--obe-bg)");
      expect(declaration(scope + ' button.obe-reader-settings-tab[aria-selected="true"]', "--background-primary")).toBe("var(--obe-control-fill, var(--obe-bg))");
      const surfaces = [
        [".obe-reader-settings-tab", "transparent"],
        ['.obe-reader-settings-tab[aria-selected="true"]', "var(--background-primary)"],
        [".obe-reader-settings-preview-toggle", "transparent"],
        [".obe-reader-settings-option", "color-mix(in srgb,var(--obe-text) 5%,transparent)"],
        ['.obe-reader-settings-option[aria-pressed="true"]', "var(--background-primary)"],
        [".obe-reader-settings-stepper button", "color-mix(in srgb,var(--obe-text) 5%,transparent)"],
        [".obe-reader-settings-reset", "color-mix(in srgb,var(--obe-text) 5%,transparent)"],
        [".obe-reader-settings-retry", "color-mix(in srgb,var(--obe-text) 5%,transparent)"],
        [".obe-reader-settings-undo", "color-mix(in srgb,var(--obe-text) 5%,transparent)"],
        [".obe-reader-settings-confirm-reset", "var(--obe-text)", "--obe-control-fill"],
      ];
      for (const [selector, value, prop = "background"] of surfaces) {
        const owned = selector === ".obe-reader-settings-stepper button" ? selector : `button${selector}`;
        expect(declaration(`${scope} ${owned}`, prop)).toBe(value);
      }
      expect(declaration(`${scope} button:disabled`, "opacity")).toBe(".5");
      const outside = document.createElement("button"); document.body.append(outside);
      expect(outside.matches(normal)).toBe(false); outside.remove();
      // Limit the ordinary button fallback to this reader sheet. Selected
      // controls and the inverse check also defend against forced host paint.
      expect(normal.match(/\.[\w-]+/g)).toHaveLength(4);
    } finally { ui.dispose(); root.remove(); }
  });
});
