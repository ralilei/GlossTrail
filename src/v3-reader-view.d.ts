import type { V3DesktopReaderBase } from "./reader-host/v3-hosts";

export type V3ReaderViewState = { bookId: string; workspaceId: string } | { bookId: string | null };
export const V3ReaderView: new (leaf: unknown, plugin: unknown) => V3DesktopReaderBase & {
  getState(): V3ReaderViewState;
};
