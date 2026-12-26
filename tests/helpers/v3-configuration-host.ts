import { createDomainError, isSafeRelativePath } from "../../src/data/contracts";
import { workspaceRecoveryCheckpoint, workspaceRecoveryFailureDetail } from "../../src/data/reader-data-contracts";
import { validateWorkspaceMarkerV3 } from "../../src/data/v3-models";
import { createWorkspacePaths } from "../../src/data/v3-paths";
import { V3_DEFAULT_SETTINGS } from "../../src/reader-layout/preferences";
import { extractRuntimeClassMethod, extractRuntimeFunction, parseRuntimeSourceFile, v3PluginSource } from "./runtime-sources";

const file = parseRuntimeSourceFile(v3PluginSource, "v3-plugin-orchestration.js");
const dependencies = { createDomainError, isSafeRelativePath, workspaceRecoveryCheckpoint, workspaceRecoveryFailureDetail,
  validateWorkspaceMarkerV3, createWorkspacePaths, V3_DEFAULT_SETTINGS };
const functions = ["captureV3ConfigurationHost", "configurationBlocksData", "readablePluginConfiguration", "configuredV3DataEnabled",
  "v3DiagnosticDataProperty", "v3WorkspaceDiagnosticPath", "sanitizeV3WorkspaceFailureSnapshot", "snapshotV3WorkspaceFailure",
  "v3WorkspaceRecoveryState", "v3WorkspaceRecoverySame", "readDesktopWorkspaceMarker"].map(name => extractRuntimeFunction(file, name)).join("\n");
const methods = ["_readV3OperationConfiguration", "_requireV3OperationMode", "_configurationUnavailable", "_configurationNeedsReload", "_observeV3WorkspaceRecoveryState"]
  .map(name => extractRuntimeClassMethod(file, "ReadingLibraryPlugin", name)).join(",\n");

/** Use the real closure and method bodies while each host fixture supplies its own Vault and loadData. */
export const { captureV3ConfigurationHost, readDesktopWorkspaceMarker, v3ConfigurationHostMethods } =
  Function(...Object.keys(dependencies), `${functions}
    return { captureV3ConfigurationHost, readDesktopWorkspaceMarker, v3ConfigurationHostMethods: {${methods}} };`)(...Object.values(dependencies));

/** The fixture implements only marker reads; an unexpected path is a fixture error. */
export function fixtureWorkspaceMarkerReader(workspaceId: () => string) {
  return async (path: string, context: { operationId: string }) => {
    if (path !== createWorkspacePaths("ob-ebook").V3_MARKER) throw new Error(`Unexpected marker read: ${path}`);
    const value = { kind: "ob-ebook-workspace", schemaVersion: 2, bookNoteOwnership: "paired-v1", dataModel: "ob-ebook-v3",
      workspaceId: workspaceId(), createdAt: "2026-11-11T00:00:00.000Z" };
    return { ok: true, operationId: context.operationId, value: new TextEncoder().encode(JSON.stringify(value)) };
  };
}
