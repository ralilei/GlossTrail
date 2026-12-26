export function pendingNativeBookDeletions(): WeakSet<object>;
export function g2Context(operationId: string, signal?: AbortSignal): {
  operationId: string;
  generation: number;
  signal: AbortSignal;
};
export const v3LibraryMethods: Record<string, unknown> & ThisType<Record<string, unknown>>;
