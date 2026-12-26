import { describe, expect, it } from "vitest";
import { backupProfileAllows, inventoryAllowsMember } from "../src/data/backup-member-policy";
import type { BackupManifest, BackupInventoryFile } from "../src/data/reader-data-contracts";

type Profile = BackupManifest["profile"];
type Kind = BackupInventoryFile["kind"];
const all: Kind[] = ["marker", "workspace", "state", "note", "ownership", "source", "reading-stats"];
const matrix: Record<Profile, Kind[]> = {
  knowledge: ["note"], workspace: ["marker", "workspace", "state", "note", "ownership"], full: all,
};

describe("R4 backup profiles and live scope", () => {
  it.each(Object.keys(matrix) as Profile[])("preserves the %s wire and scoped inventories", profile => {
    expect(all.filter(kind => backupProfileAllows(profile, kind))).toEqual(matrix[profile]);
    for (const single of [false, true]) for (const paired of [false, true]) {
      const expected = matrix[profile].filter(k => (k !== "ownership" || paired) && (k !== "reading-stats" || !single));
      expect(all.filter(k => inventoryAllowsMember(profile, k, single, paired))).toEqual(expected);
    }
  });
  it("does not treat runtime unknowns as content or collection scope", () => {
    for (const bad of [undefined, null, "constructor", "unknown", 1, {}]) {
      expect(backupProfileAllows(bad as Profile, "note")).toBe(false);
      expect(backupProfileAllows("full", bad as Kind)).toBe(false);
      expect(inventoryAllowsMember("full", "reading-stats", bad as boolean, false)).toBe(false);
      expect(inventoryAllowsMember("workspace", "ownership", false, bad as boolean)).toBe(false);
    }
  });
});
