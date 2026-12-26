import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

// A diagnostic ID is a fingerprint of the installable trio, not the hash of
// a file containing its own hash. SHA-256 of the final files is recorded separately.
export const blankBuildTag = 'glosstrail-build-sha256:' + '0'.repeat(64);
const tags = /glosstrail-build-sha256:[0-9a-f]{64}/g;
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const receiptStart = '\n/* glosstrail build inputs v1\n';
const receiptEnd = '\n*/\n';
const hexDigest = /^[0-9a-f]{64}$/;
const normalizeTag = js => js.replace(tags, blankBuildTag);

function identity(js, manifest, styles) {
  const found = js.match(tags) || [];
  if (found.length !== 1) throw new Error(`Expected one diagnostic build tag, found ${found.length}`);
  return { found: found[0], expected: 'glosstrail-build-sha256:' + sha256([normalizeTag(js), manifest, styles].map(sha256).join(':')) };
}
export function stampBuild(js, manifest, styles) {
  const { found, expected } = identity(js, manifest, styles);
  if (found !== blankBuildTag) throw new Error('Refusing to restamp a production artifact');
  return js.replace(blankBuildTag, expected);
}
export function verifyBuildTag(js, manifest, styles) {
  const { found, expected } = identity(js, manifest, styles);
  if (found !== expected) throw new Error('Diagnostic build tag does not match the installable trio');
  return expected;
}

export function isBuildInputPath(file) {
  return typeof file === 'string' && file.length > 0 && file.split('/').every(part =>
    /^[\w.@+-]+$/.test(part) && part !== '.' && part !== '..');
}

const validInputFiles = files => Array.isArray(files) && files.length > 0
  && files.every((file, index) => isBuildInputPath(file) && (index === 0 || files[index - 1] < file));

// The receipt binds the pre-stamp body (including all notices) and the two
// siblings independently of the diagnostic tag, which includes this receipt.
export function attachBuildInputReceipt(js, manifest, styles, files, inputsSha256) {
  if (!validInputFiles(files) || !hexDigest.test(inputsSha256)) throw new Error('Invalid build input evidence');
  const receipt = { files, inputsSha256, jsSha256: sha256(normalizeTag(js)),
    manifestSha256: sha256(manifest), stylesSha256: sha256(styles) };
  return js + receiptStart + JSON.stringify(receipt) + receiptEnd;
}

export function verifyBuildInputReceipt(js, manifest, styles, { required = false } = {}) {
  const start = js.lastIndexOf(receiptStart);
  if (start < 0 && !required) return null;
  if (start < 0 || !js.endsWith(receiptEnd)) throw new Error('Missing or misplaced production build input receipt');
  const line = js.slice(start + receiptStart.length, -receiptEnd.length);
  const receipt = JSON.parse(line);
  if (!receipt || JSON.stringify(receipt) !== line || !validInputFiles(receipt.files) || !hexDigest.test(receipt.inputsSha256)
    || Object.keys(receipt).join(',') !== 'files,inputsSha256,jsSha256,manifestSha256,stylesSha256') {
    throw new Error('Invalid production build input receipt');
  }
  if (receipt.jsSha256 !== sha256(normalizeTag(js.slice(0, start)))
    || receipt.manifestSha256 !== sha256(manifest) || receipt.stylesSha256 !== sha256(styles)) {
    throw new Error('Production build input receipt does not match the installable trio');
  }
  return receipt;
}

// A relocated production bundle belongs to its own manifest and stylesheet,
// never implicitly to the checkout running the tests. Verify the bytes we return.
export function readArtifactTrio(bundle, { manifestPath, stylesPath } = {}) {
  const jsPath = resolve(bundle), dir = dirname(jsPath);
  manifestPath = resolve(manifestPath ?? resolve(dir, 'manifest.json'));
  stylesPath = resolve(stylesPath ?? resolve(dir, 'styles.css'));
  const js = readFileSync(jsPath), manifest = readFileSync(manifestPath), styles = readFileSync(stylesPath);
  const script = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(js);
  const tag = verifyBuildTag(script, manifest, styles);
  verifyBuildInputReceipt(script, manifest, styles);
  return { jsPath, manifestPath, stylesPath, js, manifest, styles, tag };
}
