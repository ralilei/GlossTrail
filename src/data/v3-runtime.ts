import {
  createCompositionRoot,
  type ComposedReaderApplication,
  type CompositionRootInput,
} from "./composition-root";
import { errorResult, invalidInput, okResult, type OperationId, type Result } from "./contracts";

export interface V3FeatureSettings {
  v3DataEnabled: boolean;
}

export type V3RuntimeState =
  | { enabled: false; reason: "flag-off" }
  | { enabled: true; application: ComposedReaderApplication };

/**
 * G1 runtime boundary. A disabled flag returns before any service factory is
 * invoked, so the boundary cannot start V3 reads, writes, migration, or delete
 * side effects. Actual host/settings integration remains in Composition Root.
 */
export function createV3Runtime(
  operationId: OperationId,
  settings: V3FeatureSettings,
  compositionInput?: CompositionRootInput,
): Result<V3RuntimeState> {
  if (!settings || settings.v3DataEnabled !== true) {
    return okResult(operationId, { enabled: false, reason: 'flag-off' });
  }

  if (!compositionInput) {
    return errorResult(operationId, invalidInput('V3 composition root is not wired'));
  }

  const composition = createCompositionRoot(operationId, compositionInput);
  if (!composition.ok) {
    return errorResult(operationId, composition.error);
  }

  return okResult(operationId, { enabled: true, application: composition.value });
}
