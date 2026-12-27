import { createEl } from "../document-elements";
import {
  getLanguage as getObsidianLanguage,
  requestUrl as obsidianRequestUrl,
} from "obsidian";
import { beginClipboardWrite } from "../clipboard-write";
import type { ClipboardOptions, ClipboardPort, TranslationClient } from "../cleanroom-contracts/reader-actions";

export const TRANSLATION_ENDPOINT = "https://translate.googleapis.com/translate_a/single";
export const TRANSLATION_CHUNK_SIZE = 1_600;

export interface ReaderActionsRequest {
  readonly url: string;
  readonly method: "GET";
  readonly throw: false;
}

export interface ReaderActionsResponse {
  readonly status: number;
  readonly json?: unknown;
  readonly text?: string;
}

export type ReaderActionsRequestUrl = (request: ReaderActionsRequest) => Promise<ReaderActionsResponse>;

export interface TranslationDependencies {
  readonly requestUrl?: ReaderActionsRequestUrl;
  readonly getLanguage?: () => string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isHtmlElement(value: unknown): value is HTMLElement {
  if (!isRecord(value) || value.nodeType !== 1 || typeof value.tagName !== "string") return false;
  return typeof value.focus === "function" && "style" in value && "classList" in value;
}

export function normalizedTranslationText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function splitTranslationChunks(text: string, maximum = TRANSLATION_CHUNK_SIZE): string[] {
  const normalized = normalizedTranslationText(text);
  const chunkSize = Number.isFinite(maximum) ? Math.max(1, Math.floor(maximum)) : TRANSLATION_CHUNK_SIZE;
  if (!normalized) return [];
  const chunks: string[] = [];
  let remaining = normalized;

  while (remaining.length > chunkSize) {
    const sentenceIndex = remaining.lastIndexOf(". ", chunkSize - 1);
    let cut = sentenceIndex >= Math.ceil(chunkSize * 0.4) ? sentenceIndex + 1 : -1;
    if (cut < 1) {
      const spaceIndex = remaining.lastIndexOf(" ", chunkSize);
      if (spaceIndex > 0) cut = spaceIndex;
    }
    if (cut < 1 || cut > chunkSize) cut = chunkSize;
    // Keep a surrogate pair together so URLSearchParams preserves the selected glyph.
    // A caller's one-unit limit cannot fit the pair, so send it intact on its own.
    if ((remaining.codePointAt(cut - 1) ?? 0) > 0xffff) cut = cut > 1 ? cut - 1 : 2;

    const chunk = remaining.slice(0, cut).trim();
    if (chunk) chunks.push(chunk);
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export class TranslationError extends Error {
  readonly reason: "limit" | "http" | "unexpected-response";
  readonly status?: number;

  constructor(message: string, reason: "limit" | "http" | "unexpected-response", status?: number) {
    super(message);
    this.name = "TranslationError";
    this.reason = reason;
    if (status !== undefined) this.status = status;
  }
}

function translationSegments(value: unknown): string {
  if (!Array.isArray(value) || !Array.isArray(value[0])) {
    throw new TranslationError("Unexpected translation response", "unexpected-response");
  }
  const output: string[] = [];
  for (const segment of value[0]) {
    if (!Array.isArray(segment) || typeof segment[0] !== "string") {
      throw new TranslationError("Unexpected translation response", "unexpected-response");
    }
    output.push(segment[0]);
  }
  if (output.length === 0) throw new TranslationError("Unexpected translation response", "unexpected-response");
  return output.join("");
}

function responseJson(response: ReaderActionsResponse): unknown {
  if (response.json !== undefined) return response.json;
  if (typeof response.text === "string") {
    try {
      return JSON.parse(response.text) as unknown;
    } catch {
      throw new TranslationError("Unexpected translation response", "unexpected-response");
    }
  }
  throw new TranslationError("Unexpected translation response", "unexpected-response");
}

export class GoogleTranslationClient implements TranslationClient {
  private readonly request: ReaderActionsRequestUrl;
  private readonly defaultTargetLanguage: () => string;

  constructor(dependencies: TranslationDependencies = {}) {
    this.request = dependencies.requestUrl ?? obsidianRequestUrl;
    this.defaultTargetLanguage = dependencies.getLanguage ?? getObsidianLanguage;
  }

  async translate(text: string, targetLanguage?: string): Promise<string> {
    const normalized = normalizedTranslationText(text);
    if (!normalized) return "";

    const target = targetLanguage?.trim() || this.defaultTargetLanguage() || "en";
    const translated: string[] = [];
    for (const chunk of splitTranslationChunks(normalized)) {
      const url = new URL(TRANSLATION_ENDPOINT);
      url.searchParams.set("client", "gtx");
      url.searchParams.set("sl", "auto");
      url.searchParams.set("tl", target);
      url.searchParams.set("dt", "t");
      url.searchParams.set("q", chunk);
      const response = await this.request({ url: url.toString(), method: "GET", throw: false });
      if (response.status < 200 || response.status >= 300) {
        const limited = response.status === 429 || response.status === 503;
        throw new TranslationError(
          limited ? "Translation service is rate limited" : `Translation request failed with HTTP ${response.status}`,
          limited ? "limit" : "http",
          response.status,
        );
      }
      translated.push(translationSegments(responseJson(response)));
    }
    return translated.join(" ");
  }
}

export class ClipboardController implements ClipboardPort {
  private readonly writeText?: (text: string) => Promise<void>;

  constructor(writeText?: (text: string) => Promise<void>) {
    this.writeText = writeText;
  }

  async copyText(text: string, options: ClipboardOptions = {}): Promise<boolean> {
    // A popout owns its permissions, focused control and selection. A closed or
    // replaced owner must never redirect an in-flight copy to another window.
    const owner = options.document ?? (typeof activeDocument === "undefined" ? undefined : activeDocument);
    const view = owner?.defaultView;
    const active = (): boolean => {
      try {
        if (owner && (!view || view.closed || view.document !== owner || owner.defaultView !== view)) return false;
        return options.isCurrent?.() !== false;
      } catch {
        return false;
      }
    };
    if (!active()) return false;
    const latest = beginClipboardWrite();
    const current = () => latest() && active();
    const copied = !!text && await this.writeCurrent(text, owner, current);
    if (!current()) return false;
    options.onResult?.(copied);
    return copied;
  }

  private async writeCurrent(text: string, owner: Document | undefined, current: () => boolean): Promise<boolean> {
    let primaryWrite: ((value: string) => Promise<void>) | undefined = this.writeText;
    if (!primaryWrite) {
      try {
        const clipboard = owner ? owner.defaultView?.navigator.clipboard
          : typeof navigator === "undefined" ? undefined : navigator.clipboard;
        if (typeof clipboard?.writeText === "function") primaryWrite = clipboard.writeText.bind(clipboard);
      } catch {
        // Clipboard access can be unavailable in non-secure or embedded contexts.
      }
    }

    if (primaryWrite) {
      try {
        if (!current()) return false;
        await primaryWrite(text);
        if (current()) return true;
      } catch {
        // Continue through the local copy fallback when the asynchronous API rejects.
      }
    }
    const ownerDocument = owner ?? (typeof window === "undefined" ? undefined : window.document);
    if (!current() || !ownerDocument?.body) return false;
    const previousFocus = isHtmlElement(ownerDocument.activeElement) ? ownerDocument.activeElement : null;
    const previousRanges: Range[] = [];
    try {
      const selection = ownerDocument.getSelection?.();
      for (let index = 0; selection && index < selection.rangeCount; index++) {
        previousRanges.push(selection.getRangeAt(index).cloneRange());
      }
    } catch {
      // Avoid changing focus when the current selection cannot be preserved.
      return false;
    }

    const temporary = createEl(ownerDocument, "textarea");
    temporary.className = "obe-clipboard-fallback";
    temporary.value = text;
    // HTML normalizes CRLF and CR to LF. Selection offsets use the field value.
    const fallbackText = temporary.value;
    temporary.readOnly = true;
    temporary.setAttribute("aria-hidden", "true");
    temporary.tabIndex = -1;
    Object.assign(temporary.style, {
      position: "fixed",
      insetInlineStart: "-10000px",
      top: "0",
      width: "1px",
      height: "1px",
      opacity: "0",
      pointerEvents: "none",
    });
    const ownsFocus = () => current() && ownerDocument.activeElement === temporary;
    const ownsText = () => ownsFocus() && temporary.value === fallbackText
      && temporary.selectionStart === 0 && temporary.selectionEnd === fallbackText.length;
    let copied = false;
    try {
      ownerDocument.body.appendChild(temporary);
      temporary.focus({ preventScroll: true });
      if (!ownsFocus()) return false;
      temporary.select();
      temporary.setSelectionRange(0, fallbackText.length);
      // Synchronous focus/select handlers can move the selection to another field.
      // Some embedded WebViews expose the async clipboard API but deny access.
      // The selected-text copy command keeps the explicit Copy action available there.
      if (ownsText()) copied = ownerDocument.execCommand?.("copy") === true;
    } catch {
      copied = false;
    } finally {
      try {
        if (ownsText()) {
          const restore = previousFocus?.isConnected && previousFocus.ownerDocument === ownerDocument
            ? previousFocus : null;
          if (restore && restore !== ownerDocument.body) {
            try { restore.focus({ preventScroll: true }); } catch { restore.focus(); }
          } else {
            // The body need not be focusable. Let removing the textarea release
            // focus before restoring a passage selected directly in the document.
            temporary.remove();
          }
          const liveSelection = current() && ownerDocument.activeElement === (restore ?? ownerDocument.body)
            ? ownerDocument.getSelection?.() : null;
          if (liveSelection) {
            liveSelection.removeAllRanges();
            for (const range of previousRanges) liveSelection.addRange(range);
          }
        }
      } catch {
        // A range or focus target can be invalidated during the copy.
      } finally {
        temporary.remove();
      }
    }
    return copied && current();
  }
}
