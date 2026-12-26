import {
  isJsonObject,
  isSafeRelativePath,
  isStableId,
  validateEpubTextLocator,
  type EpubTextLocatorPayload,
  type TypedEpubTextLocator,
  type AnnotationColor,
  type AnnotationId,
  type BookId,
  type JsonObject,
  type JsonValue,
  type ValidationIssue,
  type ValidationResult,
  type WorkspaceId,
} from "./contracts";

const SHA256_HEX_PATTERN = /^[A-Fa-f0-9]{64}$/;
const ENTRY_HASH_PATTERN = /^sha256:[a-f0-9]{64}$/;
const ISO_UTC_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

const WORKSPACE_MARKER_FIELDS = new Set([
  "kind",
  "dataModel",
  "schemaVersion",
  "workspaceId",
  "createdAt",
]);

const READING_STATE_FIELDS = new Set([
  "kind",
  "schemaVersion",
  "bookId",
  "revision",
  "resume",
  "portableView",
  "lastOpenedAt",
]);

export type WorkspaceMarkerV3 = JsonObject & {
  kind: "ob-ebook-workspace";
  dataModel: "ob-ebook-v3";
  workspaceId: WorkspaceId;
  createdAt: string;
} & (
  | { schemaVersion: 1; bookNoteOwnership?: never }
  | { schemaVersion: 2; bookNoteOwnership: "paired-v1" }
  | { schemaVersion: 3; bookNoteOwnership: "markdown-id-v1" }
);

/** Persisted locator outer wire; TBD-DATA-003 has not defined the nested structures. */
type OpaqueLocatorPart = Exclude<JsonValue, null>;

export type PersistedLocatorV3 =
  | (JsonObject & {
    kind: "epub-text";
    href: string;
    cfi?: string;
    range: OpaqueLocatorPart;
    quote: OpaqueLocatorPart;
    sectionFingerprint?: string;
  })
  | (JsonObject & {
    kind: "fb2-text";
    sectionId: string;
    range: OpaqueLocatorPart;
    quote: OpaqueLocatorPart;
    sectionFingerprint?: string;
  })
  | (JsonObject & {
    kind: "pdf";
    page: number;
    quote?: OpaqueLocatorPart;
    normalizedRects?: readonly OpaqueLocatorPart[];
  });

export type PersistedEpubTextLocatorV3 = JsonObject & EpubTextLocatorPayload & { kind: "epub-text" };

/** Persist only selector fields; the domain payload wrapper is not storage wire. */
export function encodeEpubLocatorV3(
  value: unknown,
  allowImage = false,
): ValidationResult<PersistedEpubTextLocatorV3> {
  const checked = validateEpubTextLocator(value, allowImage);
  if (!checked.ok) return checked;
  return validationSuccess({
    kind: "epub-text",
    ...copyEpubLocatorPayload(checked.value.payload),
  });
}

/** Unknown selectors stay rejected rather than being repaired during a read. */
export function decodeEpubLocatorV3(
  value: unknown,
  allowImage = false,
): ValidationResult<TypedEpubTextLocator> {
  if (!isJsonObject(value) || value.kind !== "epub-text") {
    return validationFailure({
      code: "invalid-locator",
      path: "locator",
      message: "flat EPUB locator is required",
    });
  }
  const { kind, ...payload } = value;
  const checked = validateEpubTextLocator({ kind, payload }, allowImage);
  if (!checked.ok) return checked;
  return validationSuccess({
    kind: "epub-text",
    payload: copyEpubLocatorPayload(checked.value.payload),
  });
}

function copyEpubLocatorPayload(payload: EpubTextLocatorPayload): EpubTextLocatorPayload {
  return {
    href: payload.href,
    range: { ...payload.range },
    quote: { ...payload.quote },
    ...(payload.cfi === undefined ? {} : { cfi: payload.cfi }),
    ...(payload.sectionFingerprint === undefined ? {} : { sectionFingerprint: payload.sectionFingerprint }),
  };
}

export type AnnotationV3 = JsonObject & {
  annotationId: AnnotationId;
  type: "highlight";
  color: AnnotationColor;
  locator: PersistedLocatorV3;
  sectionPath: readonly string[];
  excerpt: string;
  projectionState: "pending" | "consistent" | "detached";
  createdAt: string;
  updatedAt: string;
};

export type TombstoneV3 = JsonObject & {
  annotationId: AnnotationId;
  status: "pending" | "finalized";
  expectedEntryHash: string;
  createdAt: string;
  finalizedAt?: string;
};

/** Approved minimal bookmark wire: a stable identity and semantic text point, never layout state or user note text. */
export type BookmarkV3 = JsonObject & {
  bookmarkId: string;
  locator: PersistedEpubTextLocatorV3;
  createdAt: string;
};

export function validateBookmarkV3(value: unknown): ValidationResult<BookmarkV3> {
  if (!isJsonObject(value)) {
    return validationFailure({
      code: "invalid-type",
      path: "bookmark",
      message: "bookmark must be a JSON object",
    });
  }
  const issues: ValidationIssue[] = [];
  if (!isStableId(value.bookmarkId)) {
    issues.push({
      code: "invalid-id",
      path: "bookmarkId",
      message: "bookmarkId must be a stable opaque ID",
    });
  }
  if (!isUtcTimestamp(value.createdAt)) {
    issues.push({
      code: "invalid-field",
      path: "createdAt",
      message: "bookmark createdAt must be a valid UTC timestamp",
    });
  }
  const locator = decodeEpubLocatorV3(value.locator);
  if (!locator.ok) issues.push(...locator.issues);
  else if (locator.value.payload.range.start !== locator.value.payload.range.end) {
    issues.push({
      code: "invalid-locator",
      path: "locator.range",
      message: "bookmark requires a semantic text point",
    });
  }
  for (const key of Object.keys(value)) {
    if (key !== "bookmarkId" && key !== "locator" && key !== "createdAt") {
      issues.push({
        code: "invalid-field",
        path: key,
        message: "unsupported bookmark field",
      });
    }
  }
  if (issues.length > 0) return validationFailure(...issues);
  return validationSuccess(value as unknown as BookmarkV3);
}

export type BookDocumentV3 = JsonObject & {
  kind: "ob-ebook-book";
  schemaVersion: 1;
  bookId: BookId;
  revision: number;
  metadata: JsonObject & {
    title: string;
    authors: readonly string[];
    format: "epub";
  };
  source: JsonObject & {
    path: string;
    sha256: string;
    byteSize: number;
    contentFingerprint?: never;
  };
  note: JsonObject & {
    path: string;
    format: "reading-notes-v3";
  };
  annotations: readonly AnnotationV3[];
  bookmarks?: readonly BookmarkV3[];
  tombstones?: readonly TombstoneV3[];
  libraryMetadata?: JsonObject & {
    tags?: readonly string[];
    category?: string;
    /** Independent explicit intentions; absence means unmarked, never inferred from resume. */
    wantToReadAt?: string;
    completedAt?: string;
    /** Library presentation only; the registered Book and its assets remain active. */
    removedFromLibraryAt?: string;
  };
  createdAt: string;
  updatedAt: string;
};

export type ReadingResumeV3 = JsonObject & {
  locator: PersistedEpubTextLocatorV3;
  progress?: number;
  updatedAt: string;
  deviceId?: string;
};

export type ReadingStateV3 = JsonObject & {
  kind: "ob-ebook-reading-state";
  schemaVersion: 1;
  bookId: BookId;
  revision: number;
  resume?: ReadingResumeV3;
  portableView?: JsonObject & {
    readingMode?: "paged" | "scroll";
  };
  lastOpenedAt?: string;
};

export function validateWorkspaceMarkerV3(value: unknown): ValidationResult<WorkspaceMarkerV3> {
  if (!isJsonObject(value)) {
    return validationFailure({
      code: "invalid-type",
      path: "workspaceMarker",
      message: "workspace marker must be a JSON object",
    });
  }
  const issues: ValidationIssue[] = [];
  if (value.schemaVersion !== 2 && value.schemaVersion !== 3) {
    validateSchemaVersion(value.schemaVersion, "schemaVersion", issues);
  } else if (value.bookNoteOwnership !== (value.schemaVersion === 2 ? "paired-v1" : "markdown-id-v1")) {
    issues.push({
      code: "unsupported",
      path: "bookNoteOwnership",
      message: "unknown ownership format for workspace schema",
    });
  }
  if (value.kind !== "ob-ebook-workspace") {
    issues.push({
      code: "invalid-field",
      path: "kind",
      message: "kind must be ob-ebook-workspace",
    });
  }
  if (value.dataModel !== "ob-ebook-v3") {
    issues.push({
      code: "invalid-field",
      path: "dataModel",
      message: "dataModel must be ob-ebook-v3",
    });
  }
  if (!isStableId(value.workspaceId)) {
    issues.push({
      code: "invalid-id",
      path: "workspaceId",
      message: "workspaceId must be a stable opaque ID",
    });
  }
  if (!isUtcTimestamp(value.createdAt)) {
    issues.push({
      code: "invalid-field",
      path: "createdAt",
      message: "createdAt must be a valid UTC timestamp",
    });
  }
  const hasOwnershipField = value.schemaVersion === 2 || value.schemaVersion === 3;
  for (const key of Object.keys(value)) {
    if (
      !WORKSPACE_MARKER_FIELDS.has(key) &&
      !(key === "bookNoteOwnership" && hasOwnershipField)
    ) {
      issues.push({
        code: "invalid-field",
        path: key,
        message: "workspace marker contains an unsupported field",
      });
    }
  }
  if (issues.length > 0) return validationFailure(...issues);
  return validationSuccess(value as unknown as WorkspaceMarkerV3);
}

export function validateBookDocumentV3(value: unknown): ValidationResult<BookDocumentV3> {
  if (!isJsonObject(value)) {
    return validationFailure({
      code: "invalid-type",
      path: "bookDocument",
      message: "BookDocumentV3 must be a JSON object",
    });
  }

  const issues: ValidationIssue[] = [];

  validateSchemaVersion(value.schemaVersion, "schemaVersion", issues);
  if (value.kind !== "ob-ebook-book") {
    issues.push({
      code: "invalid-field",
      path: "kind",
      message: "kind must be ob-ebook-book",
    });
  }
  if (!isStableId(value.bookId)) {
    issues.push({
      code: "invalid-id",
      path: "bookId",
      message: "bookId must be a stable opaque ID",
    });
  }
  if (!isNonNegativeSafeInteger(value.revision)) {
    issues.push({
      code: "invalid-field",
      path: "revision",
      message: "revision must be a non-negative safe integer",
    });
  }

  validateBookMetadata(value.metadata, issues);
  validateSourceReference(value.source, issues);
  validateNoteReference(value.note, issues);
  const annotationIds = validateAnnotations(value.annotations, value.metadata, issues);
  validateTombstones(value.tombstones, annotationIds, issues);
  validateLibraryMetadata(value.libraryMetadata, issues);

  if (!isUtcTimestamp(value.createdAt)) {
    issues.push({
      code: "invalid-field",
      path: "createdAt",
      message: "createdAt must be a valid UTC timestamp",
    });
  }
  if (!isUtcTimestamp(value.updatedAt)) {
    issues.push({
      code: "invalid-field",
      path: "updatedAt",
      message: "updatedAt must be a valid UTC timestamp",
    });
  }

  if (hasOwn(value, "bookmarks")) {
    if (!Array.isArray(value.bookmarks)) {
      issues.push({
        code: "invalid-type",
        path: "bookmarks",
        message: "bookmarks must be an array",
      });
    } else {
      const bookmarkIds = new Set<string>();
      for (const [index, bookmark] of value.bookmarks.entries()) {
        const result = validateBookmarkV3(bookmark);
        if (!result.ok) {
          result.issues.forEach((issue) => {
            issues.push({
              code: issue.code,
              path: `bookmarks[${index}].${issue.path}`,
              message: issue.message,
            });
          });
          continue;
        }

        const bookmarkId = result.value.bookmarkId;
        if (bookmarkIds.has(bookmarkId)) {
          issues.push({
            code: "invalid-id",
            path: `bookmarks[${index}].bookmarkId`,
            message: "bookmarkId must be unique per book",
          });
        } else {
          bookmarkIds.add(bookmarkId);
        }
      }
    }
  }

  return issues.length === 0
    ? validationSuccess(value as unknown as BookDocumentV3)
    : validationFailure(...issues);
}

export function validateBookDocumentTransitionV3(
  previousValue: unknown,
  nextValue: unknown,
): ValidationResult<BookDocumentV3> {
  const previousResult = validateBookDocumentV3(previousValue);
  if (!previousResult.ok) {
    return previousResult;
  }

  const nextResult = validateBookDocumentV3(nextValue);
  if (!nextResult.ok) {
    return nextResult;
  }

  const before = previousResult.value;
  const after = nextResult.value;
  const issues: ValidationIssue[] = [];

  if (before.bookId !== after.bookId) {
    issues.push({
      code: "invalid-id",
      path: "bookId",
      message: "BookDocument identity must not change",
    });
  }
  if (after.revision !== before.revision + 1) {
    issues.push({
      code: "invalid-field",
      path: "revision",
      message: "BookDocument revision must advance by one",
    });
  }

  const beforeAnnotationsById = new Map(
    before.annotations.map((annotation) => [annotation.annotationId, annotation] as const),
  );
  const afterAnnotationsById = new Map(
    after.annotations.map((annotation) => [annotation.annotationId, annotation] as const),
  );
  const beforeTombstones = before.tombstones ?? [];
  const afterTombstones = after.tombstones ?? [];
  const beforeTombstonesById = new Map(
    beforeTombstones.map((tombstone) => [tombstone.annotationId, tombstone] as const),
  );
  const afterTombstonesById = new Map(
    afterTombstones.map((tombstone) => [tombstone.annotationId, tombstone] as const),
  );

  for (const [index, annotation] of before.annotations.entries()) {
    if (afterAnnotationsById.has(annotation.annotationId)) continue;

    const beforeTombstone = beforeTombstonesById.get(annotation.annotationId);
    const afterTombstone = afterTombstonesById.get(annotation.annotationId);
    if (!(beforeTombstone?.status === "pending" && afterTombstone?.status === "finalized")) {
      issues.push({
        code: "invalid-field",
        path: `annotations[${index}].annotationId`,
        message: "removing an annotation requires its pending tombstone to finalize",
      });
    }
  }

  for (const [index, tombstone] of afterTombstones.entries()) {
    if (
      !beforeTombstonesById.has(tombstone.annotationId) &&
      tombstone.status !== "pending"
    ) {
      issues.push({
        code: "invalid-field",
        path: `tombstones[${index}].status`,
        message: "new tombstone must start pending",
      });
    }
  }

  for (const [index, beforeTombstone] of beforeTombstones.entries()) {
    const afterTombstone = afterTombstonesById.get(beforeTombstone.annotationId);
    if (afterTombstone === undefined) {
      issues.push({
        code: "invalid-field",
        path: `tombstones[${index}].annotationId`,
        message: "existing tombstone must be retained",
      });
      continue;
    }

    if (beforeTombstone.expectedEntryHash !== afterTombstone.expectedEntryHash) {
      issues.push({
        code: "invalid-field",
        path: `tombstones[${index}].expectedEntryHash`,
        message: "tombstone hash must not change",
      });
    }
    if (beforeTombstone.createdAt !== afterTombstone.createdAt) {
      issues.push({
        code: "invalid-field",
        path: `tombstones[${index}].createdAt`,
        message: "tombstone creation time must not change",
      });
    }

    const statusResult = validateTombstoneStatusTransitionV3(
      beforeTombstone.status,
      afterTombstone.status,
    );
    if (!statusResult.ok) {
      issues.push({
        code: "invalid-field",
        path: `tombstones[${index}].status`,
        message: statusResult.issues[0].message,
      });
    }

    if (
      beforeTombstone.status === "pending" &&
      afterTombstone.status === "pending"
    ) {
      const beforeAnnotation = beforeAnnotationsById.get(beforeTombstone.annotationId);
      const afterAnnotation = afterAnnotationsById.get(beforeTombstone.annotationId);
      if (
        beforeAnnotation === undefined ||
        afterAnnotation === undefined ||
        !sameJsonValue(beforeAnnotation, afterAnnotation)
      ) {
        issues.push({
          code: "invalid-field",
          path: "annotations",
          message: "annotation under a pending tombstone must not change",
        });
      }
    }

    if (
      beforeTombstone.status === "finalized" &&
      beforeTombstone.finalizedAt !== afterTombstone.finalizedAt
    ) {
      issues.push({
        code: "invalid-field",
        path: `tombstones[${index}].finalizedAt`,
        message: "finalized tombstone timestamp must not change",
      });
    }
  }

  return issues.length === 0 ? validationSuccess(after) : validationFailure(...issues);
}

export function validateReadingStateV3(value: unknown): ValidationResult<ReadingStateV3> {
  if (!isJsonObject(value)) {
    return validationFailure({
      code: "invalid-type",
      path: "readingState",
      message: "ReadingStateV3 must be a JSON object",
    });
  }
  const issues: ValidationIssue[] = [];
  validateSchemaVersion(value.schemaVersion, "schemaVersion", issues);
  if (value.kind !== "ob-ebook-reading-state") {
    issues.push({
      code: "invalid-field",
      path: "kind",
      message: "kind must be ob-ebook-reading-state",
    });
  }
  if (!isStableId(value.bookId)) {
    issues.push({
      code: "invalid-id",
      path: "bookId",
      message: "bookId must be a stable opaque ID",
    });
  }
  if (!isNonNegativeSafeInteger(value.revision)) {
    issues.push({
      code: "invalid-field",
      path: "revision",
      message: "revision must be a non-negative safe integer",
    });
  }
  if (hasOwn(value, "resume")) {
    const resume = value.resume;
    if (!isJsonObject(resume)) {
      issues.push({
        code: "invalid-field",
        path: "resume",
        message: "resume must be an object",
      });
    } else {
      const locator = decodeEpubLocatorV3(resume.locator, true);
      if (!locator.ok) {
        issues.push(
          ...locator.issues.map((issue) => ({
            ...issue,
            path: `resume.${issue.path}`,
          })),
        );
      }
      if (!isUtcTimestamp(resume.updatedAt)) {
        issues.push({
          code: "invalid-field",
          path: "resume.updatedAt",
          message: "resume.updatedAt must be a valid UTC timestamp",
        });
      }
      if (
        hasOwn(resume, "progress") &&
        (typeof resume.progress !== "number" ||
          !Number.isFinite(resume.progress) ||
          resume.progress < 0 ||
          resume.progress > 1)
      ) {
        issues.push({
          code: "invalid-field",
          path: "resume.progress",
          message: "progress must be finite and within [0, 1]",
        });
      }
      if (hasOwn(resume, "deviceId") && !isStableId(resume.deviceId)) {
        issues.push({
          code: "invalid-id",
          path: "resume.deviceId",
          message: "deviceId must be a stable opaque ID",
        });
      }
      for (const key of Object.keys(resume)) {
        if (
          key !== "locator" &&
          key !== "updatedAt" &&
          key !== "progress" &&
          key !== "deviceId"
        ) {
          issues.push({
            code: "invalid-field",
            path: `resume.${key}`,
            message: "unsupported resume field",
          });
        }
      }
    }
  }
  if (hasOwn(value, "portableView")) validatePortableView(value.portableView, issues);
  if (hasOwn(value, "lastOpenedAt") && !isUtcTimestamp(value.lastOpenedAt)) {
    issues.push({
      code: "invalid-field",
      path: "lastOpenedAt",
      message: "lastOpenedAt must be a valid UTC timestamp",
    });
  }
  for (const key of Object.keys(value)) {
    if (!READING_STATE_FIELDS.has(key)) {
      issues.push({
        code: "invalid-field",
        path: key,
        message: "ReadingStateV3 contains an unsupported field",
      });
    }
  }
  if (issues.length > 0) return validationFailure(...issues);
  return validationSuccess(value as unknown as ReadingStateV3);
}

function validateSchemaVersion(schemaVersion: unknown, path: string, issues: ValidationIssue[]): void {
  if (schemaVersion === 1) return;

  if (schemaVersion === undefined) {
    addValidationIssue(issues, "invalid-field", path, "schemaVersion is required");
    return;
  }

  if (typeof schemaVersion === "number" && Number.isInteger(schemaVersion)) {
    addValidationIssue(issues, "unsupported", path, "schemaVersion must be 1");
    return;
  }

  addValidationIssue(issues, "invalid-field", path, "schemaVersion must be 1");
}

function addValidationIssue(
  issues: ValidationIssue[],
  code: ValidationIssue["code"],
  path: string,
  message: string,
): void {
  issues.push({ code, path, message });
}

function validateBookMetadata(value: unknown, issues: ValidationIssue[]): void {
  if (!isJsonObject(value)) {
    addValidationIssue(issues, "invalid-type", "metadata", "metadata must be a JSON object");
    return;
  }

  if (!isNonEmptyText(value.title)) {
    addValidationIssue(issues, "invalid-field", "metadata.title", "title must be a non-empty string");
  }

  const authors = value.authors;
  if (!Array.isArray(authors) || !authors.every(isNonEmptyText)) {
    addValidationIssue(issues, "invalid-field", "metadata.authors", "authors must be an array of non-empty strings");
  }

  if (value["format"] !== "epub") {
    addValidationIssue(issues, "invalid-format", "metadata.format", "G2 currently accepts EPUB books only");
  }
}

function validateSourceReference(value: unknown, issues: ValidationIssue[]): void {
  if (!isJsonObject(value)) {
    addValidationIssue(issues, "invalid-type", "source", "source must be a JSON object");
    return;
  }

  if (!isAllowedChildPath(value["path"], "library", ".epub")) {
    addValidationIssue(
      issues,
      "security-rejected",
      "source.path",
      "source.path must be a safe direct child of library with an .epub extension",
    );
  }

  const sha256 = value["sha256"];
  if (typeof sha256 !== "string" || !SHA256_HEX_PATTERN.test(sha256)) {
    addValidationIssue(
      issues,
      "invalid-field",
      "source.sha256",
      "sha256 must contain 64 hexadecimal characters",
    );
  }

  if (!isNonNegativeSafeInteger(value["byteSize"])) {
    addValidationIssue(
      issues,
      "invalid-field",
      "source.byteSize",
      "byteSize must be a non-negative safe integer",
    );
  }

  if (hasOwn(value, "contentFingerprint")) {
    addValidationIssue(
      issues,
      "unsupported",
      "source.contentFingerprint",
      "G2 initial BookDocumentV3 omits the undecided content fingerprint",
    );
  }
}

function validateNoteReference(value: unknown, issues: ValidationIssue[]): void {
  if (!isJsonObject(value)) {
    addValidationIssue(issues, "invalid-type", "note", "note must be a JSON object");
    return;
  }

  if (!isAllowedChildPath(value["path"], "notes", ".md")) {
    addValidationIssue(
      issues,
      "security-rejected",
      "note.path",
      "note.path must be a safe direct child of notes with an .md extension",
    );
  }

  if (value["format"] !== "reading-notes-v3") {
    addValidationIssue(
      issues,
      "invalid-field",
      "note.format",
      "note.format must be reading-notes-v3",
    );
  }
}

function validatePersistedLocator(value: unknown, path: string, issues: ValidationIssue[]): void {
  if (!isJsonObject(value)) {
    addValidationIssue(issues, "invalid-locator", path, "persisted locator must be a JSON object");
    return;
  }

  const kind = value.kind;
  switch (kind) {
    case "epub-text":
    case "fb2-text": {
      const anchor = kind === "epub-text" ? "href" : "sectionId";
      if (typeof value[anchor] !== "string") {
        addValidationIssue(issues, "invalid-locator", `${path}.${anchor}`, `${anchor} must be a string`);
      }
      // These are frozen outer wire fields, not an instruction to run a legacy reader.
      for (const field of ["range", "quote"]) {
        if (!hasOwn(value, field) || value[field] === null) {
          addValidationIssue(issues, "invalid-locator", `${path}.${field}`, `${field} must be present`);
        }
      }
      if (kind === "epub-text" && value.cfi !== undefined && typeof value.cfi !== "string") {
        addValidationIssue(issues, "invalid-locator", `${path}.cfi`, "cfi must be a string");
      }
      if (value.sectionFingerprint !== undefined && typeof value.sectionFingerprint !== "string") {
        addValidationIssue(issues, "invalid-locator", `${path}.sectionFingerprint`, "sectionFingerprint must be a string");
      }
      break;
    }
    case "pdf": {
      if (typeof value.page !== "number" || !Number.isFinite(value.page)) {
        addValidationIssue(issues, "invalid-locator", `${path}.page`, "page must be a finite number");
      }
      if (hasOwn(value, "quote") && value.quote === null) {
        addValidationIssue(issues, "invalid-locator", `${path}.quote`, "quote must not be null");
      }
      if (hasOwn(value, "normalizedRects")) {
        const rects = value.normalizedRects;
        if (!Array.isArray(rects) || rects.some((rect) => rect === null)) {
          addValidationIssue(issues, "invalid-locator", `${path}.normalizedRects`, "normalizedRects must be an array of non-null JSON values");
        }
      }
      break;
    }
    default:
      addValidationIssue(issues, "invalid-locator", `${path}.kind`, "unsupported persisted locator kind");
  }
}

function validateAnnotations(
  value: unknown,
  metadata: unknown,
  issues: ValidationIssue[],
): Map<string, unknown[]> {
  const projectionStatesById = new Map<string, unknown[]>();
  if (!Array.isArray(value)) {
    addValidationIssue(issues, "invalid-type", "annotations", "annotations must be an array");
    return projectionStatesById;
  }

  for (const [index, annotation] of value.entries()) {
    const annotationPath = `annotations[${index}]`;
    if (!isJsonObject(annotation)) {
      addValidationIssue(issues, "invalid-type", annotationPath, "annotation must be a JSON object");
      continue;
    }

    if (!isStableId(annotation.annotationId)) {
      addValidationIssue(
        issues,
        "invalid-id",
        `${annotationPath}.annotationId`,
        "annotationId must be a stable ID",
      );
    } else {
      const states = projectionStatesById.get(annotation.annotationId) ?? [];
      states.push(annotation.projectionState);
      projectionStatesById.set(annotation.annotationId, states);
      if (states.length > 1) {
        addValidationIssue(issues, "invalid-field", `${annotationPath}.annotationId`, "annotationId must be unique per book");
      }
    }

    if (annotation["type"] !== "highlight") {
      addValidationIssue(
        issues,
        "invalid-field",
        `${annotationPath}.type`,
        "type must be highlight",
      );
    }

    if (annotation.color !== "yellow" && annotation.color !== "green" && annotation.color !== "blue" && annotation.color !== "pink") {
      addValidationIssue(
        issues,
        "invalid-color",
        `${annotationPath}.color`,
        "color must be a V3 annotation color",
      );
    }

    const locatorPath = `${annotationPath}.locator`;
    validatePersistedLocator(annotation.locator, locatorPath, issues);
    if (
      isJsonObject(metadata) &&
      metadata.format === "epub" &&
      isJsonObject(annotation.locator) &&
      annotation.locator.kind !== "epub-text"
    ) {
      addValidationIssue(
        issues,
        "invalid-locator",
        `${locatorPath}.kind`,
        "locator kind must match book format",
      );
    }

    if (!Array.isArray(annotation.sectionPath) || !annotation.sectionPath.every((part) => typeof part === "string")) {
      addValidationIssue(issues, "invalid-field", `${annotationPath}.sectionPath`, "sectionPath must be an array of strings");
    }
    if (typeof annotation.excerpt !== "string") {
      addValidationIssue(issues, "invalid-field", `${annotationPath}.excerpt`, "excerpt must be a string");
    }
    if (annotation.projectionState !== "pending" && annotation.projectionState !== "consistent"
      && annotation.projectionState !== "detached") {
      addValidationIssue(issues, "invalid-field", `${annotationPath}.projectionState`, "unsupported projection state");
    }
    for (const key of ["createdAt", "updatedAt"] as const) {
      if (!isUtcTimestamp(annotation[key])) {
        addValidationIssue(issues, "invalid-field", `${annotationPath}.${key}`, `${key} must be a valid UTC timestamp`);
      }
    }
  }

  return projectionStatesById;
}

function validateTombstones(
  value: unknown,
  annotations: Map<string, unknown[]>,
  issues: ValidationIssue[],
): void {
  // An omitted schema-1 list stays omitted on a successful read.
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    addValidationIssue(issues, "invalid-type", "tombstones", "tombstones must be an array");
    return;
  }

  const seenAnnotationIds = new Set<string>();
  for (const [index, tombstone] of value.entries()) {
    const tombstonePath = `tombstones[${index}]`;
    if (!isJsonObject(tombstone)) {
      addValidationIssue(issues, "invalid-type", tombstonePath, "tombstone must be a JSON object");
      continue;
    }

    const annotationId = tombstone["annotationId"];
    const hasValidId = isStableId(annotationId);
    if (!hasValidId) {
      addValidationIssue(
        issues,
        "invalid-id",
        `${tombstonePath}.annotationId`,
        "annotationId must be a stable ID",
      );
    } else if (seenAnnotationIds.has(annotationId)) {
      addValidationIssue(
        issues,
        "invalid-field",
        `${tombstonePath}.annotationId`,
        "tombstone annotationId must be unique per book",
      );
    } else {
      seenAnnotationIds.add(annotationId);
    }

    const expectedEntryHash = tombstone["expectedEntryHash"];
    if (typeof expectedEntryHash !== "string" || !ENTRY_HASH_PATTERN.test(expectedEntryHash)) {
      addValidationIssue(
        issues,
        "invalid-field",
        `${tombstonePath}.expectedEntryHash`,
        "expectedEntryHash must be sha256:<64 lowercase hex>",
      );
    }

    const createdAt = tombstone["createdAt"];
    const createdAtIsValid = isUtcTimestamp(createdAt);
    if (!createdAtIsValid) {
      addValidationIssue(
        issues,
        "invalid-field",
        `${tombstonePath}.createdAt`,
        "createdAt must be a valid UTC timestamp",
      );
    }

    const status = tombstone["status"];
    if (status !== "pending" && status !== "finalized") {
      addValidationIssue(
        issues,
        "invalid-field",
        `${tombstonePath}.status`,
        "status must be pending or finalized",
      );
      continue;
    }

    if (status === "pending") {
      if (hasOwn(tombstone, "finalizedAt")) {
        addValidationIssue(
          issues,
          "invalid-field",
          `${tombstonePath}.finalizedAt`,
          "pending tombstone must not have finalizedAt",
        );
      }

      const matchingStates = annotations.get(annotationId as string);
      if (
        !matchingStates ||
        matchingStates.length !== 1 ||
        matchingStates[0] !== "consistent"
      ) {
        addValidationIssue(
          issues,
          "invalid-field",
          `${tombstonePath}.annotationId`,
          "pending tombstone requires exactly one consistent annotation",
        );
      }
      continue;
    }

    const finalizedAt = tombstone.finalizedAt;
    if (!isUtcTimestamp(finalizedAt) || (createdAtIsValid && Date.parse(finalizedAt) < Date.parse(createdAt))) {
      addValidationIssue(
        issues,
        "invalid-field",
        `${tombstonePath}.finalizedAt`,
        "finalizedAt must be a valid UTC timestamp not earlier than createdAt",
      );
    }
    if ((annotations.get(annotationId as string)?.length ?? 0) > 0) {
      addValidationIssue(
        issues,
        "invalid-field",
        `${tombstonePath}.annotationId`,
        "finalized tombstone requires the annotation to be absent",
      );
    }
  }
}

/** A single snapshot cannot detect a finalized-to-pending rollback; callers must supply both statuses. */
export function validateTombstoneStatusTransitionV3(
  previous: unknown,
  next: unknown,
): ValidationResult<TombstoneV3["status"]> {
  const isStatus = (status: unknown): status is TombstoneV3["status"] =>
    status === "pending" || status === "finalized";
  if (!isStatus(previous) || !isStatus(next)) {
    return validationFailure({ code: "invalid-field", path: "status", message: "status must be pending or finalized" });
  }
  if (previous === "finalized" && next === "pending") {
    return validationFailure({ code: "invalid-field", path: "status", message: "finalized tombstone cannot return to pending" });
  }
  return validationSuccess(next);
}

function validateLibraryMetadata(value: unknown, issues: ValidationIssue[]): void {
  if (value === undefined) return;
  if (!isJsonObject(value)) {
    addValidationIssue(issues, "invalid-type", "libraryMetadata", "libraryMetadata must be a JSON object");
    return;
  }

  const { tags, category } = value;
  if (tags !== undefined && (!Array.isArray(tags) || !tags.every((tag) => typeof tag === "string"))) {
    addValidationIssue(issues, "invalid-field", "libraryMetadata.tags", "tags must be an array of strings");
  }
  if (category !== undefined && typeof category !== "string") {
    addValidationIssue(issues, "invalid-field", "libraryMetadata.category", "category must be a string");
  }
  for (const field of ["wantToReadAt", "completedAt", "removedFromLibraryAt"]) {
    if (hasOwn(value, field) && !isUtcTimestamp(value[field])) {
      addValidationIssue(issues, "invalid-field", `libraryMetadata.${field}`, `${field} must be a valid UTC timestamp`);
    }
  }
}

function validatePortableView(
  value: unknown,
  issues: ValidationIssue[],
): void {
  if (!isJsonObject(value)) {
    addValidationIssue(issues, "invalid-type", "portableView", "portableView must be a JSON object");
    return;
  }

  for (const key of Object.keys(value)) {
    if (key !== "readingMode") {
      const fieldPath = `portableView.${key}`;
      addValidationIssue(issues, "invalid-field", fieldPath, "portableView only supports readingMode");
    }
  }

  const readingMode = value["readingMode"];
  if (
    readingMode !== undefined &&
    readingMode !== "paged" &&
    readingMode !== "scroll"
  ) {
    addValidationIssue(
      issues,
      "invalid-field",
      "portableView.readingMode",
      "readingMode must be paged or scroll",
    );
  }
}

function isAllowedChildPath(value: unknown, directory: string, extension: string): boolean {
  if (typeof value !== "string" || !isSafeRelativePath(value)) return false;
  const parts = value.split("/");
  if (parts.length !== 2 || parts[0] !== directory) return false;

  const filename = parts[1];
  return filename.endsWith(extension) && filename.length > extension.length;
}

export function isUtcTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_UTC_TIMESTAMP_PATTERN.test(value)) return false;
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) return false;

  const canonical = new Date(milliseconds).toISOString();
  return value === canonical || value === canonical.replace(/\.000Z$/, "Z");
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNonEmptyText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function sameJsonValue(left: JsonValue, right: JsonValue): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    return false;
  }

  const leftIsArray = Array.isArray(left);
  const rightIsArray = Array.isArray(right);
  if (leftIsArray || rightIsArray) {
    if (!leftIsArray || !rightIsArray) return false;
    const leftArray = left as readonly JsonValue[];
    const rightArray = right as readonly JsonValue[];
    if (leftArray.length !== rightArray.length) return false;
    return leftArray.every((item, index) => sameJsonValue(item, rightArray[index]));
  }

  const leftObject = left as JsonObject;
  const rightObject = right as JsonObject;
  const leftKeys = Object.keys(leftObject);
  const rightKeys = Object.keys(rightObject);
  if (leftKeys.length !== rightKeys.length) return false;

  for (const key of leftKeys) {
    if (!hasOwn(rightObject, key)) return false;
    if (!sameJsonValue(leftObject[key], rightObject[key])) return false;
  }
  return true;
}

function hasOwn(value: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function validationSuccess<T>(value: T): ValidationResult<T> {
  return { ok: true, value, issues: [] };
}

function validationFailure(...issues: ValidationIssue[]): ValidationResult<never> {
  return { ok: false, issues };
}
