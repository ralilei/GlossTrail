import type {
  LocatorResolution,
  LocatorV3,
  JsonObject,
  OperationContext,
  PublicationFormat,
  PublicationMetadata,
  PublicationNavigation,
  PublicationRuntimeTarget,
  PublicationSourceRef,
  Result,
  SearchHit,
  SelectionSnapshot,
} from "./contracts";

/** Transient provenance supplied from BookDocumentV3.source, never persisted in PublicationSourceRef. */
export interface PublicationOpenOptions {
  /** Optional loading decoration from the same verified EPUB bytes as this open. */
  onLoadingCover?: (src: string) => void;
  /** Explicit integrity verification: a mismatch rejects the open. */
  expectedSha256?: string;
  /**
   * Current canonical-source qualification, not an open precondition or proof of
   * an old locator's capture source. Range disambiguation also needs that locator's
   * original captureSource. A mismatch preserves reading/context recovery but
   * refuses new captures from bytes outside the canonical source lineage.
   */
  locatorSourceSha256?: string;
}

/** Actual source bytes that produced this capture, not the Book's current descriptor. */
export type PublicationCaptureSource = JsonObject & { sha256: string; byteSize: number };
/** Optional for older adapters; absence is never inferred from the current Book or open digest. */
export type PublicationCaptureResult = Result<LocatorV3> & { captureSource?: PublicationCaptureSource };
export interface PublicationLocatorResolveOptions {
  /** Forward the original validated record's evidence; never fill it from the current Book. */
  captureSource?: PublicationCaptureSource;
}

/** One operation's owned byte snapshot; never a persisted entity or a reusable parser handle. */
export interface PublicationSourceLocatorRequest {
  source: PublicationSourceRef;
  bytes: Uint8Array;
  expectedSha256: string;
  expectedByteSize: number;
  locators: readonly LocatorV3[];
}

/**
 * Proves only the referenced positions, not displayability of every unreferenced chapter.
 * Results match input count/order and preserve original full-book section indices. Implementations
 * snapshot before awaiting, verify the whole source, and release all parser/section state before return.
 * Absence permits the caller's full-open fallback; a returned failure never does.
 */
export type ResolveSourceLocators = (
  request: PublicationSourceLocatorRequest, context: OperationContext,
) => Promise<Result<readonly LocatorResolution[]>>;

/**
 * Platform-neutral publication capability. Format adapters own parser-private
 * objects; this contract exposes only domain values and Result outcomes.
 */
export interface PublicationService {
  /** Optional one-shot EPUB position proof from already-read source bytes, without Vault access. */
  resolveSourceLocators?: ResolveSourceLocators;
  /** G2 pre-staging inspection; implementation must parse these bytes without Vault access. */
  inspectBytes?(bytes: Uint8Array, format: "epub", context: OperationContext): Promise<Result<PublicationMetadata>>;
  inspect(
    source: PublicationSourceRef,
    context: OperationContext,
  ): Promise<Result<PublicationMetadata>>;

  /** Read-only derived raster data URL; absent/unsupported cover is null, without opening a reader handle. */
  readCover?(source: PublicationSourceRef, context: OperationContext, expectedSource?: PublicationCoverSource): Promise<Result<string | null>>;

  open(
    source: PublicationSourceRef,
    context: OperationContext,
    options?: PublicationOpenOptions,
  ): Promise<Result<PublicationHandle>>;
}

/** Only these serializable node variants may cross the G2 content boundary. */
export type PublicationContentTag = "h1" | "h2" | "h3" | "h4" | "h5" | "h6"
  | "p" | "ul" | "ol" | "li" | "strong" | "em" | "b" | "i"
  | "blockquote" | "pre" | "code" | "br" | "div" | "span"
  | "table" | "thead" | "tbody" | "tfoot" | "tr" | "td" | "th" | "caption" | "sup" | "sub";

export type PublicationContentNode =
  | { kind: "text"; text: string }
  | { kind: "element"; tag: PublicationContentTag; children: readonly PublicationContentNode[];
      targetToken?: string; refToken?: string }
  | { kind: "image"; src: string; alt: string; targetToken?: string;
      /** Finite trusted layout hints; these do not prove successful decode or image position. */
      width?: number; height?: number;
      /** Original EPUB element CFI path; only used by the runtime image-position index. */
      imageCfiPath?: string };

export interface PublicationContentSection {
  sourceHref: string;
  /** Plain-text fallback; consumers must use textContent, never innerHTML. */
  text: string;
  /** Render by creating only allowlisted elements and setting text/alt/src properties. */
  nodes: readonly PublicationContentNode[];
  /** Generated scope and tokens are runtime-only; raw EPUB ids/hrefs never reach DOM attributes. */
  runtimeScope?: string;
  targetToken?: string;
}

export interface PublicationHandle {
  metadata(): PublicationMetadata;
  navigation(): PublicationNavigation;
  /** G2 read-only allowlisted content; implementations without this capability may omit it. */
  content?(): readonly PublicationContentSection[];
  /** Validate membership/liveness before following a runtime token, including TOC/page-list targets. */
  resolveNavigationTarget?(token: string, context: OperationContext): Promise<Result<PublicationRuntimeTarget>>;
  search(query: string, context: OperationContext): Promise<Result<ReadonlyArray<SearchHit>>>;
  captureLocator(
    selection: SelectionSnapshot,
    context: OperationContext,
  ): Promise<PublicationCaptureResult>;
  resolveLocator(
    locator: LocatorV3,
    context: OperationContext,
    options?: PublicationLocatorResolveOptions,
  ): Promise<Result<LocatorResolution>>;
  close(context: OperationContext): Promise<Result<void>>;
}

/**
 * A format adapter is an implementation seam, not a parser object exposed to
 * Application or Domain. The adapter may keep DOM/parser state privately.
 */
/** Require the late cover to match the concrete EPUB chosen by the caller. */
export type PublicationCoverSource = Readonly<{ byteSize: number; sha256: string }>;

export interface PublicationAdapter {
  readonly format: PublicationFormat;
  resolveSourceLocators?: ResolveSourceLocators;
  /** Optional until the G2 EPUB adapter implements byte inspection in Step 4. */
  inspectBytes?(bytes: Uint8Array, context: OperationContext): Promise<Result<PublicationMetadata>>;
  inspect(
    source: PublicationSourceRef,
    context: OperationContext,
  ): Promise<Result<PublicationMetadata>>;
  /** Read-only derived raster data URL; absent/unsupported cover is null, without opening a reader handle. */
  readCover?(source: PublicationSourceRef, context: OperationContext, expectedSource?: PublicationCoverSource): Promise<Result<string | null>>;

  open(
    source: PublicationSourceRef,
    context: OperationContext,
    options?: PublicationOpenOptions,
  ): Promise<Result<PublicationHandle>>;
}
