import type { AssetImportArtifactRemoval, AssetImportPublicationRole, AssetImportWitnessRequest, VaultAdapter } from "./adapter-contracts";
import { ASSET_IMPORT_CLEANUP_FILE, isInternalAssetImportRoot } from "./asset-import-cleanup";
import { createDomainError, errorResult, isSafeRelativePath, isStableId, okResult, securityRejected,
  type DomainError, type OperationContext, type Result } from "./contracts";
import { describeArtifacts } from "./internal-artifact-tools";
import { artifactBasename, isAssetImportRoot, workspacePaths } from "./v3-paths";

const rootPrefix = "ob-ebook-asset-import-";
export const assetImportOutputRoles = Object.freeze(["source", "note", "state", "book"] as const);
export type AssetImportArtifactSlot = "intent" | "result" | "terminal" | AssetImportPublicationRole;
const slotNames: Readonly<Record<AssetImportArtifactSlot, string>> = {
  intent: "intent.json", result: "result.json", terminal: ASSET_IMPORT_CLEANUP_FILE,
  source: "candidate/source.epub", note: "candidate/note.md", state: "candidate/state.json", book: "candidate/book.json",
};
export function assetImportArtifactIdentity(root: string): string | undefined {
  const basename = artifactBasename(root);
  return basename.startsWith(rootPrefix)
    ? basename.slice(rootPrefix.length).toLowerCase()
    : undefined;
}

function readbackMatches(found: Uint8Array, expected: Uint8Array): boolean {
  return (
    found.length === expected.length &&
    found.every((byte, index) => byte === expected[index])
  );
}

function reader(vault: VaultAdapter, root: string) {
  const candidateDirectory = `${root}/candidate`;

  const path = (slot: AssetImportArtifactSlot) => `${root}/${slotNames[slot]}`;
  const readable = (slot: AssetImportArtifactSlot) => Object.hasOwn(slotNames, slot)
    && (slot !== "terminal" || isInternalAssetImportRoot(root));

  const listRoot = (ctx: OperationContext) =>
    vault.list(root, ctx);
  const listCandidates = (ctx: OperationContext) =>
    vault.list(candidateDirectory, ctx);

  const read = (
    slot: AssetImportArtifactSlot,
    ctx: OperationContext,
  ) => {
    if (!readable(slot)) {
      return Promise.resolve(
        errorResult<never>(ctx.operationId, securityRejected("Invalid P1 artifact slot")),
      );
    }
    return vault.read(path(slot), ctx);
  };

  const readOptional = async (
    slot: AssetImportArtifactSlot,
    ctx: OperationContext,
  ) => {
    if (!readable(slot)) {
      return errorResult<never>(
        ctx.operationId,
        securityRejected("Invalid P1 artifact slot"),
      );
    }

    const present = await vault.exists(path(slot), ctx);
    if (!present.ok) return present;
    if (!present.value) return okResult(ctx.operationId, undefined);

    const bytes = await vault.read(path(slot), ctx);
    if (!bytes.ok) return bytes;
    return okResult(ctx.operationId, Uint8Array.from(bytes.value));
  };

  return {
    root,
    candidateDirectory,
    path,
    listRoot,
    listCandidates,
    read,
    readOptional,
  };
}
export type AssetImportArtifactReader = ReturnType<typeof reader>;

export interface AssetImportCleanupOutcome { root: string; status: "removed" | "retained"; reason?: string }
export interface CompletedAssetImportArtifacts extends Omit<AssetImportArtifactRemoval, "authorization"> { bookId?: string }
type ObserveCompletion = (area: AssetImportArtifactReader, context: OperationContext) => Promise<Result<CompletedAssetImportArtifacts>>;

/** Own only fixed transfer slots; the domain proves marker, records and canonical ownership. */
export function createAssetImportArtifacts(vault: VaultAdapter) {
  const paths = workspacePaths(vault);

  const internal = (root: string): boolean =>
    isInternalAssetImportRoot(root) &&
    root === paths.internalArtifactRoot(artifactBasename(root));

  const allowedRoot = (root: string): boolean =>
    isAssetImportRoot(root) &&
    (root === artifactBasename(root) || internal(root));

  const refused = (ctx: OperationContext, message: string) =>
    errorResult<never>(ctx.operationId, createDomainError("conflict", { message }));
  const unsupported = (ctx: OperationContext, message: string) =>
    errorResult<never>(ctx.operationId, createDomainError("unsupported", { message }));
  const cancelled = (ctx: OperationContext) =>
    errorResult<never>(ctx.operationId, createDomainError("cancelled", { message: "Asset import cancelled" }));

  const sameScope = (left: OperationContext, right: OperationContext): boolean =>
    left.operationId === right.operationId &&
    left.generation === right.generation &&
    left.bookId === right.bookId;

  const validOutputs = (
    area: AssetImportArtifactReader,
    bookId: string,
    outputs: AssetImportWitnessRequest["outputs"],
  ): boolean => {
    const roles = assetImportOutputRoles.filter((role) =>
      outputs.some((output) => output.role === role),
    );
    return (
      isStableId(bookId) &&
      roles.includes("state") &&
      roles.includes("book") &&
      outputs.length === roles.length &&
      outputs.every(
        (output, index) =>
          output.role === roles[index] &&
          isSafeRelativePath(output.targetPath) &&
          paths.isAssetImportCandidateMove(
            area.path(output.role),
            output.targetPath,
            bookId,
          ),
      )
    );
  };

  const listRoots = (ctx: OperationContext) =>
    vault.listAssetImportRoots?.(ctx) ??
    Promise.resolve(unsupported(ctx, "Asset import discovery is unavailable"));

  const cleanupOutcome = async (
    root: string,
    ctx: OperationContext,
    error?: DomainError,
  ): Promise<AssetImportCleanupOutcome> => {
    try {
      const exists = await vault.exists(root, {
        ...ctx,
        signal: new AbortController().signal,
      });
      if (exists.ok && !exists.value) {
        return { root, status: "removed" };
      }
    } catch {
      // A failed readback cannot prove that the root was removed.
    }
    return {
      root,
      status: "retained",
      reason: error?.message || "P1 process cleanup remains unconfirmed",
    };
  };

  const retirePublished = async (
    area: AssetImportArtifactReader,
    authorization: "owned" | "selected",
    observe: ObserveCompletion,
    ctx: OperationContext,
    verifySelected?: (ctx: OperationContext) => Promise<Result<void>>,
  ): Promise<AssetImportCleanupOutcome> => {
    try {
      if (!internal(area.root)) {
        return {
          root: area.root,
          status: "retained",
          reason: "P1 cleanup only accepts internal operation roots",
        };
      }
      if (ctx.signal.aborted) {
        return cleanupOutcome(area.root, ctx, createDomainError("cancelled"));
      }
      if (!vault.prepareCompletedAssetImportArtifacts) {
        return cleanupOutcome(
          area.root,
          ctx,
          createDomainError("unsupported", { message: "P1 cleanup capability is unavailable" }),
        );
      }

      const observed = await observe(area, ctx);
      if (!observed.ok) {
        return cleanupOutcome(area.root, ctx, observed.error);
      }
      if (ctx.signal.aborted) {
        return cleanupOutcome(area.root, ctx, createDomainError("cancelled"));
      }
      if (
        observed.value.root !== area.root ||
        !observed.value.terminalRaw ||
        observed.value.bookId !== ctx.bookId
      ) {
        return cleanupOutcome(
          area.root,
          ctx,
          createDomainError("conflict", { message: "P1 published record pair is not confirmed" }),
        );
      }

      const prepared = await vault.prepareCompletedAssetImportArtifacts(
        { ...observed.value, authorization },
        ctx,
      );
      if (!prepared.ok) {
        return cleanupOutcome(area.root, ctx, prepared.error);
      }

      try {
        const verified = await verifySelected?.(ctx);
        if (verified && !verified.ok) {
          return cleanupOutcome(area.root, ctx, verified.error);
        }
        if (ctx.signal.aborted) {
          return cleanupOutcome(area.root, ctx, createDomainError("cancelled"));
        }
        const result = await prepared.value.retire(ctx);
        return await cleanupOutcome(area.root, ctx, result.ok ? undefined : result.error);
      } finally {
        prepared.value.release();
      }
    } catch (cause) {
      return cleanupOutcome(
        area.root,
        ctx,
        createDomainError("failed", {
          message: "Asset import operation failed",
          cause,
        }),
      );
    }
  };

  return {
    listRoots,
    isInternalRoot: internal,
    openRead(root: string, ctx: OperationContext) {
      if (!allowedRoot(root)) {
        return errorResult<never>(ctx.operationId, securityRejected("Invalid P1 artifact root"));
      }
      return okResult(ctx.operationId, reader(vault, root));
    },
    async prepareRetirementPreview(
      evidence: CompletedAssetImportArtifacts,
      ctx: OperationContext,
    ) {
      if (!internal(evidence.root)) {
        return errorResult<never>(ctx.operationId, securityRejected("P1 cleanup requires an internal root"));
      }
      if (!vault.prepareCompletedAssetImportArtifacts) {
        return unsupported(ctx, "P1 cleanup capability is unavailable");
      }
      const root = evidence.root;
      const prepared = await vault.prepareCompletedAssetImportArtifacts(
        { ...evidence, authorization: "selected" },
        ctx,
      );
      if (!prepared.ok) return prepared;

      let available = true;
      return okResult(ctx.operationId, {
        release() {
          available = false;
          prepared.value.release();
        },
        async retireConfirmed(confirmation: OperationContext) {
          if (!available) return errorResult<never>(confirmation.operationId, createDomainError("stale"));
          available = false;
          const result = await prepared.value.retire(confirmation);
          return okResult(
            confirmation.operationId,
            await cleanupOutcome(
              root,
              confirmation,
              result.ok ? undefined : result.error,
            ),
          );
        },
      });
    },
    async openNew(
      operationId: string,
      outputs: AssetImportWitnessRequest["outputs"],
      operation: OperationContext,
    ) {
      const context = { ...operation };
      const bookId = context.bookId;
      const fixed = outputs.map(({ role, targetPath }) => ({ role, targetPath }));
      const layouts = describeArtifacts(
        {
          kind: "asset-import",
          id: operationId,
          outputs: fixed.map(({ role }) => role),
        },
        paths.V3_ROOT,
      );
      if ("code" in layouts) {
        return errorResult<never>(context.operationId, layouts);
      }

      const area = reader(vault, layouts[0].root);
      if (!bookId || !validOutputs(area, bookId, fixed)) {
        return refused(context, "Invalid P1 publication slots");
      }

      const rootsResult = await listRoots(context);
      if (!rootsResult.ok) return rootsResult;
      const identityExists = rootsResult.value.some(
        ({ path }) =>
          isAssetImportRoot(path) &&
          assetImportArtifactIdentity(path) === operationId,
      );
      if (identityExists) {
        return refused(
          context,
          "Asset import operation identity already exists in an artifact layout",
        );
      }

      const legacyRoot = rootPrefix + operationId;
      let opened = false;
      let released = false;
      let closed = false;
      let moveInDoubt = false;
      let candidateDispatched = false;
      let candidateReady = false;
      let staging = false;
      let staged = 0;
      let position = 0;
      let intentBytes: Uint8Array | undefined;

      const unavailable = () =>
        refused(context, "P1 publication scope is not available");
      const canPrepare = () =>
        !released &&
        !closed &&
        !moveInDoubt &&
        !!intentBytes &&
        position === 0;

      const initialize = async (bytes: Uint8Array): Promise<Result<void>> => {
        if (opened || released) return unavailable();
        if (context.signal.aborted) {
          return cancelled(context);
        }
        opened = true;

        const internalExists = await vault.exists(area.root, context);
        if (!internalExists.ok) return internalExists;
        if (internalExists.value) {
          return refused(
            context,
            "Asset import operation identity is occupied in an artifact layout",
          );
        }

        const legacyExists = await vault.exists(legacyRoot, context);
        if (!legacyExists.ok) return legacyExists;
        if (legacyExists.value) {
          return refused(
            context,
            "Asset import operation identity is occupied in an artifact layout",
          );
        }

        const rootCreated = await vault.mkdir(area.root, context);
        if (!rootCreated.ok) return rootCreated;

        const expected = Uint8Array.from(bytes);
        const intentCreated = await vault.create(
          area.path("intent"),
          expected,
          context,
        );
        if (!intentCreated.ok) return intentCreated;

        const intentReadback = await area.read("intent", context);
        if (!intentReadback.ok) return intentReadback;
        if (!readbackMatches(intentReadback.value, expected)) return refused(context, "Asset import intent readback failed");
        intentBytes = expected;
        return okResult(context.operationId, undefined);
      };

      const ensureCandidate = async () => {
        if (!canPrepare() || candidateDispatched) return unavailable();
        if (context.signal.aborted) {
          return cancelled(context);
        }
        candidateDispatched = true;
        const result = await vault.mkdir(
          area.candidateDirectory,
          context,
        );
        candidateReady = result.ok;
        return result;
      };

      const createCandidate = async (
        role: AssetImportPublicationRole,
        bytes: Uint8Array,
      ): Promise<Result<void>> => {
        if (
          !canPrepare() ||
          !candidateReady ||
          staging ||
          fixed[staged]?.role !== role
        ) {
          return unavailable();
        }
        if (context.signal.aborted) {
          return cancelled(context);
        }
        staging = true;

        const created = await vault.create(
          area.path(role),
          bytes,
          context,
        );
        if (!created.ok) return created;

        const candidateReadback = await area.read(role, context);
        if (!candidateReadback.ok) return candidateReadback;
        if (!readbackMatches(candidateReadback.value, bytes)) {
          return refused(context, "Asset candidate readback failed");
        }

        staged += 1;
        staging = false;
        return okResult(context.operationId, undefined);
      };

      const transfer = async (
        role: AssetImportPublicationRole,
      ) => {
        const next = fixed[position];
        if (
          released ||
          closed ||
          moveInDoubt ||
          !intentBytes ||
          staged !== fixed.length ||
          !next || next.role !== role
        ) {
          return unavailable();
        }
        if (context.signal.aborted) {
          return cancelled(context);
        }

        moveInDoubt = true;
        const result = await vault.rename(
          area.path(role),
          next.targetPath,
          context,
          true,
        );
        if (result.ok) {
          position += 1;
          moveInDoubt = false;
        }
        return result;
      };

      // Recovery may read the exact result after Stop without borrowing deletion authority.
      const writeResult = async (
        bytes: Uint8Array,
        verification: OperationContext,
      ): Promise<boolean> => {
        if (
          !intentBytes ||
          released ||
          closed ||
          !sameScope(verification, context)
        ) {
          return false;
        }
        closed = true;

        try {
          const intentReadback = await area.read("intent", verification);
          if (
            !intentReadback.ok ||
            !readbackMatches(intentReadback.value, intentBytes)
          ) {
            return false;
          }
          const resultPath = area.path("result");
          const resultExists = await vault.exists(resultPath, verification);
          if (resultExists.ok && !resultExists.value) {
            await vault.create(resultPath, bytes, verification);
          }
        } catch {
          // A failed or indeterminate create may still have committed; verify independently.
        }

        try {
          const resultReadback = await area.read("result", verification);
          return (
            resultReadback.ok && readbackMatches(resultReadback.value, bytes)
          );
        } catch {
          return false;
        }
      };

      const settleUnpublished = (bytes: Uint8Array, verification: OperationContext) =>
        position === 0 && !moveInDoubt ? writeResult(bytes, verification) : Promise.resolve(false);

      const settlePublished = async (
        bytes: Uint8Array,
        observe: ObserveCompletion,
        verification: OperationContext,
      ) => {
        const confirmed =
          position === fixed.length &&
          !moveInDoubt &&
          (await writeResult(bytes, verification));
        return {
          confirmed,
          cleanup: confirmed
            ? await retirePublished(
                area,
                "owned",
                observe,
                context,
              )
            : undefined,
        };
      };

      const release = () => {
        released = true;
      };

      return okResult(context.operationId, {
        ...area,
        release,
        initialize,
        ensureCandidate,
        createCandidate,
        transfer,
        settleUnpublished,
        settlePublished,
      });
    },
    async captureContinuation(
      request: AssetImportWitnessRequest,
      context: OperationContext,
    ) {
      if (!allowedRoot(request.operationRoot) || context.bookId !== request.bookId) {
        return refused(context, "Invalid original P1 publication scope");
      }

      const area = reader(vault, request.operationRoot);
      const bookId = request.bookId;
      const outputs = request.outputs.map(({ role, targetPath }) => ({ role, targetPath }));
      if (!validOutputs(area, bookId, outputs)) {
        return refused(context, "Invalid original P1 publication slots");
      }
      if (!vault.captureAssetImportPublicationWitness) {
        return unsupported(context, "Single-book publication object witness is unavailable");
      }

      const captured = await vault.captureAssetImportPublicationWitness(
        {
          operationRoot: area.root,
          bookId,
          outputs,
          vacantPaths: [...request.vacantPaths],
        },
        context,
      );
      if (!captured.ok) return captured;

      const witness = captured.value;
      let released = false;
      let resumed = false;

      return okResult(context.operationId, {
        verify: (verification: OperationContext) => witness.verify(verification),
        release: () => {
          released = true;
          return witness.release();
        },
        resume: (confirmation: OperationContext) => {
          if (released || resumed || confirmation.bookId !== bookId) {
            return refused(confirmation, "Original P1 selection is not available");
          }

          resumed = true;
          const operation = { ...confirmation };
          let settling = false;
          const available = () => !released && !settling;
          const unavailable = () =>
            refused(operation, "Original P1 publication scope is not available");
          const outputFor = (role: AssetImportPublicationRole) =>
            outputs.find((output) => output.role === role);

          const verify = (verification: OperationContext) => {
            if (!sameScope(verification, operation)) {
              return Promise.resolve(unavailable());
            }
            return witness.verify(verification);
          };

          return okResult(operation.operationId, {
            verify,
            ensureCandidate: () =>
              available()
                ? witness.ensureCandidate(operation)
                : Promise.resolve(unavailable()),
            createCandidate: async (
              role: AssetImportPublicationRole,
              bytes: Uint8Array,
              verification: OperationContext,
            ): Promise<Result<void>> => {
              const output = outputFor(role);
              if (!available() || !output || !sameScope(verification, operation)) {
                return unavailable();
              }

              const created = await witness.create(area.path(role), bytes, operation);
              if (!created.ok) return created;

              const readback = await area.read(role, verification);
              if (!readback.ok) return readback;
              if (!readbackMatches(readback.value, bytes)) {
                return refused(operation, "Prepared original candidate readback failed");
              }

              return okResult(operation.operationId, undefined);
            },
            transfer: (role: AssetImportPublicationRole) => {
              const output = outputFor(role);
              if (!available() || !output) {
                return Promise.resolve(unavailable());
              }
              return witness.rename(area.path(role), output.targetPath, operation);
            },
            settlePublished: async (
              bytes: Uint8Array | undefined,
              observe: ObserveCompletion,
              verification: OperationContext,
            ) => {
              if (!available() || !sameScope(verification, operation)) {
                return unavailable();
              }

              settling = true;
              let confirmed = !bytes;
              if (bytes) {
                const created = await witness.create(
                  area.path("result"),
                  bytes,
                  verification,
                );
                if (created.ok) {
                  const readback = await area.read("result", verification);
                  if (!readback.ok) return readback;

                  confirmed = readbackMatches(readback.value, bytes) && (await verify(verification)).ok;
                }
              }

              return okResult(operation.operationId, {
                confirmed,
                cleanup: confirmed
                  ? await retirePublished(
                      area,
                      "selected",
                      observe,
                      operation,
                      verify,
                    )
                  : undefined,
              });
            },
          });
        },
      });
    },
  };
}

export type AssetImportArtifacts = ReturnType<typeof createAssetImportArtifacts>;