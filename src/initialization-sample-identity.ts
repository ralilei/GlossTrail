import { BUNDLED_SAMPLE, BUNDLED_SAMPLE_HISTORY } from "./initialization-sample-resource";

type SampleEdition = typeof BUNDLED_SAMPLE.contentVersion | (typeof BUNDLED_SAMPLE_HISTORY)[number]["contentVersion"];

/** Recognize exact published sample assets, independently of the title or path.
 * Historical identities carry no replacement bytes or permission to write. */
export function bundledSampleEdition(source: { sha256: string; byteSize: number }): SampleEdition | null {
  const sha256 = source.sha256.toLowerCase();
  const matches = (sample: { sha256: string; byteSize: number }) =>
    source.byteSize === sample.byteSize && sha256 === sample.sha256;
  if (matches(BUNDLED_SAMPLE)) return BUNDLED_SAMPLE.contentVersion;
  return BUNDLED_SAMPLE_HISTORY.find(matches)?.contentVersion ?? null;
}
