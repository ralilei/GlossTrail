import type { DataAdapter } from "obsidian";
import { isSafeRelativePath, type JsonObject } from "./data/contracts";

export class PluginConfigurationReadError extends Error {
  constructor(readonly kind: 'invalid' | 'unreadable' | 'missing', cause?: unknown) {
    super(
      kind === 'invalid' ? 'invalid-plugin-configuration' : `plugin-configuration-${kind}`,
      { cause },
    );
  }
}

export async function readPluginConfiguration(
  adapter: Pick<DataAdapter, 'read' | 'list'>,
  directory: string | undefined,
): Promise<JsonObject | null> {
  if (!isSafeRelativePath(directory)) {
    throw new PluginConfigurationReadError('unreadable');
  }

  const target = `${directory}/data.json`;
  let raw: unknown;

  try {
    raw = await adapter.read(target);
  } catch (readCause) {
    const code = (readCause as { code?: unknown } | null)?.code;

    if (code !== undefined && code !== 'ENOENT') {
      throw new PluginConfigurationReadError('unreadable', readCause);
    }

    try {
      const { files, folders } = await adapter.list(directory);
      const prefix = `${directory}/`;
      // A read error alone (even missing-file) cannot distinguish a missing parent,
      // unreadable directory, or a differently cased file of the same name.
      if (Array.isArray(files) && Array.isArray(folders) && [...files, ...folders].every(entry =>
        typeof entry === 'string' && entry.startsWith(prefix) && entry.toLowerCase() !== target.toLowerCase())) {
        return null;
      }
    } catch {
      // Preserve the read failure as the diagnostic cause.
    }

    throw new PluginConfigurationReadError('unreadable', readCause);
  }

  if (typeof raw !== 'string') {
    throw new PluginConfigurationReadError('unreadable');
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('expected-configuration-object');
    }
    return parsed as JsonObject;
  } catch (cause) {
    throw new PluginConfigurationReadError('invalid', cause);
  }
}
