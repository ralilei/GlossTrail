import type { ReaderLayoutSettings } from "./reader-layout";

/** Brand-neutral persisted settings contract preserved across clean-room migration. */
export interface V3GenericPreferences extends ReaderLayoutSettings {
  language?: string;
  languagePicked?: boolean;
  v3DataEnabled?: boolean;
  showTechnicalWorkspace?: boolean;
  exportColors?: boolean;
  translateEnabled?: boolean;
  translateTo?: string;
  libCoverSize?: number;
  libCategory?: string;
  readerAdvOpen?: boolean;
  readerHistOpen?: boolean;
  navMode?: string;
  timerEnabled?: boolean;
  dailyGoalMin?: number;
  immersive?: boolean;
  quoteTemplate?: string;
  quoteBacklinks?: boolean;
  quoteBacklinkLabel?: string;
  noteOpenMode?: string;
  maxLineCh?: number;
  readMode?: "pages" | "scroll";
}

export interface V3ProtocolParams {
  workspace?: string;
  book?: string;
  annotation?: string;
  [key: string]: unknown;
}

export interface PluginCommandDescriptor {
  readonly id: string;
  readonly nameKey: string;
  readonly nameArgs?: readonly unknown[];
}

export interface PluginHostEntry {
  settings: V3GenericPreferences;
  onload(): Promise<void>;
  onunload(): void;
  openLibrary(inNewWindow?: boolean, options?: Record<string, unknown>): Promise<unknown>;
  openReaderForBook(bookId: string, request?: unknown, source?: unknown): Promise<unknown>;
  loadAll(): Promise<void>;
  saveAll(): Promise<void>;
}
