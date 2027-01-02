import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const styles = readFileSync("styles.css", "utf8");

let style: HTMLStyleElement;
beforeEach(() => { style = document.createElement("style"); style.textContent = styles; document.head.append(style); });
afterEach(() => { style.remove(); document.body.replaceChildren(); });

describe("initialization responsive layout", () => {
  it("keeps the library location collapsed until the location summary is opened", () => {
    const root = document.createElement("section"); root.className = "obe-initialization";
    const location = document.createElement("details"); location.className = "obe-initialization-location";
    const summary = document.createElement("summary"); summary.className = "obe-initialization-location-summary";
    const editor = document.createElement("div"); editor.className = "obe-initialization-location-editor";
    location.append(summary, editor); root.append(location); document.body.append(root);
    expect(location.open).toBe(false);
    location.open = true;
    expect(getComputedStyle(location).display).toBe("flex");
  });

  it("preserves the hidden state even when a section has an explicit flex display", () => {
    const root = document.createElement("section"); root.className = "obe-initialization";
    const sample = document.createElement("div"); sample.className = "obe-initialization-sample";
    const empty = document.createElement("button"); empty.className = "obe-initialization-empty-create";
    root.append(sample, empty); document.body.append(root);
    expect(getComputedStyle(sample).display).toBe("flex");
    sample.hidden = true;
    const hidden = Array.from(style.sheet!.cssRules).find((rule): rule is CSSStyleRule =>
      rule instanceof CSSStyleRule && rule.style.display === "none" &&
      rule.selectorText.includes(".obe-initialization") && sample.matches(rule.selectorText));
    expect(hidden?.style.getPropertyValue("visibility")).toBe("hidden");
    expect(hidden?.style.getPropertyValue("position")).toBe("absolute");
    expect(getComputedStyle(sample).display).toBe("none");
  });

  it("keeps one full-width primary CTA and a compact secondary empty-library entry", () => {
    const root = document.createElement("section"); root.className = "obe-initialization"; root.style.width = "343px";
    const primary = document.createElement("button"); primary.className = "obe-initialization-primary";
    const empty = document.createElement("button"); empty.className = "obe-initialization-empty-create";
    root.append(primary, empty); document.body.append(root);
    expect(getComputedStyle(primary).width).toBe("100%");
    expect(getComputedStyle(primary).minHeight).toBe("48px");
    expect(getComputedStyle(empty).minHeight).toBe("44px");
    expect(getComputedStyle(empty).width).not.toBe("100%");
    expect(styles).toContain(".obe-initialization .obe-initialization-empty-create:focus-visible");
    expect(styles).toContain("@container (max-width:393px)");
  });

  it("keeps the form heading and native close control without a second visible dialog title", () => {
    for (const settings of [true, false]) {
      const host = document.createElement("div");
      host.className = settings ? "obe-initialization-modal" : "obe-library-native-host";
      if (!settings) host.dataset.libraryPanel = "initialization";
      host.innerHTML = `<div class="modal ${settings ? "obe-initialization-modal" : "obe-library-native-modal"}"><div class="modal-header"><div class="modal-title">Location</div><button class="modal-close-button">Close</button></div><div class="modal-content"><section class="obe-initialization"><h2>Location</h2></section></div></div>`;
      document.body.append(host);
      expect(getComputedStyle(host.querySelector(".modal-title")!).display).toBe("none");
      for (const visible of Array.from(host.querySelectorAll(".modal-header,h2,.modal-close-button"))) expect(getComputedStyle(visible).display).not.toBe("none");
    }
  });

  it("anchors the Vault submit row below status and lets the list absorb content changes", () => {
    const host = document.createElement("div"); host.className = "obe-library-native-host"; host.dataset.libraryPanel = "vault";
    host.innerHTML = '<div class="modal obe-library-native-modal"><section class="obe-home-library-vault-drawer"><div class="obe-home-library-vault-scroll"></div><footer class="obe-home-library-vault-footer"><span class="obe-home-library-vault-selection"></span><p class="obe-home-library-vault-action-status"></p><button class="obe-home-library-primary">Import</button></footer></section></div>';
    document.body.append(host);
    const css = (s: string) => getComputedStyle(host.querySelector(s)!);
    expect(css(".modal").height).toContain("36rem");
    expect(css(".obe-home-library-vault-scroll").maxHeight).toBe("none");
    expect(css("p").gridRow).toBe("1"); expect(css("span").gridRow).toBe("2"); expect(css("button").gridRow).toBe("2");
  });

  it("keeps the real recent and continue cards at their distinct settled sizes", () => {
    const section = document.createElement("div"); section.className = "obe-home-library";
    section.innerHTML = '<article class="obe-home-library-wish-card"><span class="obe-home-library-cover"></span></article><article class="obe-home-library-continue-card"><span class="obe-home-library-cover"></span></article>';
    document.body.append(section);
    const css = (s: string) => getComputedStyle(section.querySelector(s)!);
    expect(css(".obe-home-library-continue-card").display).toBe("grid");
    expect(css(".obe-home-library-continue-card").minBlockSize).toBe("6.25rem");
    expect(css(".obe-home-library-continue-card .obe-home-library-cover").width).toBe("48px");
    expect(css(".obe-home-library-wish-card").flexBasis).toBe("112px");
    expect(css(".obe-home-library-wish-card .obe-home-library-cover").width).toBe("100%");
  });

  it("lets Settings own the scroll only when setup hands off to restore", () => {
    const section = document.createElement("section"); section.className = "obe-v3-backup-restore";
    section.dataset.obeBackupPresentation = "embedded";
    const body = document.createElement("div"); body.className = "obe-v3-backup-body";
    section.append(body); document.body.append(section);
    expect(getComputedStyle(body).overflowY).toBe("auto");
    section.classList.add("obe-first-read-restore");
    expect(getComputedStyle(section).maxHeight).toBe("none");
    expect(getComputedStyle(body).overflow).toBe("visible");
  });

  it("makes the native initialization sheet body scrollable at narrow phone widths", () => {
    const host = document.createElement("div"); host.className = "obe-g2-library-sheet-host";
    const modal = document.createElement("div"); modal.className = "modal obe-g2-lifecycle-modal obe-g2-initialization-modal";
    const content = document.createElement("div"); content.className = "modal-content";
    const root = document.createElement("section"); root.className = "obe-initialization"; root.style.width = "343px";
    const primary = document.createElement("button"); primary.className = "obe-initialization-primary"; root.append(primary);
    content.append(root); modal.append(content); host.append(modal); document.body.append(host);
    expect(styles).toContain(".obe-g2-library-sheet-host .modal.obe-g2-initialization-modal .modal-content");
    expect(getComputedStyle(content).overflowY).toBe("auto");
    expect(getComputedStyle(primary).width).toBe("100%");
  });

  it("scrolls only the initialization Home choice surface and avoids nested card padding", () => {
    const surface = document.createElement("div");
    surface.className = "obe-initialization-choice-layer obe-home-library-surface";
    surface.dataset.libraryContent = "initialization"; surface.style.height = "160px";
    const root = document.createElement("section"); root.className = "obe-initialization obe-initialization-first-read obe-initialization-home-inline";
    const footer = document.createElement("div"); footer.className = "obe-initialization-first-read-footer";
    const location = document.createElement("button"); location.textContent = "Library location";
    const prior = document.createElement("button"); prior.textContent = "Existing library or backup";
    footer.append(location, prior); root.append(footer); surface.append(root); document.body.append(surface);
    expect(getComputedStyle(surface).overflowY).toBe("auto");
    expect(styles).toContain("overscroll-behavior:contain");
    expect(getComputedStyle(root).padding).toBe("0px");
    expect(getComputedStyle(footer).display).toBe("flex");
    expect(footer.querySelectorAll("button")).toHaveLength(2);
    expect(styles).not.toContain(".obe-home-library-surface[data-library-content=\"search\"]");
  });
});
