import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { HOME_LIBRARY_DISPLAY_ICON, HOME_LIBRARY_DISPLAY_ICON_FALLBACK, setHomeLibraryIcon } from "../src/home-library-icons";

type Manifest = { minAppVersion?: string };
type SvgRegistry = Map<string, string>;
function sdk(registry: SvgRegistry) {
  const setIcon = vi.fn((element: HTMLElement, name: string) => {
    element.replaceChildren();
    const svg = registry.get(name);
    if (svg) element.innerHTML = `<svg viewBox="0 0 100 100">${svg}</svg>`;
  });
  const addIcon = vi.fn((name: string, svg: string) => { registry.set(name, svg); });
  return { setIcon, addIcon };
}

describe("Home Library display icon compatibility (SDK simulation)", () => {
  it("uses the currently registered Obsidian 100-unit icon without adding a replacement", () => {
    const registry = new Map([[HOME_LIBRARY_DISPLAY_ICON, HOME_LIBRARY_DISPLAY_ICON_FALLBACK]]);
    const api = sdk(registry), element = document.createElement("span");

    setHomeLibraryIcon(element, HOME_LIBRARY_DISPLAY_ICON, api);

    expect(api.setIcon).toHaveBeenCalledOnce();
    expect(api.addIcon).not.toHaveBeenCalled();
    expect(element.querySelectorAll("svg")).toHaveLength(1);
    expect(element.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 100 100");
    expect(element.querySelector("svg svg")).toBeNull();
    expect(element.querySelector("svg > g")?.getAttribute("transform")).toBe("scale(4.1666666667)");
    expect(Array.from(element.querySelectorAll("path"), path => path.getAttribute("d")))
      .toEqual(["M15 12H3", "M3 5h18", "M9 19H3"]);
  });

  it("simulates an unregistered icon on manifest minimum 1.15.1 and registers the exact Lucide SVG", () => {
    const manifest = JSON.parse(readFileSync("manifest.json", "utf8")) as Manifest;
    expect(manifest.minAppVersion).toBe("1.15.1");

    const registry = new Map<string, string>(), api = sdk(registry), element = document.createElement("span");
    setHomeLibraryIcon(element, HOME_LIBRARY_DISPLAY_ICON, api);

    expect(api.setIcon).toHaveBeenCalledTimes(2);
    expect(api.addIcon).toHaveBeenCalledOnce();
    expect(api.addIcon).toHaveBeenCalledWith(HOME_LIBRARY_DISPLAY_ICON, HOME_LIBRARY_DISPLAY_ICON_FALLBACK);
    expect(element.querySelectorAll("svg")).toHaveLength(1);
    expect(element.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 100 100");
    expect(element.querySelector("svg svg")).toBeNull();
    expect(element.querySelector("svg > g")?.getAttribute("transform")).toBe("scale(4.1666666667)");
    expect(Array.from(element.querySelectorAll("path"), path => path.getAttribute("d")))
      .toEqual(["M15 12H3", "M3 5h18", "M9 19H3"]);
    const styles = readFileSync("styles.css", "utf8");
    expect(styles).toMatch(/\.obe-home-library-list-toolbar \[data-focus="display-management"\][^{]*\{[^}]*width:44px/);
    expect(styles).toMatch(/\.obe-home-library-list-toolbar \[data-focus="display-management"\] \.obe-home-library-icon[^{]*\{[^}]*width:22px;[^}]*height:22px/);
  });

  it("rejects a nested 24px icon in a 100-unit wrapper rather than accepting a tiny glyph", () => {
    const registry = new Map<string, string>();
    const api = {
      setIcon(element: HTMLElement, name: string) {
        const content = registry.get(name);
        element.innerHTML = content
          ? `<svg viewBox="0 0 100 100"><svg width="24" height="24" viewBox="0 0 24 24">${content}</svg></svg>`
          : `<svg viewBox="0 0 100 100"></svg>`;
      },
      addIcon(name: string, svg: string) { registry.set(name, svg); },
    };
    expect(() => setHomeLibraryIcon(document.createElement("span"), HOME_LIBRARY_DISPLAY_ICON, api))
      .toThrow(/did not render the registered/);
  });
});
