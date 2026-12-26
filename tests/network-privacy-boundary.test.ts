// @vitest-environment node
import { describe, expect, it } from "vitest";
import { combinedRuntimeSource as source } from "./helpers/runtime-sources";
import { GoogleTranslationClient } from "../src/reader-actions/primitives";

const requests: Array<Record<string, unknown>> = [];
const client = new GoogleTranslationClient({
  requestUrl: async (request) => {
    requests.push(request as unknown as Record<string, unknown>);
    return { status: 200, json: [[["SYNTHETIC_TRANSLATION"]]] };
  },
  getLanguage: () => "en",
});

describe("offline network privacy boundary", () => {
  it("contains no legacy AI provider endpoints or passage-explanation hooks", () => {
    expect(source).not.toMatch(/AI_PROVIDERS|aiExplain|canExplainReaderPassage|openrouter\.ai/);
    const allowed = new Set(["ns.adobe.com", "www.idpf.org", "www.w3.org", "github.com", "translate.googleapis.com"]);
    for (const [, host] of source.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)) {
      expect(allowed.has(host.toLowerCase()), host).toBe(true);
    }
  });

  it("executes translation sending only the selected excerpt over GET without credentials or headers", async () => {
    requests.length = 0;
    const excerpt = "SYNTHETIC_EXCERPT_NOT_A_REAL_BOOK";

    await expect(client.translate(excerpt, "de")).resolves.toBe("SYNTHETIC_TRANSLATION");
    expect(requests).toHaveLength(1);
    const request = requests[0] as { url: string; method: string; body?: string; headers?: Record<string, string>; throw: boolean };
    const url = new URL(request.url);
    expect(request.method).toBe("GET");
    expect(request.throw).toBe(false);
    expect(url.origin + url.pathname).toBe("https://translate.googleapis.com/translate_a/single");
    expect(url.searchParams.get("sl")).toBe("auto");
    expect(url.searchParams.get("tl")).toBe("de");
    expect(url.searchParams.get("q")).toBe(excerpt);
    expect(request.body).toBeUndefined();
    expect(request.headers).toBeUndefined();
  });
});
