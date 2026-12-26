import * as nodeFs from "node:fs";
import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import * as nodeCrypto from "node:crypto";
// @ts-ignore Node VM is used only by this test harness; do not add Node ambient types to application code.
import { Script } from "node:vm";

const webcrypto = (nodeCrypto as any).webcrypto;

export function shortException(error: any) {
  return { name: String(error?.name || "Error"), message: String(error?.message || error).slice(0, 500),
    stack: String(error?.stack || "").split("\n").slice(0, 8).map((line) => line.slice(0, 350)) };
}

// Only the identity DOMMatrix constructed at pdf.js module initialization is
// modeled. Any PDF rendering transform is explicitly outside this EPUB probe.
function identityMatrixModel() {
  return class DOMMatrix {
    a = 1; b = 0; c = 0; d = 1; e = 0; f = 0;
    readonly is2D = true;
    constructor(init?: number[]) {
      if (init !== undefined) {
        if (init.length !== 6 || !init.every(Number.isFinite)) throw new TypeError("DOMMatrix model supports six finite values only");
        [this.a, this.b, this.c, this.d, this.e, this.f] = init;
      }
    }
    get isIdentity() { return this.a === 1 && this.b === 0 && this.c === 0 && this.d === 1 && this.e === 0 && this.f === 0; }
    get m11() { return this.a; } get m12() { return this.b; } get m13() { return 0; } get m14() { return 0; }
    get m21() { return this.c; } get m22() { return this.d; } get m23() { return 0; } get m24() { return 0; }
    get m31() { return 0; } get m32() { return 0; } get m33() { return 1; } get m34() { return 0; }
    get m41() { return this.e; } get m42() { return this.f; } get m43() { return 0; } get m44() { return 1; }
    multiplySelf() { throw new Error("PDF matrix multiplication outside EPUB Web API model"); }
    preMultiplySelf() { throw new Error("PDF matrix multiplication outside EPUB Web API model"); }
    translate() { throw new Error("PDF matrix transforms outside EPUB Web API model"); }
    scale() { throw new Error("PDF matrix transforms outside EPUB Web API model"); }
    invertSelf() { throw new Error("PDF matrix transforms outside EPUB Web API model"); }
  };
}

export async function loadProductionArtifact(dom: any, sdk: any, traceDirectory: string, model: boolean, artifactPath: string, expectedSha256: string) {
  const context = dom.getInternalVMContext();
  const realm = dom.window as any;
  const loadBegan = performance.now();
  const bytes = (nodeFs as any).readFileSync(artifactPath) as Uint8Array & { toString(encoding?: string): string };
  const readFinished = performance.now();
  const report: any = {
    artifactPath, bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    realm: "JSDOM outside-only internal VM context with isolated CommonJS function wrapper; CJS bridge permits Obsidian SDK only",
    nodeGlobals: new Script("({ process: typeof process, Buffer: typeof Buffer, global: typeof global })").runInContext(context),
    modeledWebAPIs: [], limitations: ["SDK/Vault and geometry remain simulated; no Native Vault or device browser E2E",
      "Real bundled pdf.js initializes, but PDF document/worker rendering is not exercised by EPUB opening"],
  };
  // This realm re-reads JS on initialization. Never execute bytes that changed after trio verification.
  if (report.sha256 !== expectedSha256) throw new Error("Production JS changed after verifying the installable trio");
  if (report.nodeGlobals.process !== "undefined" || report.nodeGlobals.Buffer !== "undefined") throw new Error("Browser realm unexpectedly contains Node globals");
  report.rawSelfMessage = await new Promise((resolve, reject) => {
    const token = "p0-web-api-contract-self-message";
    const timer = realm.setTimeout(() => { realm.removeEventListener("message", handler); reject(new Error("JSDOM postMessage API contract probe timed out")); }, 1000);
    const handler = (event: any) => {
      if (event.data !== token) return;
      realm.clearTimeout(timer); realm.removeEventListener("message", handler);
      resolve({ sourceIsWindow: event.source === realm, sourceIsNull: event.source === null, origin: event.origin });
    };
    realm.addEventListener("message", handler); realm.postMessage(token, "*");
  });
  if (model) {
    if (!report.rawSelfMessage.sourceIsWindow || report.rawSelfMessage.origin !== realm.location.origin) {
      // JSDOM self-postMessage lacks the sender window/origin. JSZip's browser
      // scheduler rejects those events. Model the standard self-window contract,
      // without altering the bundled scheduler or injecting Node setImmediate.
      realm.postMessage = (data: any, targetOrigin: string | { targetOrigin?: string } = "/") => {
        const target = typeof targetOrigin === "string" ? targetOrigin : targetOrigin.targetOrigin || "/";
        if (target !== "*" && target !== "/" && target !== realm.location.origin) return;
        const cloned = structuredClone(data);
        realm.setTimeout(() => realm.dispatchEvent(new realm.MessageEvent("message", {
          data: cloned, source: realm, origin: realm.location.origin,
        })), 0);
      };
      report.modeledWebAPIs.push("Window.postMessage: async self-window structured clone, sender Window and origin; no foreign windows/transferables");
      report.limitations.push("Window.postMessage model covers self-window messages only");
    }
    if (!realm.DOMMatrix) { realm.DOMMatrix = identityMatrixModel(); report.modeledWebAPIs.push("DOMMatrix: identity and six-number affine data only; PDF transforms throw"); }
    if (!realm.TextEncoder) { realm.TextEncoder = TextEncoder; report.modeledWebAPIs.push("TextEncoder: host native standard Web API implementation"); }
    if (!realm.TextDecoder) { realm.TextDecoder = TextDecoder; report.modeledWebAPIs.push("TextDecoder: host native standard Web API implementation"); }
    if (!realm.structuredClone) {
      realm.structuredClone = (input: any, options?: any) => {
        if (options?.transfer?.length) throw new Error("Transferable structured clone outside P0 Web API model");
        // Native serialization preserves cycles, undefined and clone rejection;
        // browser deserialization must create objects in the receiving realm.
        const serialized = structuredClone(input);
        const seen = new Map<any, any>();
        const receive = (value: any): any => {
          if (value === null || typeof value !== "object") return value;
          if (seen.has(value)) return seen.get(value);
          const array = Array.isArray(value);
          if (!array && Object.prototype.toString.call(value) !== "[object Object]")
            throw new Error("Non-record structured clone outside P0 Web API model");
          const result = array ? new realm.Array(value.length) : new realm.Object();
          seen.set(value, result);
          for (const key of Object.keys(value)) Object.defineProperty(result, key,
            { configurable: true, enumerable: true, writable: true, value: receive(value[key]) });
          return result;
        };
        return receive(serialized);
      };
      report.modeledWebAPIs.push("structuredClone: native serialization plus realm-local plain record/array graph deserialization; cycles preserved; unsupported transferables/non-record objects throw");
      report.limitations.push("structuredClone model supports ordinary record/array data graphs, not DOM or special collections/transferables");
    }
    if (!realm.crypto.subtle) {
      Object.defineProperty(realm, "crypto", { configurable: true, value: webcrypto });
      report.modeledWebAPIs.push("Crypto/SubtleCrypto: host native WebCrypto implementation, including UUID and SHA-256");
    }
    if (!realm.queueMicrotask) { realm.queueMicrotask = queueMicrotask; report.modeledWebAPIs.push("queueMicrotask: standard host microtask scheduling"); }
    // Do not pass a JSDOM Blob into Node's object-URL implementation. This registry
    // represents browser URL allocation/revocation only; it cannot fetch/render.
    const registry = new Map<string, any>();
    Object.defineProperty(realm.URL, "createObjectURL", { configurable: true, writable: true, value: (blob: any) => {
      if (!(blob instanceof realm.Blob)) throw new TypeError("Browser object URL requires a realm Blob");
      const url = `blob:https://plugin.test/${realm.crypto.randomUUID()}`; registry.set(url, blob); return url;
    } });
    Object.defineProperty(realm.URL, "revokeObjectURL", { configurable: true, writable: true, value: (url: string) => { registry.delete(url); } });
    report.modeledWebAPIs.push("URL.createObjectURL/revokeObjectURL: opaque browser Blob registry; no fetch or image decode");
    report.limitations.push("DOMMatrix is not a general rendering implementation; Blob URLs are not decoded/fetched");
  }
  report.externals = [];
  report.bridgedExternals = [];
  report.rejectedExternals = [];
  report.cjsPolicy = "require returns only the Obsidian SDK; every other external request throws before resolution";
  const module = new Script("({exports: {}})").runInContext(context);
  const sdkRequire = (name: string) => {
    report.externals.push(name);
    if (name === "obsidian") { report.bridgedExternals.push(name); return sdk; }
    report.rejectedExternals.push(name);
    throw new Error(`Unexpected production external in browser realm: ${name}`);
  };
  try {
    // CommonJS lexical scope prevents bundled private-field variables from
    // overwriting Window internals (notably JSDOM's own _document property).
    const compileBegan = performance.now();
    const execute = new Script(`(function(require, module, exports) {\n${bytes.toString("utf8")}\n})`,
      { filename: artifactPath, lineOffset: -1 }).runInContext(context, { timeout: 10000 });
    const evaluateBegan = performance.now();
    execute.call(module.exports, sdkRequire, module, module.exports);
    const evaluated = performance.now();
    const Plugin = module.exports.default;
    if (typeof Plugin !== "function") throw new Error("Production artifact did not export its Plugin class");
    // VM creation includes wrapper/string preparation; evaluation can include lazy compilation.
    // Model/bridge setup is separate, not attributed to the production module or Native startup.
    report.timingsMs = { moduleReadMs: readFinished - loadBegan, moduleModelSetupMs: compileBegan - readFinished,
      moduleVmCompileMs: evaluateBegan - compileBegan, moduleEvaluateMs: evaluated - evaluateBegan,
      moduleReadToExportMs: evaluated - loadBegan };
    report.status = "PASS";
    writeFileSync(`${traceDirectory}/artifact-initialization.json`, JSON.stringify(report, null, 2));
    return Plugin;
  } catch (error) {
    report.status = "FAIL"; report.boundary = "module-initialization"; report.exception = shortException(error);
    report.nativeRootCauseClaim = false;
    writeFileSync(`${traceDirectory}/artifact-initialization.json`, JSON.stringify(report, null, 2));
    throw new Error(`Production artifact initialization failed in browser model: ${report.exception.name}: ${report.exception.message}; evidence=${traceDirectory}/artifact-initialization.json`);
  }
}
