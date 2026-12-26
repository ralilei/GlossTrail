import type { BackupInventoryFile, BackupManifest } from "./reader-data-contracts";

type Profile = BackupManifest["profile"];
type Kind = BackupInventoryFile["kind"];

/** Wire eligibility only. A manifest does not assert that the live library was unscoped. */
export function backupProfileAllows(profile: Profile, kind: Kind): boolean {
  switch (profile) {
    case "knowledge": return kind === "note";
    case "workspace": return kind === "marker" || kind === "workspace" || kind === "state" || kind === "note" || kind === "ownership";
    case "full": return kind === "marker" || kind === "workspace" || kind === "state" || kind === "note" || kind === "ownership"
      || kind === "source" || kind === "reading-stats";
    default: return false;
  }
}

/** Scope and ownership are known while generating/assessing an inventory, never guessed from its filename. */
export function inventoryAllowsMember(profile: Profile, kind: Kind, bookScoped: boolean, requiresOwnership: boolean): boolean {
  if (typeof bookScoped !== "boolean" || typeof requiresOwnership !== "boolean" || !backupProfileAllows(profile, kind)) return false;
  if (kind === "ownership") return requiresOwnership;
  if (kind === "reading-stats") return !bookScoped;
  return true;
}
