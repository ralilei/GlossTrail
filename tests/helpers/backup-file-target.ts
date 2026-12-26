import { vi } from "vitest";
import type { BackupFileTarget } from "../../src/backup-file-target";

/** Small-fixture external storage, not a production or Native file-system implementation. */
export function memoryBackupFileTarget(fileName: string, options: {
  kind?: BackupFileTarget["kind"];
  FileType?: typeof File;
  onWrite?: (chunk: Uint8Array) => Promise<void>;
  onFinish?: () => Promise<void>;
  onAbort?: () => Promise<void>;
  onRelease?: () => Promise<void>;
  onShare?: (file: File) => Promise<"shared" | "cancelled">;
} = {}) {
  const chunks: Uint8Array[] = [];
  let finished = false;
  const bytes = () => {
    const result = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
    return result;
  };
  const file = () => new (options.FileType || File)([bytes().buffer], fileName, { type: "application/zip" });
  return {
    kind: options.kind || "chosen-file", fileName, bytes, file,
    write: vi.fn(async (chunk: Uint8Array) => {
      if (finished) throw new Error("Target already finished");
      chunks.push(Uint8Array.from(chunk));
      await options.onWrite?.(chunk);
    }),
    finish: vi.fn(async () => {
      await options.onFinish?.(); finished = true;
      const stored = bytes();
      return { size: stored.length, read: async (offset: number, length: number) => stored.slice(offset, offset + length) };
    }),
    abort: vi.fn(async () => { await options.onAbort?.(); }),
    release: vi.fn(async () => { await options.onRelease?.(); }),
    share: vi.fn(async () => options.onShare ? options.onShare(file()) : "shared" as const),
  } satisfies BackupFileTarget & { bytes(): Uint8Array; file(): File };
}

export function memoryBackupFilePicker(options: Parameters<typeof memoryBackupFileTarget>[1] = {}) {
  const targets: ReturnType<typeof memoryBackupFileTarget>[] = [];
  const choose = vi.fn(async (name: string, _signal: AbortSignal) => {
    const target = memoryBackupFileTarget(name, options);
    targets.push(target);
    return target;
  });
  return { choose, targets };
}
