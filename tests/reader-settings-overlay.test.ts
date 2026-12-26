import { afterEach, describe, expect, it } from "vitest";
import { isolateReaderSettingsBackground } from "../src/reader-settings-overlay";
afterEach(() => { document.body.replaceChildren(); });
describe("settings/read-only background leases", () => {
  it("does not let late teardown reactivate a newer live surface's background", () => {
    const root = document.createElement("main"), content = document.createElement("article"), first = document.createElement("div");
    root.append(content, first); document.body.append(root);
    const releaseFirst = isolateReaderSettingsBackground(root, first), second = document.createElement("div"); root.append(second);
    const releaseSecond = isolateReaderSettingsBackground(root, second);
    releaseFirst(); releaseFirst(); expect(content.hasAttribute("inert")).toBe(true);
    releaseSecond(); expect(content.hasAttribute("inert")).toBe(false);
  });
  it("restores preexisting inert state and never touches a different Reader root", () => {
    const root = document.createElement("div"), blocked = document.createElement("div"), overlay = document.createElement("div"), other = document.createElement("div");
    blocked.inert = true; blocked.setAttribute("inert", ""); root.append(blocked, overlay); document.body.append(root, other);
    const release = isolateReaderSettingsBackground(root, overlay); expect(other.hasAttribute("inert")).toBe(false); release();
    expect(blocked.inert).toBe(true); expect(blocked.hasAttribute("inert")).toBe(true);
  });
});
