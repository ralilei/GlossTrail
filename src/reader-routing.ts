export type ReaderNavigationKind = "annotation" | "block" | "page";

export interface ReaderNavigationInput {
  kind: ReaderNavigationKind;
  filePath: string;
  bookId?: string;
  annotationId?: string;
  block?: number;
  page?: number;
}

export interface ReaderNavigationRequest extends ReaderNavigationInput {
  token: number;
  reader?: unknown;
  generation?: number;
  result?: unknown;
}

export interface ReaderLike {
  file?: { path?: string } | null;
}

export interface ReaderTargetOptions<T extends ReaderLike> {
  isMobile: boolean;
  filePath: string;
  desktopReaders?: T[];
  mobileReader?: T | null;
}

export function resolveReaderTarget<T extends ReaderLike>({
  isMobile,
  filePath,
  desktopReaders = [],
  mobileReader = null,
}: ReaderTargetOptions<T>): T | null {
  if (isMobile) return mobileReader?.file?.path === filePath ? mobileReader : null;
  return desktopReaders.find((reader) => reader?.file?.path === filePath) || null;
}

export function isSupportedReaderExtension(extension: unknown): boolean {
  if (typeof extension !== "string") return false;
  const value = extension.toLowerCase();
  return value === "epub" || value === "fb2" || value === "pdf";
}

export class ReaderNavigationCoordinator {
  private nextToken = 0;
  private currentRequest: ReaderNavigationRequest | null = null;

  get pending(): ReaderNavigationRequest | null {
    return this.currentRequest;
  }

  request(input: ReaderNavigationInput): ReaderNavigationRequest {
    const request: ReaderNavigationRequest = { ...input, token: ++this.nextToken };
    this.currentRequest = request;
    return request;
  }

  getCurrent(token: number): ReaderNavigationRequest | null {
    return this.currentRequest?.token === token ? this.currentRequest : null;
  }

  isLatest(request: ReaderNavigationRequest): boolean {
    return this.currentRequest?.token === request.token;
  }

  bindTarget(request: ReaderNavigationRequest, reader: unknown, filePath: string): boolean {
    if (!this.isLatest(request) || request.filePath !== filePath) return false;
    if (request.reader && request.reader !== reader) return false;
    request.reader = reader;
    return true;
  }

  bindGeneration(
    request: ReaderNavigationRequest,
    reader: unknown,
    filePath: string,
    generation: number,
  ): boolean {
    if (!this.bindTarget(request, reader, filePath)) return false;
    request.generation = generation;
    return true;
  }

  matches(
    request: ReaderNavigationRequest,
    reader: unknown,
    filePath: string,
    generation?: number,
  ): boolean {
    if (!this.isLatest(request) || request.reader !== reader || request.filePath !== filePath) return false;
    return generation === undefined || request.generation === generation;
  }

  finish(
    request: ReaderNavigationRequest,
    reader: unknown,
    filePath: string,
    result: unknown,
    generation?: number,
  ): boolean {
    if (!this.matches(request, reader, filePath, generation)) return false;
    request.result = result;
    this.currentRequest = null;
    return true;
  }
}
