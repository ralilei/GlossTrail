import type { App, PluginSettingTab, SettingDefinitionItem } from "obsidian";
import type { V3PluginPreferences } from "./v3-plugin-preferences";

export const V3_SETTING_KEYS: readonly string[];

export function runtimeWorkspaceVault(plugin: unknown): unknown;
export function v3WorkspacePaths(root?: string): unknown;
export function configurationBlocksData(plugin: unknown): boolean;
export function initializationUiAvailable(plugin: unknown): boolean;
export function readablePluginConfiguration(data: unknown): boolean;
export function configuredV3DataEnabled(data: unknown): boolean | undefined;
export function obsidianUiLanguage(): string;
export function v3SettingsSnapshot(settings: unknown): Record<string, unknown>;
export function mergeV3Settings(
  fresh: unknown,
  snapshot: Record<string, unknown>,
  profile: { key: string; values: Record<string, unknown> } | null,
): Record<string, unknown>;
export function beginV3OpeningEvidence(view: unknown, bookId?: string | null): unknown;
export function recordV3OpeningException(view: unknown, error: unknown, site: string, evidence?: unknown): void;
export function recordV3Diagnostic(plugin: unknown, entry: Record<string, unknown>): void;
export function copyV3DiagnosticsForPlugin(plugin: unknown): Promise<void>;
export function copyV3WorkspaceDiagnostics(plugin: unknown, owner?: Document): Promise<void>;
export function v3WorkspaceRecoveryIsCurrent(plugin: unknown): boolean;
export function openV3WorkspaceRecovery(plugin: unknown): unknown;
export function appendV3WorkspaceRecoveryActions(
  plugin: unknown,
  container: HTMLElement,
  isCurrent: () => boolean,
  openBackupRestore: (returnFocus?: HTMLElement | null, onReturn?: () => void) => unknown,
): void;

export const v3PluginMethods: Record<string, unknown> & ThisType<Record<string, unknown>>;

export class V3SettingsTab extends PluginSettingTab {
  _page: { remount: () => void; dispose?: () => void } | null;
  constructor(app: App, plugin: unknown);
  getSettingDefinitions(): SettingDefinitionItem[];
  hide(): void;
}

export type V3PluginPreferencesLike = V3PluginPreferences;
