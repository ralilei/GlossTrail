export const STABLE_ID_MAX_LENGTH = 128;
export const MAX_OPERATION_ID_LENGTH = 128;
export const MAX_PATH_LENGTH = 1024;
export const MAX_REASON_LENGTH = 1024;
export const MAX_JSON_DEPTH = 32;

export type StableId = string;
export type WorkspaceId = StableId;
export type BookId = StableId;
export type AnnotationId = StableId;
export type OperationId = string;

export const PUBLICATION_FORMATS = ["epub", "fb2", "pdf"] as const;
export type PublicationFormat = (typeof PUBLICATION_FORMATS)[number];
export type BookFormat = PublicationFormat;

export const ANNOTATION_COLORS = ["yellow", "green", "blue", "pink"] as const;
export type AnnotationColor = (typeof ANNOTATION_COLORS)[number];
export type HighlightColor = AnnotationColor;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };

export interface OperationContext {
  operationId: OperationId;
  bookId?: BookId;
  generation: number;
  signal: AbortSignal;
}

export const DOMAIN_ERROR_CODES = [
  "invalid-input",
  "unsupported",
  "missing",
  "source-changed",
  "conflict",
  "stale",
  "cancelled",
  "partial",
  "failed",
  "security-rejected",
] as const;

export type ErrorCode = (typeof DOMAIN_ERROR_CODES)[number];
export type DomainErrorCode = ErrorCode;

export const DOMAIN_USER_ACTIONS = ["retry", "resolve", "copy-draft", "repair", "open", "cancel"] as const;
export type DomainUserAction = (typeof DOMAIN_USER_ACTIONS)[number];

export interface DomainError {
  code: ErrorCode;
  retryable: boolean;
  userAction?: DomainUserAction;
  /** A safe, user-visible summary. Detailed diagnostics belong in cause. */
  message?: string;
  cause?: unknown;
}

export interface DomainErrorOptions {
  retryable?: boolean;
  userAction?: DomainUserAction;
  message?: string;
  cause?: unknown;
}

export type Result<T> =
  | { ok: true; value: T; operationId: OperationId }
  | { ok: false; error: DomainError; operationId: OperationId };

export interface PublicationSourceRef {
  sourceId: StableId;
  format: PublicationFormat;
  relativePath: string;
}

export interface PublicationMetadata {
  title: string;
  authors: readonly string[];
  format: PublicationFormat;
}

export const LOCATOR_KINDS = ["epub-text", "fb2-text", "pdf"] as const;
export type LocatorKind = (typeof LOCATOR_KINDS)[number];

/**
 * The generic domain envelope stays JSON-safe and compatible with G1 / other
 * formats. EPUB read capabilities opt into the strict typed payload below;
 * accepting this envelope alone is not EPUB locator conformance.
 */
export interface EpubTextLocator {
  kind: "epub-text";
  payload: JsonObject;
}

export type EpubTextLocatorV3 = EpubTextLocator;

export const EPUB_TEXT_NORMALIZATION = "safe-content-utf16-v1" as const;
export const EPUB_QUOTE_CONTEXT_LENGTH = 64;

export type EpubTextRange = { unit: "utf16"; start: number; end: number };
export type EpubTextQuote = {
  normalization: typeof EPUB_TEXT_NORMALIZATION;
  exact: string;
  prefix: string;
  suffix: string;
};
/** Resume-only selector for one occurrence of a checked raster member in these exact source bytes. */
export type EpubImagePoint = { cfiPath: string; offset: number; sourceSha256: string };
export type EpubTextLocatorPayload = {
  href: string;
  range: EpubTextRange;
  quote: EpubTextQuote;
  /** Opaque unless the versioned EPUB image resume profile is explicitly recognized. */
  cfi?: string;
  sectionFingerprint?: string;
};
export type TypedEpubTextLocator = { kind: "epub-text"; payload: EpubTextLocatorPayload };

/** Runtime-only selection provenance; none of these tokens enter the persisted locator. */
export type EpubSelectionPayload = EpubTextLocatorPayload & {
  sourceId: StableId;
  generation: number;
  purpose: "highlight" | "resume";
};

export interface Fb2TextLocator {
  kind: "fb2-text";
  payload: JsonObject;
}

export interface PdfLocator {
  kind: "pdf";
  payload: JsonObject;
}

export type LocatorV3 = EpubTextLocator | Fb2TextLocator | PdfLocator;

export const LOCATOR_RESOLUTION_STATUSES = [
  "exact",
  "approximate",
  "ambiguous",
  "missing",
  "source-changed",
  "source-missing",
] as const;
export type LocatorResolutionStatus = (typeof LOCATOR_RESOLUTION_STATUSES)[number];

export type LocatorResolution =
  | { status: "exact"; payload: JsonObject; reason?: string }
  | { status: "approximate"; payload: JsonObject; reason: string }
  | { status: "ambiguous"; candidates: readonly JsonObject[]; reason?: string }
  | { status: "missing" | "source-changed" | "source-missing"; reason: string };

/**
 * Selection remains format-discriminated and opaque at this boundary. DOM,
 * Range, PDF worker and parser-private values must stay inside adapters.
 */
export interface SelectionSnapshot {
  format: PublicationFormat;
  payload: JsonObject;
}

export interface SearchHit {
  excerpt: string;
  locator: LocatorV3;
}

export const NAVIGATION_KINDS = ["toc", "page-list", "fragment"] as const;
export type NavigationKind = (typeof NAVIGATION_KINDS)[number];
export type NavigationAvailability = "available" | "missing";

export interface NavigationEntry {
  id: string;
  label: string;
  kind: NavigationKind;
  level: number;
  availability: NavigationAvailability;
  /** Runtime-only section fallback, not evidence of authored chapter boundaries. */
  isSectionFallback?: boolean;
  /** G2 read-only spine index; no G3 locator semantics. */
  sectionIndex?: number;
  /** Optional handle-local safe DOM target; never a persisted locator or executable URL. */
  targetToken?: string;
  locator?: LocatorV3;
  children?: readonly NavigationEntry[];
}

export interface PublicationNavigation {
  entries: readonly NavigationEntry[];
}

/** Transient exact rendered target, meaningful only within one open PublicationHandle. */
export interface PublicationRuntimeTarget {
  token: string;
  sectionIndex: number;
}

export type ValidationCode =
  | "invalid-type"
  | "invalid-id"
  | "invalid-format"
  | "invalid-color"
  | "invalid-context"
  | "invalid-locator"
  | "invalid-field"
  | "unsupported"
  | "security-rejected";

export interface ValidationIssue {
  code: ValidationCode;
  path: string;
  message: string;
}

export type ValidationResult<T> =
  | { ok: true; value: T; issues: [] }
  | { ok: false; issues: ValidationIssue[] };

const CONTROL_OR_FORMAT_CHARACTERS = /[\p{Cc}\p{Cf}]/u;
const ASCII_SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const IMAGE_FINGERPRINT_PREFIX = "ob-epub-image-v1:sha256:";
const IMAGE_FINGERPRINT_PATTERN = /^ob-epub-image-v1:sha256:([0-9a-f]{64})$/;
const IMAGE_CFI_PATTERN = /^epubcfi\(([^@]{1,740})@50:([0-9]{1,2}(?:\.[0-9]{1,6})?)\)$/;
const IMAGE_CFI_PATH_PATTERN = /^\/(?:[2468]|[1-9][0-9]{0,8}[02468])\/(?:[2468]|[1-9][0-9]{0,8}[02468])!(?:\/(?:[2468]|[1-9][0-9]{0,8}[02468])){1,64}$/;

type RuntimeRecord = Record<string, unknown>;

function isOrdinaryRecord(value: unknown): value is RuntimeRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isWellFormedUtf16(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 >= value.length) return false;
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function isBoundedText(value: unknown, maxLength: number, nonempty = true): value is string {
  return (
    typeof value === "string" &&
    value.length <= maxLength &&
    isWellFormedUtf16(value) &&
    !CONTROL_OR_FORMAT_CHARACTERS.test(value) &&
    (!nonempty || value.trim().length > 0)
  );
}

function validationIssue(code: ValidationCode, path: string, message: string): ValidationIssue {
  return { code, path, message };
}

function validationFailure<T>(
  code: ValidationCode,
  path: string,
  message: string,
): ValidationResult<T> {
  return { ok: false, issues: [validationIssue(code, path, message)] };
}

function validationSuccess<T>(value: T): ValidationResult<T> {
  return { ok: true, value, issues: [] };
}

export function createDomainError(code: ErrorCode, options?: DomainErrorOptions): DomainError {
  const provided = options ?? undefined;
  return {
    code,
    retryable: provided?.retryable ?? false,
    ...(provided?.userAction !== undefined ? { userAction: provided.userAction } : {}),
    ...(provided?.message !== undefined ? { message: provided.message } : {}),
    ...(provided?.cause !== undefined ? { cause: provided.cause } : {}),
  };
}

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && (DOMAIN_ERROR_CODES as readonly string[]).includes(value);
}

export function isDomainUserAction(value: unknown): value is DomainUserAction {
  return typeof value === "string" && (DOMAIN_USER_ACTIONS as readonly string[]).includes(value);
}

export function isPublicationFormat(value: unknown): value is PublicationFormat {
  return typeof value === "string" && (PUBLICATION_FORMATS as readonly string[]).includes(value);
}

export function isAnnotationColor(value: unknown): value is AnnotationColor {
  return typeof value === "string" && (ANNOTATION_COLORS as readonly string[]).includes(value);
}

export function isLocatorKind(value: unknown): value is LocatorKind {
  return typeof value === "string" && (LOCATOR_KINDS as readonly string[]).includes(value);
}

export function isLocatorResolutionStatus(value: unknown): value is LocatorResolutionStatus {
  return typeof value === "string" &&
    (LOCATOR_RESOLUTION_STATUSES as readonly string[]).includes(value);
}

export function isDomainError(value: unknown): value is DomainError {
  if (!isOrdinaryRecord(value) || !isErrorCode(value.code) || typeof value.retryable !== "boolean") {
    return false;
  }
  if (value.userAction !== undefined && !isDomainUserAction(value.userAction)) return false;
  if (value.message !== undefined && typeof value.message !== "string") return false;
  return true;
}

export function okResult<T>(operationId: OperationId, value: T): Result<T> {
  return { ok: true, value, operationId };
}

export function errorResult<T>(operationId: OperationId, error: DomainError): Result<T> {
  return { ok: false, error, operationId };
}

export function isResult(value: unknown): value is Result<unknown> {
  if (!isOrdinaryRecord(value) || !isBoundedText(value.operationId, MAX_OPERATION_ID_LENGTH)) {
    return false;
  }
  if (value.ok === true) return "value" in value;
  if (value.ok === false) return isDomainError(value.error);
  return false;
}

export function invalidInput(message: string, cause?: unknown): DomainError {
  return createDomainError("invalid-input", cause === undefined ? { message } : { message, cause });
}

export function unsupported(message: string, cause?: unknown): DomainError {
  return createDomainError("unsupported", cause === undefined ? { message } : { message, cause });
}

export function securityRejected(message: string, cause?: unknown): DomainError {
  return createDomainError(
    "security-rejected",
    cause === undefined
      ? { userAction: "repair", message }
      : { userAction: "repair", message, cause },
  );
}

export function isStableId(value: unknown): value is StableId {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= STABLE_ID_MAX_LENGTH &&
    /^[A-Za-z0-9_-]+$/.test(value)
  );
}

export const isValidStableId: typeof isStableId = isStableId;

export function isValidWorkspaceId(value: unknown): value is WorkspaceId {
  return isStableId(value);
}

export function isValidBookId(value: unknown): value is BookId {
  return isStableId(value);
}

export function isValidAnnotationId(value: unknown): value is AnnotationId {
  return isStableId(value);
}

export function validateStableId(value: unknown, path = "id"): ValidationResult<StableId> {
  if (!isStableId(value)) {
    return validationFailure(
      "invalid-id",
      path,
      "value must be 1-128 ASCII letters, digits, underscores, or hyphens",
    );
  }
  return validationSuccess(value);
}

function validateNamedStableId<T extends string>(value: unknown, path: string): ValidationResult<T> {
  if (!isStableId(value)) {
    return validationFailure(
      "invalid-id",
      path,
      "value must be 1-128 ASCII letters, digits, underscores, or hyphens",
    );
  }
  return validationSuccess(value as T);
}

export function validateWorkspaceId(value: unknown): ValidationResult<WorkspaceId> {
  return validateNamedStableId<WorkspaceId>(value, "workspaceId");
}

export function validateBookId(value: unknown): ValidationResult<BookId> {
  return validateNamedStableId<BookId>(value, "bookId");
}

export function validateAnnotationId(value: unknown): ValidationResult<AnnotationId> {
  return validateNamedStableId<AnnotationId>(value, "annotationId");
}

export function validatePublicationFormat(
  value: unknown,
  path = "format",
): ValidationResult<PublicationFormat> {
  if (!isPublicationFormat(value)) {
    return validationFailure("invalid-format", path, "format must be epub, fb2, or pdf");
  }
  return validationSuccess(value);
}

export function validateAnnotationColor(
  value: unknown,
  path = "color",
): ValidationResult<AnnotationColor> {
  if (!isAnnotationColor(value)) {
    return validationFailure("invalid-color", path, "color must be yellow, green, blue, or pink");
  }
  return validationSuccess(value);
}

export function validateOperationContext(value: unknown): ValidationResult<OperationContext> {
  if (!isOrdinaryRecord(value)) {
    return validationFailure("invalid-type", "context", "operation context must be an object");
  }

  const issues: ValidationIssue[] = [];
  if (!isBoundedText(value.operationId, MAX_OPERATION_ID_LENGTH)) {
    issues.push(validationIssue(
      "invalid-context",
      "operationId",
      "operationId must be a non-empty bounded string",
    ));
  }
  if (value.bookId !== undefined && !isStableId(value.bookId)) {
    issues.push(validationIssue("invalid-id", "bookId", "bookId must be a stable ID when provided"));
  }
  if (
    typeof value.generation !== "number" ||
    !Number.isInteger(value.generation) ||
    value.generation < 0
  ) {
    issues.push(validationIssue(
      "invalid-context",
      "generation",
      "generation must be a non-negative integer",
    ));
  }

  const signal = value.signal;
  if (
    !isOrdinaryRecord(signal) ||
    typeof signal.aborted !== "boolean" ||
    typeof signal.addEventListener !== "function" ||
    typeof signal.removeEventListener !== "function"
  ) {
    issues.push(validationIssue(
      "invalid-context",
      "signal",
      "signal must be an AbortSignal-like cancellation signal",
    ));
  }

  return issues.length > 0
    ? { ok: false, issues }
    : validationSuccess(value as unknown as OperationContext);
}

export function isOperationContext(value: unknown): value is OperationContext {
  return validateOperationContext(value).ok;
}

export function operationContextError(context: OperationContext): DomainError | null {
  const result = validateOperationContext(context);
  return result.ok ? null : invalidInput(result.issues[0].message);
}

export function isSafeRelativePath(value: unknown): value is string {
  if (
    !isBoundedText(value, MAX_PATH_LENGTH) ||
    value.trim() !== value ||
    value.includes("\\") ||
    value.startsWith("/") ||
    ASCII_SCHEME_PREFIX.test(value)
  ) {
    return false;
  }
  return value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

export function validatePublicationSourceRef(source: unknown): DomainError | null {
  if (!isOrdinaryRecord(source)) return invalidInput("publication source must be an object");
  if (!isStableId(source.sourceId)) return invalidInput("sourceId must be a stable ID");
  if (!isPublicationFormat(source.format)) return invalidInput("unsupported publication format");
  if (!isSafeRelativePath(source.relativePath)) {
    return securityRejected("source path must be a safe relative path");
  }

  const lastSegment = source.relativePath.slice(source.relativePath.lastIndexOf("/") + 1);
  const extension = lastSegment.slice(lastSegment.lastIndexOf(".") + 1).toLowerCase();
  return extension === source.format
    ? null
    : invalidInput("source path extension must match format");
}

export function isPublicationRuntimeToken(value: unknown, scope?: string): value is string {
  if (typeof value !== "string") return false;
  const match = /^er-([0-9a-f]{32})-(?:0|[1-9][0-9]{0,9})$/.exec(value);
  return match !== null && (scope === undefined || match[1] === scope);
}

// The active path is bounded by MAX_JSON_DEPTH. One stack per validation
// distinguishes cycles from shared children without per-node weak entries.
function isJsonAt(value: unknown, depth: number, ancestors: object[]): value is JsonValue {
  if (depth > MAX_JSON_DEPTH) return false;
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;

  try {
    if (ancestors.includes(value)) return false;
    ancestors.push(value);
    try {
      if (Array.isArray(value)) {
        const keys = Reflect.ownKeys(value);
        const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
        if (
          !lengthDescriptor ||
          !("value" in lengthDescriptor) ||
          lengthDescriptor.enumerable ||
          typeof lengthDescriptor.value !== "number" ||
          !Number.isInteger(lengthDescriptor.value) ||
          lengthDescriptor.value < 0 ||
          lengthDescriptor.value > 0xffffffff
        ) {
          return false;
        }
        const length = lengthDescriptor.value;
        if (keys.length !== length + 1) return false;

        for (const key of keys) {
          if (key === "length") continue;
          if (typeof key !== "string") return false;
          const index = Number(key);
          if (
            !Number.isInteger(index) ||
            index < 0 ||
            index >= length ||
            index > 0xfffffffe ||
            String(index) !== key
          ) {
            return false;
          }
          const descriptor = Object.getOwnPropertyDescriptor(value, key);
          if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) return false;
        }

        for (let index = 0; index < length; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
          if (
            !descriptor ||
            !descriptor.enumerable ||
            !("value" in descriptor) ||
            !isJsonAt(descriptor.value, depth + 1, ancestors)
          ) {
            return false;
          }
        }
        return true;
      }

      const prototype: unknown = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) return false;
      for (const key of Reflect.ownKeys(value)) {
        if (typeof key !== "string" || CONTROL_OR_FORMAT_CHARACTERS.test(key)) return false;
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (
          !descriptor ||
          !descriptor.enumerable ||
          !("value" in descriptor) ||
          !isJsonAt(descriptor.value, depth + 1, ancestors)
        ) {
          return false;
        }
      }
      return true;
    } finally {
      ancestors.pop();
    }
  } catch {
    return false;
  }
}

export function isJsonValue(value: unknown): value is JsonValue {
  return isJsonAt(value, 0, []);
}

export function isJsonObject(value: unknown): value is JsonObject {
  return isOrdinaryRecord(value) && isJsonValue(value);
}

export function sameJsonValue(left: JsonValue, right: JsonValue): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== typeof right) return false;
  if (typeof left !== "object" || typeof right !== "object") return left === right;

  const leftIsArray = Array.isArray(left);
  const rightIsArray = Array.isArray(right);
  if (leftIsArray || rightIsArray) {
    if (!leftIsArray || !rightIsArray || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!sameJsonValue((left as readonly JsonValue[])[index], (right as readonly JsonValue[])[index])) return false;
    }
    return true;
  }

  const leftObject = left as JsonObject;
  const rightObject = right as JsonObject;
  const leftKeys = Object.keys(leftObject);
  if (leftKeys.length !== Object.keys(rightObject).length) return false;
  for (const key of leftKeys) {
    if (
      !Object.prototype.hasOwnProperty.call(rightObject, key) ||
      !sameJsonValue(leftObject[key], rightObject[key])
    ) {
      return false;
    }
  }
  return true;
}

export function validateLocatorValue(value: unknown): ValidationResult<LocatorV3> {
  if (!isOrdinaryRecord(value)) {
    return validationFailure("invalid-type", "locator", "locator must be an object");
  }
  const kind = value.kind;
  if (!isLocatorKind(kind)) {
    return typeof kind === "string"
      ? validationFailure("unsupported", "locator.kind", "locator kind is not supported")
      : validationFailure("invalid-locator", "locator.kind", "locator.kind is required");
  }
  if (!isJsonObject(value.payload)) {
    return validationFailure("invalid-locator", "locator.payload", "locator payload must be a JSON object");
  }
  return validationSuccess(value as unknown as LocatorV3);
}

function domainErrorFromValidationIssue(issue: ValidationIssue): DomainError {
  const code: string = issue.code;
  if (code === "security-rejected") return securityRejected(issue.message);
  if (code === "unsupported") return unsupported(issue.message);
  return invalidInput(issue.message);
}

export function validateLocator(value: unknown): DomainError | null {
  const result = validateLocatorValue(value);
  return result.ok ? null : domainErrorFromValidationIssue(result.issues[0]);
}

export function validateLocatorResolution(value: unknown): ValidationResult<LocatorResolution> {
  if (!isOrdinaryRecord(value)) {
    return validationFailure("invalid-type", "resolution", "locator resolution must be an object");
  }
  const status = value.status;
  if (!isLocatorResolutionStatus(status)) {
    return validationFailure("invalid-field", "resolution.status", "unsupported locator resolution status");
  }

  const issues: ValidationIssue[] = [];
  const addIssue = (path: string, message: string): void => {
    issues.push(validationIssue("invalid-field", path, message));
  };
  const optionalReason = (): void => {
    if (value.reason !== undefined && !isBoundedText(value.reason, MAX_REASON_LENGTH, false)) {
      addIssue("resolution.reason", "resolution reason must be a bounded string when present");
    }
  };

  if (status === "exact" || status === "approximate") {
    if (!isJsonObject(value.payload)) {
      addIssue("resolution.payload", "resolution payload must be a JSON object");
    }
    if (status === "approximate") {
      if (!isBoundedText(value.reason, MAX_REASON_LENGTH)) {
        addIssue("resolution.reason", "approximate resolution requires a reason");
      }
    } else {
      optionalReason();
    }
  } else if (status === "ambiguous") {
    const candidates = value.candidates;
    if (!Array.isArray(candidates) || candidates.length === 0) {
      addIssue("resolution.candidates", "ambiguous resolution requires candidates");
    } else {
      for (const [index, candidate] of candidates.entries()) {
        if (!isJsonObject(candidate)) {
          addIssue(`resolution.candidates[${index}]`, "candidate must be a JSON object");
        }
      }
    }
    optionalReason();
  } else if (!isBoundedText(value.reason, MAX_REASON_LENGTH)) {
    addIssue("resolution.reason", "resolution requires a reason");
  }

  return issues.length > 0
    ? { ok: false, issues }
    : validationSuccess(value as unknown as LocatorResolution);
}

function hasAllowedEnumerableOwnStringKeys(value: unknown, allowed: readonly string[]): value is RuntimeRecord {
  if (!isOrdinaryRecord(value)) return false;
  const allowedSet = new Set(allowed);
  return Object.keys(value).every((key) => allowedSet.has(key));
}

function hasOnlyJsonObjectKeys(value: JsonObject, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

export function epubMemberToHref(member: string): string {
  if (
    typeof member !== "string" ||
    member.length === 0 ||
    !isWellFormedUtf16(member) ||
    CONTROL_OR_FORMAT_CHARACTERS.test(member) ||
    member.includes("\\") ||
    ASCII_SCHEME_PREFIX.test(member)
  ) {
    throw new Error("unsafe EPUB member");
  }

  const segments = member.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error("unsafe EPUB member segments");
  }
  return segments.map((segment) =>
    encodeURIComponent(segment).replace(/[!'()*]/g, (character) =>
      `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
    ),
  ).join("/");
}

export function isCanonicalEpubHref(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    !isWellFormedUtf16(value) ||
    CONTROL_OR_FORMAT_CHARACTERS.test(value) ||
    value.includes("\\") ||
    value.includes("?") ||
    value.includes("#") ||
    ASCII_SCHEME_PREFIX.test(value)
  ) {
    return false;
  }
  try {
    const decodedSegments = value.split("/").map((segment) => decodeURIComponent(segment));
    if (decodedSegments.some((segment) =>
      segment.includes("\\") || segment.includes("/") || segment === "" || segment === "." || segment === "..",
    )) {
      return false;
    }
    return epubMemberToHref(decodedSegments.join("/")) === value;
  } catch {
    return false;
  }
}

export function isEpubTextRange(value: unknown): value is EpubTextRange {
  if (!hasAllowedEnumerableOwnStringKeys(value, ["unit", "start", "end"])) return false;
  return (
    value.unit === "utf16" &&
    typeof value.start === "number" &&
    Number.isSafeInteger(value.start) &&
    value.start >= 0 &&
    typeof value.end === "number" &&
    Number.isSafeInteger(value.end) &&
    value.end >= value.start
  );
}

export function isEpubTextQuote(value: unknown): value is EpubTextQuote {
  if (!hasAllowedEnumerableOwnStringKeys(value, ["normalization", "exact", "prefix", "suffix"])) {
    return false;
  }
  return (
    value.normalization === EPUB_TEXT_NORMALIZATION &&
    typeof value.exact === "string" &&
    isWellFormedUtf16(value.exact) &&
    typeof value.prefix === "string" &&
    value.prefix.length <= EPUB_QUOTE_CONTEXT_LENGTH &&
    isWellFormedUtf16(value.prefix) &&
    typeof value.suffix === "string" &&
    value.suffix.length <= EPUB_QUOTE_CONTEXT_LENGTH &&
    isWellFormedUtf16(value.suffix)
  );
}

export function isEpubImageCfiPath(value: unknown): value is string {
  return typeof value === "string" && IMAGE_CFI_PATH_PATTERN.test(value);
}

export function isEpubImagePoint(value: unknown): value is EpubImagePoint {
  if (!hasAllowedEnumerableOwnStringKeys(value, ["cfiPath", "offset", "sourceSha256"])) return false;
  return (
    isEpubImageCfiPath(value.cfiPath) &&
    typeof value.offset === "number" &&
    value.offset >= 0 &&
    value.offset < 1 &&
    typeof value.sourceSha256 === "string" &&
    /^[0-9a-f]{64}$/.test(value.sourceSha256)
  );
}

export function epubImagePointHints(
  point: EpubImagePoint,
): Required<Pick<EpubTextLocatorPayload, "cfi" | "sectionFingerprint">> {
  const percent = Math.min(99.999999, Number((point.offset * 100).toFixed(6)));
  return {
    cfi: `epubcfi(${point.cfiPath}@50:${percent})`,
    sectionFingerprint: `${IMAGE_FINGERPRINT_PREFIX}${point.sourceSha256}`,
  };
}

export function isEmptyEpubPoint(
  payload: Pick<EpubTextLocatorPayload, "range" | "quote">,
): boolean {
  return (
    payload.range.start === 0 &&
    payload.range.end === 0 &&
    payload.quote.exact === "" &&
    payload.quote.prefix === "" &&
    payload.quote.suffix === ""
  );
}

export function epubImagePointFromLocator(payload: EpubTextLocatorPayload): EpubImagePoint | null {
  if (!isEmptyEpubPoint(payload)) return null;
  const fingerprintMatch = typeof payload.sectionFingerprint === "string"
    ? IMAGE_FINGERPRINT_PATTERN.exec(payload.sectionFingerprint)
    : null;
  const cfiMatch = typeof payload.cfi === "string" ? IMAGE_CFI_PATTERN.exec(payload.cfi) : null;
  if (!fingerprintMatch || !cfiMatch) return null;

  const point: EpubImagePoint = {
    cfiPath: cfiMatch[1],
    offset: Number(cfiMatch[2]) / 100,
    sourceSha256: fingerprintMatch[1],
  };
  if (!isEpubImagePoint(point)) return null;
  const hints = epubImagePointHints(point);
  return hints.cfi === payload.cfi && hints.sectionFingerprint === payload.sectionFingerprint
    ? point
    : null;
}

function invalidEpubLocatorPayload(): ValidationResult<TypedEpubTextLocator> {
  return validationFailure(
    "invalid-locator",
    "locator.payload",
    "invalid canonical EPUB href, UTF-16 range, quote, or opaque hint",
  );
}

export function validateEpubTextLocator(
  value: unknown,
  allowImage = false,
): ValidationResult<TypedEpubTextLocator> {
  if (!isJsonObject(value) || !hasOnlyJsonObjectKeys(value, ["kind", "payload"]) ||
    value.kind !== "epub-text" || !isJsonObject(value.payload)) {
    return validationFailure("invalid-locator", "locator", "typed EPUB locator is required");
  }

  const payload = value.payload;
  if (
    !hasOnlyJsonObjectKeys(payload, ["href", "range", "quote", "cfi", "sectionFingerprint"]) ||
    !isCanonicalEpubHref(payload.href) ||
    !isEpubTextRange(payload.range) ||
    !isEpubTextQuote(payload.quote) ||
    payload.quote.exact.length !== payload.range.end - payload.range.start
  ) {
    return invalidEpubLocatorPayload();
  }
  if (
    (payload.cfi !== undefined && !isBoundedText(payload.cfi, Number.POSITIVE_INFINITY)) ||
    (payload.sectionFingerprint !== undefined &&
      !isBoundedText(payload.sectionFingerprint, Number.POSITIVE_INFINITY))
  ) {
    return invalidEpubLocatorPayload();
  }
  if (
    typeof payload.sectionFingerprint === "string" &&
    payload.sectionFingerprint.startsWith(IMAGE_FINGERPRINT_PREFIX) &&
    (!allowImage || epubImagePointFromLocator(payload as unknown as EpubTextLocatorPayload) === null)
  ) {
    return invalidEpubLocatorPayload();
  }
  return validationSuccess(value as unknown as TypedEpubTextLocator);
}
