import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { chromium, type Browser, type Page } from "playwright";
import { initSync as initializeModuleLexer, parse as parseModule } from "es-module-lexer";
import { parse as parseHtml, type DefaultTreeAdapterMap } from "parse5";
import type { CrawlAsset, CrawlReadinessOptions } from "@extractor/shared";
import type { Database } from "./database.js";
import { config } from "./config.js";
import { assertPublicHttpUrl } from "./url-safety.js";
import {
  fetchPublicHttpWithRedirects,
  fetchPublicHttpWithRetries,
  getPublicHttpRetryDelay
} from "./public-http.js";
import { crawlAssetPath, crawlPageKey, crawlSourcePath } from "./crawl-archive.js";
import {
  createAssetByteLimitTransform,
  extractImageDimensions,
  identifyAsset,
  isSupportedAsset,
  normalizeAssetUrl,
  validateAssetContent
} from "./asset-intelligence.js";

const LOAD_STATE_TIMEOUT_MS = 5_000;
const LOADER_SETTLE_TIMEOUT_MS = 15_000;
const MAX_INLINE_TEXT_ASSET_BYTES = 50 * 1024 * 1024;
const JAVASCRIPT_RESOURCE_ASSIGNMENT_PATTERN =
  /(?:\b(?:const|let|var)\s+[\w$]*(?:src|href|url|asset|image|texture|font|poster|stylesheet|script|media|animation)[\w$]*\s*=|\.(?:src|href|poster|srcset|backgroundImage)\s*=|setAttribute\(\s*["'](?:src|href|poster|srcset)["']\s*,)\s*(["'`])((?:(?:https?:)?\/\/|\/|\.\.?\/)[^"'`\s\\]+)\1/gi;
const JAVASCRIPT_ASSET_LITERAL_PATTERN =
  /(["'`])((?:(?:https?:)?\/\/|\/|\.\.?\/)[^"'`\s\\]+?\.(?:apng|avif|bmp|gif|ico|jpe?g|png|svgz?|webp|eot|otf|ttf|woff2?|aac|aiff|avi|flac|flv|m4a|m4b|m4s|m4v|mid|midi|mkv|mov|mp3|mp4|mpeg|mpg|mpd|m3u8|oga|ogg|ogv|opus|ts|wav|webm|wasm|3ds|dae|exr|fbx|glb|gltf|hdr|ktx2?|mtl|obj|ply|stl|usdz|css|cjs|mjs|js)(?:[?#][^"'`\s\\]*)?)\1/gi;
const JSON_RESOURCE_KEY_PATTERN =
  /["'](?:src|href|url|uri|image|images|poster|texture|font|asset|assets|animation|stylesheet|script|media|source|icon|manifest|data)(?:Url|URI|Src|Path)?["']\s*:\s*["']((?:(?:https?:)?\/\/|\/|\.\.?\/)[^"'`\s]+)["']/gi;

function pageFailureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "Page crawl failed";
  return message
    .replace(/(https?:\/\/[^\s"'<>?#]+)[?#][^\s"'<>]*/g, "$1")
    .slice(0, 1000);
}

const JAVASCRIPT_TYPES = new Set([
  "text/javascript",
  "application/javascript",
  "application/x-javascript",
  "text/ecmascript",
  "application/ecmascript"
]);

type BrowserResourceMetadata = Pick<CrawlAsset,
  "requestMethod" | "resourceType" | "initiatorType" | "referrerUrl" |
  "browserStatus" | "browserMimeType" | "browserContentLength" | "browserError"
>;

export interface ResourceDiscovery {
  url: string;
  discoveryMethods: string[];
  browserMetadata?: Partial<BrowserResourceMetadata>;
  sourceStylesheets: string[];
  originalReferences: string[];
}

export interface CapturedBrowserResponse {
  status: number;
  mimeType: string | null;
  contentLength: number | null;
  finalUrl: string;
  contentEncoding: string | null;
  bytes: Uint8Array;
}

export function identifyAssetResponse(url: string, contentType: string | null, _status: number) {
  const responseAsset = identifyAsset(url, contentType ?? "");
  const urlAsset = identifyAsset(url);
  if (responseAsset.category !== "unknown" || urlAsset.category === "unknown") return responseAsset;
  return {
    ...responseAsset,
    category: urlAsset.category,
    filename: urlAsset.filename ?? responseAsset.filename,
    extension: urlAsset.extension ?? responseAsset.extension
  };
}

export function classifyAssetHttpFailure(status: number): {
  downloadStatus: "failed" | "blocked";
  errorMessage: string;
} {
  if (status === 401) return { downloadStatus: "blocked", errorMessage: "AUTH_REQUIRED_HTTP_401" };
  if (status === 403) return { downloadStatus: "blocked", errorMessage: "ACCESS_DENIED_HTTP_403" };
  return { downloadStatus: "failed", errorMessage: `HTTP_${status}` };
}

export function createAssetRequestHeaders(referrerUrl: string | null | undefined): Record<string, string> {
  if (!referrerUrl) return {};
  try {
    return { referer: `${new URL(referrerUrl).origin}/` };
  } catch {
    return {};
  }
}

export function isFrameworkTransportResource(input: {
  url: string;
  resourceType?: string | null;
  mimeType?: string | null;
}): boolean {
  if (!input.mimeType || !/^text\/x-component(?:;|$)/i.test(input.mimeType)) return false;
  if (input.resourceType !== "fetch" && input.resourceType !== "xhr") return false;
  try {
    return new URL(input.url).searchParams.has("_rsc");
  } catch {
    return false;
  }
}

export function isOrdinaryHtmlDocumentResource(input: {
  resourceType?: string | null;
  mimeType?: string | null;
  discoveryMethods: string[];
}): boolean {
  if (!input.mimeType || !/^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(input.mimeType)) return false;
  if (input.discoveryMethods.includes("rendered-download-link")) return false;
  return input.resourceType === "document" || input.resourceType === "frame";
}

export function isSamePageDocumentReference(input: {
  url: string;
  pageUrl: string;
  discoveryMethods: string[];
}): boolean {
  if (input.discoveryMethods.includes("rendered-download-link")) return false;
  const url = normalizeAssetUrl(input.url);
  return url !== null && url === normalizeAssetUrl(input.pageUrl);
}

function isTelemetryAssetReference(reference: string): boolean {
  try {
    const pathname = new URL(reference, "https://scrawler.invalid").pathname.toLowerCase();
    return /(?:^|\/)(?:tracking|analytics|telemetry)(?:\/|$)/.test(pathname);
  } catch {
    return false;
  }
}

export interface CssomRuleSource {
  cssText: string;
  stylesheetUrl: string | null;
}

export interface CssResourceReference {
  url: string;
  originalReference: string;
}

export function isCloudflareRumTelemetryUrl(input: string): boolean {
  try {
    return new URL(input).pathname === "/cdn-cgi/rum";
  } catch {
    return false;
  }
}

export function isTransientChallengePlatformUrl(input: string): boolean {
  try {
    return /^\/cdn-cgi\/challenge-platform(?:\/|$)/i.test(new URL(input).pathname);
  } catch {
    return false;
  }
}

function splitCssTopLevel(value: string, separator: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote = "";
  let escaped = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (quote) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = "";
      continue;
    }
    if (character === "'" || character === "\"") quote = character;
    else if (character === "(") depth += 1;
    else if (character === ")") depth = Math.max(0, depth - 1);
    else if (character === separator && depth === 0) {
      parts.push(value.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

function firstCssString(value: string): string | null {
  const input = value.trimStart();
  const quote = input[0];
  if (quote !== "'" && quote !== "\"") return null;
  let escaped = false;
  for (let index = 1; index < input.length; index += 1) {
    const character = input[index]!;
    if (escaped) escaped = false;
    else if (character === "\\") escaped = true;
    else if (character === quote) return input.slice(1, index);
  }
  return null;
}

function extractImageSetStringReferences(css: string): string[] {
  const references: string[] = [];
  const pattern = /(?:-webkit-)?image-set\s*\(/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(css)) !== null) {
    const open = match.index! + match[0].lastIndexOf("(");
    let depth = 1;
    let quote = "";
    let escaped = false;
    let close = open + 1;
    for (; close < css.length && depth > 0; close += 1) {
      const character = css[close]!;
      if (quote) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === quote) quote = "";
      } else if (character === "'" || character === "\"") quote = character;
      else if (character === "(") depth += 1;
      else if (character === ")") depth -= 1;
    }
    if (depth !== 0) continue;
    const contents = css.slice(open + 1, close - 1);
    for (const candidate of splitCssTopLevel(contents, ",")) {
      const reference = firstCssString(candidate);
      if (reference) references.push(reference);
    }
    pattern.lastIndex = close;
  }
  return references;
}

export function extractCssResourceReferences(body: string, baseUrl: string): CssResourceReference[] {
  const references = new Map<string, Set<string>>();
  const add = (input: string) => {
    const originalReference = input.trim();
    if (!originalReference || originalReference.startsWith("#")) return;
    const url = normalizeAssetUrl(originalReference, baseUrl);
    if (!url) return;
    const current = references.get(url) ?? new Set<string>();
    current.add(originalReference);
    references.set(url, current);
  };

  for (const match of body.matchAll(/url\(\s*(?:(["'])(.*?)\1|([^)]*?))\s*\)/gi)) {
    add(match[2] ?? match[3] ?? "");
  }
  for (const reference of extractImageSetStringReferences(body)) add(reference);
  for (const match of body.matchAll(/@import\s+(?:url\(\s*)?(["'])(.*?)\1/gi)) add(match[2] ?? "");
  return [...references].flatMap(([url, originalReferences]) =>
    [...originalReferences].map((originalReference) => ({ url, originalReference }))
  );
}

export function extractCssomResourceReferences(
  rules: CssomRuleSource[],
  documentBaseUrl: string
): Array<{ url: string; sourceStylesheets: string[]; originalReferences: string[] }> {
  const references = new Map<string, { sourceStylesheets: Set<string>; originalReferences: Set<string> }>();
  for (const rule of rules) {
    const sourceStylesheet = normalizeAssetUrl(rule.stylesheetUrl ?? documentBaseUrl);
    const baseUrl = sourceStylesheet ?? documentBaseUrl;
    for (const reference of extractCssResourceReferences(rule.cssText, baseUrl)) {
      const current = references.get(reference.url) ?? {
        sourceStylesheets: new Set<string>(),
        originalReferences: new Set<string>()
      };
      if (rule.stylesheetUrl) current.sourceStylesheets.add(sourceStylesheet ?? rule.stylesheetUrl);
      current.originalReferences.add(reference.originalReference);
      references.set(reference.url, current);
    }
  }
  return [...references].map(([url, sources]) => ({
    url,
    sourceStylesheets: [...sources.sourceStylesheets],
    originalReferences: [...sources.originalReferences]
  }));
}

async function readResponseBodyWithinLimit(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel();
      throw new Error("BROWSER_RESPONSE_SIZE_LIMIT_EXCEEDED");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

initializeModuleLexer();

export function mergeResourceDiscoveries(
  discoveries: Array<{
    url: string;
    discoveryMethod: string;
    browserMetadata?: Partial<BrowserResourceMetadata>;
    sourceStylesheets?: string[];
    originalReferences?: string[];
  }>,
  baseUrl: string
): ResourceDiscovery[] {
  const merged = new Map<string, ResourceDiscovery>();
  for (const discovery of discoveries) {
    const url = normalizeAssetUrl(discovery.url, baseUrl);
    if (!url) continue;
    const current = merged.get(url);
    if (current) {
      current.discoveryMethods = [...new Set([...current.discoveryMethods, discovery.discoveryMethod])];
      current.sourceStylesheets = [...new Set([...current.sourceStylesheets, ...(discovery.sourceStylesheets ?? [])])];
      current.originalReferences = [...new Set([...current.originalReferences, ...(discovery.originalReferences ?? [])])];
      if (discovery.browserMetadata) {
        current.browserMetadata = { ...current.browserMetadata, ...Object.fromEntries(
          Object.entries(discovery.browserMetadata).filter(([, value]) => value != null)
        ) };
      }
    } else {
      merged.set(url, {
        url,
        discoveryMethods: [discovery.discoveryMethod],
        browserMetadata: discovery.browserMetadata,
        sourceStylesheets: discovery.sourceStylesheets ?? [],
        originalReferences: discovery.originalReferences ?? []
      });
    }
  }
  return [...merged.values()];
}

function findHtmlBaseUrl(node: DefaultTreeAdapterMap["node"], baseUrl: string): string | null {
  if ("tagName" in node && node.tagName === "base") {
    const href = node.attrs.find((attribute) => attribute.name === "href")?.value;
    if (href) return normalizeAssetUrl(href, baseUrl);
  }
  if ("childNodes" in node) {
    for (const child of node.childNodes) {
      const found = findHtmlBaseUrl(child, baseUrl);
      if (found) return found;
    }
  }
  return null;
}

export function extractHtmlPageLinks(html: string, baseUrl: string): string[] {
  const document = parseHtml(html);
  const documentBase = findHtmlBaseUrl(document, baseUrl) ?? baseUrl;
  const links = new Set<string>();
  const visit = (node: DefaultTreeAdapterMap["node"]): void => {
    if ("tagName" in node && node.tagName === "a") {
      const href = node.attrs.find((attribute) => attribute.name === "href")?.value;
      if (href && !href.trim().startsWith("#")) {
        const normalized = normalizeAssetUrl(href, documentBase);
        if (normalized) links.add(normalized);
      }
    }
    if ("childNodes" in node) {
      for (const child of node.childNodes) visit(child);
    }
  };
  visit(document);
  return [...links];
}

export function extractHtmlResourceReferences(html: string, baseUrl: string): string[] {
  const document = parseHtml(html);
  const add = (value: string, targetBase: string, output: Set<string>) => {
    const reference = value.trim();
    if (!reference || reference.startsWith("#")) return;
    const normalized = normalizeAssetUrl(reference, targetBase);
    if (normalized) output.add(normalized);
  };
  const documentBase = findHtmlBaseUrl(document, baseUrl) ?? baseUrl;
  const references = new Set<string>();
  const srcsetAttributes = new Set(["srcset", "imagesrcset", "data-srcset", "data-lazy-srcset"]);
  const animationAttributes = new Set([
    "data-animation", "data-animation-src", "data-animation-url", "data-animation-path",
    "data-lottie", "data-lottie-src", "data-lottie-url", "data-lottie-path",
    "data-anim", "data-anim-src", "data-anim-url", "data-anim-path"
  ]);
  const addAnimationReference = (value: string) => {
    const reference = value.trim();
    if (!reference) return;
    if (reference.startsWith("{") || reference.startsWith("[")) {
      for (const url of extractResourceReferences(reference, "application/json", documentBase)) {
        references.add(url);
      }
    } else if (/^(?:https?:)?\/\/|^\/|^\.\.?\/|^[\w.-]+\/[\w./-]+(?:[?#]|$)|\.(?:json|lottie|gif|apng|webp|avif|svgz?|mp4|webm|m3u8)(?:[?#]|$)/i.test(reference)) {
      add(reference, documentBase, references);
    }
  };
  const resourceAttributes = new Set([
    "src", "poster", "xlink:href", "data-src", "data-lazy-src", "data-original",
    "data-original-src", "data-background", "data-bg", "data-poster", "background"
  ]);
  const linkRelations = new Set([
    "stylesheet", "icon", "apple-touch-icon", "mask-icon", "preload", "prefetch",
    "modulepreload", "manifest", "alternate"
  ]);
  const visit = (node: DefaultTreeAdapterMap["node"]): void => {
    if ("tagName" in node) {
      const attributes = new Map(node.attrs.map((attribute) => [attribute.name, attribute.value]));
      for (const [name, value] of attributes) {
        if (srcsetAttributes.has(name)) {
          for (const entry of value.split(",")) {
            const candidate = entry.trim().split(/\s+/)[0];
            if (candidate) add(candidate, documentBase, references);
          }
        } else if (resourceAttributes.has(name)) {
          add(value, documentBase, references);
        } else if (animationAttributes.has(name)) {
          addAnimationReference(value);
        } else if (name === "href" && (
          node.tagName === "use" || node.tagName === "image" ||
          node.tagName === "link" && (attributes.get("rel") ?? "").toLowerCase().split(/\s+/).some((rel) => linkRelations.has(rel))
        )) {
          add(value, documentBase, references);
        } else if (node.tagName === "meta" && name === "content" &&
          /^(?:og:(?:image|audio|video)|twitter:image(?::src)?)$/i.test(attributes.get("property") ?? attributes.get("name") ?? "")) {
          add(value, documentBase, references);
        } else if (node.tagName === "object" && name === "data") {
          add(value, documentBase, references);
        } else if (node.tagName === "a" && name === "href") {
          const normalized = normalizeAssetUrl(value, documentBase);
          if (attributes.has("download") || normalized && isSupportedAsset(identifyAsset(normalized).category)) {
            add(value, documentBase, references);
          }
        } else if (name === "style") {
          for (const reference of extractResourceReferences(value, "text/css", documentBase)) references.add(reference);
        }
      }
      if (node.tagName === "style" || node.tagName === "script") {
        const resourceType = node.tagName === "style"
          ? "text/css"
          : attributes.get("type") === "application/ld+json" || attributes.get("type") === "importmap"
            ? "application/json" : "text/javascript";
        for (const child of node.childNodes) {
          if ("value" in child) {
            if (node.tagName === "script" && attributes.get("type") === "importmap") {
              try {
                const importMap = JSON.parse(child.value) as {
                  imports?: Record<string, unknown>;
                  scopes?: Record<string, unknown>;
                };
                const collectMappedValues = (mapped: Record<string, unknown> | undefined) => {
                  if (!mapped) return;
                  for (const [specifier, value] of Object.entries(mapped)) {
                    if (typeof value !== "string") continue;
                    if (specifier.endsWith("/") && value.endsWith("/")) continue;
                    add(value, documentBase, references);
                  }
                };
                collectMappedValues(importMap.imports);
                collectMappedValues(importMap.scopes);
              } catch {
                // Invalid import maps remain browser-invalid and are not guessed as assets.
              }
            }
            for (const reference of extractResourceReferences(child.value, resourceType, documentBase)) references.add(reference);
          }
        }
      }
      if ("content" in node && node.tagName === "template") visit(node.content);
    }
    if ("childNodes" in node) {
      for (const child of node.childNodes) visit(child);
    }
  };
  visit(document);
  return [...references];
}

export function isSafeInteractionCandidate(candidate: {
  tagName: string;
  role: string;
  label: string;
  hasControlTarget: boolean;
  insideForm: boolean;
  disabled: boolean;
}): boolean {
  const semanticControl = candidate.tagName === "summary" || candidate.role === "tab" || candidate.hasControlTarget;
  const safeLabel = /\b(menu|navigation|gallery|photo|image|tab|expand|collapse|show|hide|more|accordion|slide)\b/i.test(candidate.label);
  const unsafeLabel = /\b(delete|remove|submit|send|purchase|payment|checkout|buy|order|book|login|log ?out|sign ?in|sign ?out|save|upload)\b/i.test(candidate.label);
  return semanticControl && !candidate.insideForm && !candidate.disabled && !unsafeLabel &&
    (safeLabel || candidate.tagName === "summary" || candidate.role === "tab");
}

export function extractResourceReferences(body: string, contentType: string, baseUrl: string): string[] {
  const type = contentType.split(";")[0].trim().toLowerCase();
  const references = new Set<string>();
  const add = (reference: string, targetBase = baseUrl) => {
    const value = reference.trim();
    if (!value || value.startsWith("#") || /\$[A-Za-z][\w-]*\$/.test(value)) return;
    try {
      const url = new URL(value, targetBase);
      if (url.protocol !== "http:" && url.protocol !== "https:") return;
      url.hash = "";
      references.add(url.toString());
    } catch {
      return;
    }
  };

  if (type === "text/css" || /\.css(?:$|[?#])/i.test(baseUrl)) {
    for (const reference of extractCssResourceReferences(body, baseUrl)) references.add(reference.url);
  }

  if (JAVASCRIPT_TYPES.has(type) || /\.(?:m?js)(?:$|[?#])/i.test(baseUrl)) {
    try {
      const [imports] = parseModule(body);
      for (const entry of imports) {
        if (entry.n && /^(?:\.{1,2}\/|\/|https?:\/\/|\/\/)/i.test(entry.n)) {
          add(entry.n, baseUrl);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "MODULE_PARSE_FAILED";
      let resourcePath = baseUrl;
      try {
        resourcePath = new URL(baseUrl).pathname;
      } catch {
        // Keep the original value for non-URL references.
      }
      console.warn(`Could not parse module imports from ${resourcePath}: ${message.slice(0, 180)}`);
    }
    const importMetaUrlPattern = /\bnew\s+URL\(\s*(["'])([^"']+)\1\s*,\s*import\.meta\.url\s*\)/g;
    for (const match of body.matchAll(importMetaUrlPattern)) add(match[2]!, baseUrl);
    for (const match of body.matchAll(/[#@]\s*sourceMappingURL\s*=\s*([^\s*]+)/g)) add(match[1]);
    for (const match of body.matchAll(JAVASCRIPT_RESOURCE_ASSIGNMENT_PATTERN)) add(match[2]);
    for (const match of body.matchAll(JAVASCRIPT_ASSET_LITERAL_PATTERN)) {
      if (!isTelemetryAssetReference(match[2]!)) add(match[2]!);
    }
  }

  if (type === "application/json" || type.endsWith("+json") || /\.json(?:$|[?#])/i.test(baseUrl)) {
    for (const match of body.matchAll(JSON_RESOURCE_KEY_PATTERN)) add(match[1]);
    try {
      const parsed: unknown = JSON.parse(body);
      if (parsed && typeof parsed === "object" && "assets" in parsed && Array.isArray(parsed.assets)) {
        for (const asset of parsed.assets) {
          if (!asset || typeof asset !== "object" || !("p" in asset) || typeof asset.p !== "string") continue;
          const folder = "u" in asset && typeof asset.u === "string" && asset.u
            ? new URL(asset.u, baseUrl).toString()
            : baseUrl;
          add(asset.p, folder);
        }
      }
    } catch {
      // Non-JSON payloads with a JSON-like content type still get reference scanning above.
    }
  }

  if (type === "image/svg+xml" || /\.svgz?(?:$|[?#])/i.test(baseUrl)) {
    for (const match of body.matchAll(/<(?:image|use|feImage|script)\b[^>]*(?:href|xlink:href)\s*=\s*(["'])(.*?)\1/gi)) add(match[2]);
    for (const match of body.matchAll(/url\(\s*(?:(["'])(.*?)\1|([^)]*?))\s*\)/gi)) add(match[2] ?? match[3] ?? "");
  }
  if (
    type === "application/vnd.apple.mpegurl" ||
    type === "application/x-mpegurl" ||
    /\.m3u8(?:$|[?#])/i.test(baseUrl)
  ) {
    for (const line of body.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) add(trimmed);
      for (const match of trimmed.matchAll(/\bURI=(["'])(.*?)\1/gi)) add(match[2]);
    }
  }

  if (type === "application/dash+xml" || /\.mpd(?:$|[?#])/i.test(baseUrl)) {
    for (const match of body.matchAll(/<(?:BaseURL)\b[^>]*>([\s\S]*?)<\/BaseURL\s*>/gi)) add(match[1]);
    for (const match of body.matchAll(/\b(?:media|sourceURL)\s*=\s*(["'])(.*?)\1/gi)) add(match[2]);
  }

  return [...references];
}

export class Crawler {
  private browser: Browser | null = null;
  private readonly cancelled = new Set<string>();
  private readonly assetAbortControllers = new Map<string, AbortController>();

  cancel(runId: string): void {
    this.cancelled.add(runId);
    this.assetAbortControllers.get(runId)?.abort();
  }

  private resolveChromiumExecutable(): string | undefined {
    const configured = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
    if (configured && fs.existsSync(configured)) return configured;
    const candidates = fs.existsSync(path.join(os.homedir(), "AppData", "Local", "ms-playwright"))
      ? fs.readdirSync(path.join(os.homedir(), "AppData", "Local", "ms-playwright"))
      : [];
    for (const directory of candidates.sort().reverse()) {
      if (!directory.startsWith("chromium-")) continue;
      const executable = path.join(os.homedir(), "AppData", "Local", "ms-playwright", directory, "chrome-win64", "chrome.exe");
      if (fs.existsSync(executable)) return executable;
    }
    return undefined;
  }

  async run(
    database: Database,
    projectId: string,
    runId: string,
    targetUrl: string,
    maxPages: number,
    maxDepth: number,
    readiness: CrawlReadinessOptions = { waitMode: "balanced" }
  ): Promise<void> {
    fs.mkdirSync(config.artifactsPath, { recursive: true });
    database.updateCrawlRun(runId, { status: "running", startedAt: new Date().toISOString(), error: null });

    let browser: Browser | null = null;
    try {
      const start = await assertPublicHttpUrl(targetUrl);
      const origin = start.origin;
      browser = await chromium.launch({
        headless: true,
        executablePath: this.resolveChromiumExecutable()
      });
      this.browser = browser;
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        acceptDownloads: false,
        javaScriptEnabled: true
      });
      const routeFailureMessages = new Map<string, string>();
      await context.route("**/*", async (route) => {
        const request = route.request();
        const requestUrl = request.url();
        try {
          if (isCloudflareRumTelemetryUrl(requestUrl)) {
            await route.abort("blockedbyclient");
            return;
          }
          let redirectCount = 0;
          let previousRequest = request.redirectedFrom();
          while (previousRequest) {
            redirectCount++;
            previousRequest = previousRequest.redirectedFrom();
          }
          if (redirectCount > 5) {
            await route.abort("blockedbyclient");
            return;
          }
          if (request.isNavigationRequest() &&
            request.frame().parentFrame() === null &&
            new URL(requestUrl).origin !== origin) {
            await route.abort("blockedbyclient");
            return;
          }
          const response = await fetchPublicHttpWithRetries(requestUrl, {
            method: request.method(),
            headers: await request.allHeaders(),
            body: request.postDataBuffer() ?? undefined,
            signal: AbortSignal.timeout(config.crawlerResourceTimeoutMs)
          }, config.crawlerAssetRetries);
          const hasBody = request.method() !== "HEAD" && ![204, 205, 304].includes(response.status);
          const body = hasBody
            ? await readResponseBodyWithinLimit(response, config.crawlerMaxAssetBytes)
            : undefined;
          if (!hasBody) await response.body?.cancel();
          await route.fulfill({
            status: response.status,
            headers: Object.fromEntries(response.headers.entries()),
            ...(body === undefined ? {} : { body })
          });
        } catch (error) {
          const code = error instanceof Error
            ? error.message.match(/(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENETUNREACH|EAI_AGAIN|EHOSTUNREACH)/)?.[0] ??
              error.message.slice(0, 180)
            : "PUBLIC_HTTP_REQUEST_FAILED";
          routeFailureMessages.set(requestUrl, `${code} while fetching ${requestUrl}`);
          console.warn(`Crawler route fetch failed for ${requestUrl}: ${code}`);
          await route.abort("blockedbyclient");
        }
      });

      const queue: Array<{ url: string; depth: number }> = [];
      const robotsDisallows = await this.loadRobots(start);
      const sitemapUrls = await this.loadSitemapUrls(start);
      queue.push({ url: start.toString(), depth: 0 });
      for (const sitemapUrl of sitemapUrls.slice(0, maxPages)) {
        queue.push({ url: sitemapUrl, depth: 1 });
      }
      const visited = new Set<string>();
      let pagesCrawled = 0;
      let capturedBytesForRun = 0;

      while (queue.length > 0 && pagesCrawled < maxPages && !this.cancelled.has(runId)) {
        const item = queue.shift()!;
        const normalized = this.normalizeUrl(item.url);
        if (!normalized || visited.has(normalized) || item.depth > maxDepth) continue;
        visited.add(normalized);

        const page = await context.newPage();
        const observedResources = new Map<string, Partial<BrowserResourceMetadata>>();
        const capturedBrowserResponses = new Map<string, CapturedBrowserResponse>();
        const pendingBrowserCaptures = new Map<string, Promise<void>>();
        const interactionUrls = new Set<string>();
        let interactionDiscoveryActive = false;
        const recordBrowserResource = (resourceUrl: string, metadata: Partial<BrowserResourceMetadata>) => {
          if (isTransientChallengePlatformUrl(resourceUrl)) return;
          const canonicalUrl = normalizeAssetUrl(resourceUrl);
          if (!canonicalUrl) return;
          const previous = observedResources.get(canonicalUrl) ?? {};
          observedResources.set(canonicalUrl, { ...previous, ...metadata });
          if (interactionDiscoveryActive) interactionUrls.add(canonicalUrl);
        };
        const isMainFrameNavigation = (request: import("playwright").Request) => {
          if (!request.isNavigationRequest()) return false;
          try {
            return request.frame().parentFrame() === null;
          } catch {
            return false;
          }
        };
        page.on("request", (request) => {
          if (isMainFrameNavigation(request)) return;
          const headers = request.headers();
          recordBrowserResource(request.url(), {
            requestMethod: request.method(),
            resourceType: request.resourceType(),
            referrerUrl: headers.referer ?? null
          });
        });
        page.on("response", (response) => {
          const request = response.request();
          if (isMainFrameNavigation(request)) return;
          if (isTransientChallengePlatformUrl(request.url())) return;
          const headers = response.headers();
          const contentLength = Number(headers["content-length"]);
          const canonicalUrl = normalizeAssetUrl(request.url());
          const browserMetadata: Partial<BrowserResourceMetadata> = {
            browserStatus: response.status(),
            browserMimeType: headers["content-type"]?.split(";")[0]?.trim().toLowerCase() ?? null,
            browserContentLength: Number.isSafeInteger(contentLength) && contentLength >= 0 ? contentLength : null
          };
          recordBrowserResource(request.url(), browserMetadata);
          if (!canonicalUrl || !["GET", "HEAD"].includes(request.method().toUpperCase()) ||
            response.status() < 200 || response.status() >= 300 || response.status() === 206) return;
          if (capturedBrowserResponses.has(canonicalUrl) || pendingBrowserCaptures.has(canonicalUrl) ||
            capturedBytesForRun >= config.crawlerMaxTotalAssetBytes) return;
          if (Number.isSafeInteger(contentLength) && contentLength > config.crawlerMaxAssetBytes) return;
          const capture = (async () => {
            try {
              if (capturedBrowserResponses.has(canonicalUrl)) return;
              const body = await response.body();
              if (body.length === 0 || body.length > config.crawlerMaxAssetBytes ||
                capturedBytesForRun + body.length > config.crawlerMaxTotalAssetBytes) return;
              capturedBytesForRun += body.length;
              capturedBrowserResponses.set(canonicalUrl, {
                status: response.status(),
                mimeType: browserMetadata.browserMimeType ?? null,
                contentLength: body.length,
                finalUrl: normalizeAssetUrl(response.url()) ?? canonicalUrl,
                contentEncoding: headers["content-encoding"] ?? null,
                bytes: new Uint8Array(body)
              });
            } catch {
              // A response can disappear between observation and body() read; the
              // direct downloader remains available for that resource.
            } finally {
              pendingBrowserCaptures.delete(canonicalUrl);
            }
          })();
          pendingBrowserCaptures.set(canonicalUrl, capture);
        });
        page.on("requestfailed", (request) => {
          if (isMainFrameNavigation(request)) return;
          recordBrowserResource(request.url(), {
            requestMethod: request.method(),
            resourceType: request.resourceType(),
            referrerUrl: request.headers().referer ?? null,
            browserError: request.failure()?.errorText ?? "BROWSER_REQUEST_FAILED"
          });
        });
        try {
          const target = await assertPublicHttpUrl(normalized);
          if (target.origin !== origin) continue;
          if (this.isRobotsBlocked(target.pathname, robotsDisallows)) continue;
          const response = await page.goto(target.toString(), {
            waitUntil: "commit",
            timeout: config.crawlerTimeoutMs
          });
          const readinessWarnings = await this.waitForPageSettle(page, readiness);
          const finalTarget = await assertPublicHttpUrl(page.url());
          if (finalTarget.origin !== origin) throw new Error("CROSS_ORIGIN_PAGE_REDIRECT_BLOCKED");
          const pageUrl = finalTarget.toString();
          const pageKey = crawlPageKey(pageUrl);
          const explorationStartedAt = Date.now();
          const scrollResult = await this.scrollForLazyResources(page);
          await this.waitForOptionalLoadState(page, "networkidle", 2_500);
          let interactionResult: { ran: boolean; count: number; limitReached: boolean; timeLimitReached: boolean };
          try {
            interactionResult = await this.exploreSafeInteractions(
              page,
              pageUrl,
              explorationStartedAt,
              () => { interactionDiscoveryActive = true; }
            );
          } catch (error) {
            const message = error instanceof Error ? error.message : "INTERACTION_DISCOVERY_FAILED";
            console.warn(`Safe interaction discovery failed on ${new URL(pageUrl).pathname}: ${message.slice(0, 180)}`);
            interactionResult = { ran: config.crawlerInteractionDiscovery, count: 0, limitReached: false, timeLimitReached: false };
          } finally {
            interactionDiscoveryActive = false;
          }
          if (interactionResult.ran) await this.waitForOptionalLoadState(page, "networkidle", 1_000);
          const postInteractionTarget = await assertPublicHttpUrl(page.url());
          if (postInteractionTarget.origin !== origin) throw new Error("CROSS_ORIGIN_PAGE_NAVIGATION_BLOCKED");
          if (postInteractionTarget.toString() !== pageUrl) {
            await page.goto(pageUrl, { waitUntil: "commit", timeout: config.crawlerTimeoutMs });
          }
          await page.waitForTimeout(config.crawlerSettleDelayMs);

          const html = await page.content();
          const title = await page.title();
          let sourceHtml = "";
          const responseContentType = response?.headers()["content-type"] ?? "";
          if (response && /^(text\/html|application\/xhtml\+xml)(?:;|$)/i.test(responseContentType)) {
            sourceHtml = await response.text();
            if (Buffer.byteLength(sourceHtml) <= 10 * 1024 * 1024) {
              fs.writeFileSync(crawlSourcePath(config.artifactsPath, runId, pageKey), sourceHtml, "utf8");
            }
          }
          const resourceUrls = await page.evaluate(() => ({
            baseUrl: document.baseURI,
            stylesheets: Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"]'))
              .map((element) => element.href),
            preloads: Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel~="preload"][href], link[rel~="modulepreload"][href], link[rel~="icon"][href]'))
              .map((element) => element.href),
            scripts: Array.from(document.querySelectorAll<HTMLScriptElement>("script[src]"))
              .map((element) => element.src),
            downloads: Array.from(document.querySelectorAll<HTMLAnchorElement>("a[download][href]"))
              .map((element) => element.href),
            assets: Array.from(document.querySelectorAll<HTMLElement>(
              "img[src], img[srcset], picture source[src], picture source[srcset], video[src], video[poster], audio[src], source[src], source[srcset], track[src], input[type=image][src], [data-src], [data-lazy-src], [data-original], [data-original-src], [data-srcset], [data-lazy-srcset], [data-background], [data-bg], [data-poster]"
            ))
              .flatMap((element) => {
                const values = [
                  element.getAttribute("src"),
                  element.getAttribute("data-src"),
                  element.getAttribute("data-lazy-src"),
                  element.getAttribute("data-original"),
                  element.getAttribute("data-original-src"),
                  element.getAttribute("data-background"),
                  element.getAttribute("data-bg"),
                  element.getAttribute("data-poster")
                ].filter((value): value is string => Boolean(value));
                const srcsets = [
                  element.getAttribute("srcset"),
                  element.getAttribute("imagesrcset"),
                  element.getAttribute("data-srcset"),
                  element.getAttribute("data-lazy-srcset")
                ].filter((value): value is string => Boolean(value))
                  .flatMap((value) => value.split(",").map((entry) => entry.trim().split(/\s+/)[0]).filter(Boolean));
                return [...values, ...srcsets].flatMap((value) => {
                  try {
                    return [new URL(value, document.baseURI).toString()];
                  } catch {
                    return [];
                  }
                });
              }),
            animations: Array.from(document.querySelectorAll<Element>(
              "[data-animation], [data-animation-src], [data-animation-url], [data-animation-path], [data-lottie], [data-lottie-src], [data-lottie-url], [data-lottie-path], [data-anim], [data-anim-src], [data-anim-url], [data-anim-path]"
            )).flatMap((element) => [
              "data-animation", "data-animation-src", "data-animation-url", "data-animation-path",
              "data-lottie", "data-lottie-src", "data-lottie-url", "data-lottie-path",
              "data-anim", "data-anim-src", "data-anim-url", "data-anim-path"
            ].map((attribute) => element.getAttribute(attribute)).filter((value): value is string => Boolean(value))),
            media: Array.from(document.querySelectorAll<HTMLMediaElement | HTMLSourceElement | HTMLTrackElement>(
              "video[src], audio[src], video[poster], source[src], track[src]"
            ))
              .flatMap((element) => {
                if (element instanceof HTMLVideoElement) return [element.currentSrc, element.src, element.poster].filter(Boolean);
                if (element instanceof HTMLAudioElement) return [element.currentSrc, element.src].filter(Boolean);
                return [(element as HTMLSourceElement | HTMLTrackElement).src].filter(Boolean);
              }),
            svgReferences: Array.from(document.querySelectorAll(
              "svg use[href],svg use[xlink\\:href],svg image[href],svg image[xlink\\:href]"
            )).flatMap((element) => {
              const reference = element.getAttribute("href") ?? element.getAttribute("xlink:href");
              if (!reference || reference.startsWith("#")) return [];
              try {
                return [new URL(reference, document.baseURI).toString()];
              } catch {
                return [];
              }
            }),
            otherLinks: Array.from(document.querySelectorAll<Element>(
              'link[rel~="manifest"][href], link[rel~="prefetch"][href], link[rel~="alternate"][href], iframe[src], embed[src], object[data]'
            )).map((element) => {
              if (element instanceof HTMLLinkElement) return element.href;
              return element.getAttribute("src") ?? element.getAttribute("data") ?? "";
            }).filter(Boolean),
            backgrounds: Array.from(document.querySelectorAll<HTMLElement>("*")).slice(0, 2000).flatMap((element) => {
              const style = window.getComputedStyle(element);
              return [style.backgroundImage, style.maskImage, style.borderImageSource, style.listStyleImage, style.cursor]
                .flatMap((value) => Array.from(value.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/gi), (match) => match[2] ?? ""))
                .filter(Boolean);
            }),
            resources: performance.getEntriesByType("resource").map((entry) => {
              const resource = entry as PerformanceResourceTiming;
              return { url: resource.name, initiatorType: resource.initiatorType };
            }),
            inlineCss: [
              ...Array.from(document.querySelectorAll("style")).map((element) => element.textContent ?? ""),
              ...Array.from(document.querySelectorAll<HTMLElement>("[style]"))
                .map((element) => element.getAttribute("style") ?? "")
            ]
          }));
          const cssom = await page.evaluate(() => {
            const rules: Array<{ cssText: string; stylesheetUrl: string | null }> = [];
            const inaccessible: string[] = [];
            const visited = new WeakSet<CSSStyleSheet>();
            const stack: Array<{ sheet: CSSStyleSheet; parentUrl: string }> =
              Array.from(document.styleSheets).map((sheet) => ({ sheet, parentUrl: document.baseURI }));
            while (stack.length > 0) {
              const entry = stack.pop();
              if (!entry || visited.has(entry.sheet)) continue;
              visited.add(entry.sheet);
              const sheet = entry.sheet;
              const stylesheetUrl = sheet.href || entry.parentUrl || document.baseURI;
              let cssRules: CSSRuleList;
              try {
                cssRules = sheet.cssRules;
              } catch {
                inaccessible.push(stylesheetUrl);
                continue;
              }
              for (const rule of Array.from(cssRules)) {
                rules.push({ cssText: rule.cssText, stylesheetUrl: sheet.href });
                if (rule.type === CSSRule.IMPORT_RULE) {
                  const importedSheet = (rule as CSSImportRule).styleSheet;
                  if (importedSheet) {
                    stack.push({
                      sheet: importedSheet,
                      parentUrl: (rule as CSSImportRule).href
                    });
                  }
                }
              }
            }
            return { rules, inaccessible };
          });
          const allDiscoveries = mergeResourceDiscoveries([
            ...extractHtmlResourceReferences(sourceHtml, response?.url() || pageUrl)
              .map((url) => ({ url, discoveryMethod: "source-html" })),
            ...resourceUrls.stylesheets.map((url) => ({ url, discoveryMethod: "rendered-stylesheet" })),
            ...resourceUrls.preloads.map((url) => ({ url, discoveryMethod: "rendered-preload" })),
            ...resourceUrls.scripts.map((url) => ({ url, discoveryMethod: "rendered-script" })),
            ...resourceUrls.media.map((url) => ({ url, discoveryMethod: "rendered-media" })),
            ...resourceUrls.animations.map((url) => ({ url, discoveryMethod: "rendered-animation-reference" })),
            ...resourceUrls.svgReferences.map((url) => ({ url, discoveryMethod: "rendered-svg" })),
            ...resourceUrls.assets.map((url) => ({ url, discoveryMethod: "rendered-dom" })),
            ...resourceUrls.otherLinks.map((url) => ({ url, discoveryMethod: "rendered-link" })),
            ...resourceUrls.downloads.map((url) => ({ url, discoveryMethod: "rendered-download-link" })),
            ...resourceUrls.backgrounds.map((url) => ({ url, discoveryMethod: "computed-style" })),
            ...resourceUrls.inlineCss.flatMap((css) =>
              extractCssResourceReferences(css, resourceUrls.baseUrl)
                .map(({ url, originalReference }) => ({
                  url,
                  discoveryMethod: "inline-css",
                  originalReferences: [originalReference]
                }))
            ),
            ...extractCssomResourceReferences(cssom.rules, resourceUrls.baseUrl)
              .map(({ url, sourceStylesheets, originalReferences }) => ({
                url,
                discoveryMethod: "cssom",
                sourceStylesheets,
                originalReferences
              })),
            ...resourceUrls.resources.map(({ url, initiatorType }) => ({
              url,
              discoveryMethod: "performance-timing",
              browserMetadata: { initiatorType }
            })),
            ...[...observedResources.entries()].map(([url, browserMetadata]) => ({
              url,
              discoveryMethod: "browser-network",
              browserMetadata
            })),
            ...[...interactionUrls].map((url) => ({ url, discoveryMethod: "safe-interaction" }))
          ], resourceUrls.baseUrl);
          const eligibleDiscoveries = allDiscoveries.filter((discovery) => {
            const metadata = discovery.browserMetadata;
            return !isTransientChallengePlatformUrl(discovery.url) &&
              !isFrameworkTransportResource({
              url: discovery.url,
              resourceType: metadata?.resourceType,
              mimeType: metadata?.browserMimeType
            }) && !isOrdinaryHtmlDocumentResource({
              resourceType: metadata?.resourceType,
              mimeType: metadata?.browserMimeType,
              discoveryMethods: discovery.discoveryMethods
            }) && !isSamePageDocumentReference({
              url: discovery.url,
              pageUrl,
              discoveryMethods: discovery.discoveryMethods
            });
          });
          const discoveries = eligibleDiscoveries.slice(0, config.crawlerMaxAssetsPerPage);
          const assetDiscoveryLimitReached = eligibleDiscoveries.length > discoveries.length;
          if (pendingBrowserCaptures.size > 0) {
            await Promise.all([...pendingBrowserCaptures.values()]);
          }
          const downloaded = await this.downloadAssets(
            database,
            projectId,
            runId,
            pageKey,
            pageUrl,
            discoveries,
            capturedBrowserResponses
          );
          const screenshotName = `${runId}-${pageKey}.png`;
          const screenshotPath = path.join(config.artifactsPath, screenshotName);
          const domSnapshotName = `${runId}-${pageKey}.html`;
          const domSnapshotPath = path.join(config.artifactsPath, domSnapshotName);
          fs.writeFileSync(domSnapshotPath, html, "utf8");
          await page.screenshot({ path: screenshotPath, fullPage: false, timeout: config.crawlerTimeoutMs });

          database.addCrawledPage({
            runId,
            url: pageUrl,
            title: title || "(untitled)",
            statusCode: response?.status() ?? null,
            crawlError: null,
            inaccessibleStylesheets: cssom.inaccessible,
            discoveryLimitsReached: [
              ...readinessWarnings,
              ...(assetDiscoveryLimitReached || downloaded.limitReached ? ["asset-discovery-limit"] : []),
              ...(scrollResult.limitReached ? ["scroll-step-limit"] : []),
              ...(scrollResult.timeLimitReached ? ["scroll-time-limit"] : []),
              ...(interactionResult.limitReached ? ["interaction-limit"] : []),
              ...(interactionResult.timeLimitReached ? ["interaction-time-limit"] : []),
              ...(Date.now() - explorationStartedAt >= config.crawlerMaxExplorationMs ? ["exploration-time-limit"] : [])
            ],
            interactionDiscoveryRan: interactionResult.ran,
            interactionCount: interactionResult.count,
            depth: item.depth,
            htmlBytes: Buffer.byteLength(html),
            screenshotPath,
            domSnapshotPath,
            stylesheetUrls: resourceUrls.stylesheets,
            scriptUrls: resourceUrls.scripts,
            assetUrls: downloaded.assetUrls,
            extractedCss: [...resourceUrls.inlineCss, ...cssom.rules.map((rule) => rule.cssText)],
            downloadedAssets: downloaded.count,
            crawledAt: new Date().toISOString()
          });
          pagesCrawled++;
          database.updateCrawlRun(runId, { pagesCrawled });

          if (item.depth < maxDepth) {
            const links = extractHtmlPageLinks(html, pageUrl);
            for (const link of links.slice(0, 50)) {
              try {
                const candidate = await assertPublicHttpUrl(link);
                if (candidate.origin === origin) {
                  if (isSupportedAsset(identifyAsset(candidate.toString()).category)) continue;
                  queue.push({ url: this.normalizeUrl(candidate.toString()) ?? candidate.toString(), depth: item.depth + 1 });
                }
              } catch {
                // Ignore unsafe, malformed, and private-network destinations.
              }
            }
          }
        } catch (error) {
          const routeFailure = routeFailureMessages.get(normalized);
          const message = routeFailure
            ? pageFailureMessage(new Error(routeFailure))
            : pageFailureMessage(error);
          console.warn(`Failed to crawl page ${new URL(normalized).pathname}: ${message}`);
          database.addCrawledPage({
            runId,
            url: normalized,
            title: "(crawl failed)",
            statusCode: null,
            crawlError: message,
            inaccessibleStylesheets: [],
            discoveryLimitsReached: [],
            interactionDiscoveryRan: false,
            interactionCount: 0,
            depth: item.depth,
            htmlBytes: 0,
            screenshotPath: null,
            domSnapshotPath: null,
            stylesheetUrls: [],
            scriptUrls: [],
            assetUrls: [],
            extractedCss: [],
            downloadedAssets: 0,
            crawledAt: new Date().toISOString()
          });
        } finally {
          await page.close();
        }
      }

      await context.close();
      if (this.cancelled.has(runId)) {
        database.updateCrawlRun(runId, { status: "cancelled", completedAt: new Date().toISOString(), pagesCrawled });
      } else {
        database.updateCrawlRun(runId, { status: "completed", completedAt: new Date().toISOString(), pagesCrawled });
      }
      this.cancelled.delete(runId);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Crawl failed";
      database.updateCrawlRun(runId, { status: "failed", completedAt: new Date().toISOString(), error: message, pagesCrawled: 0 });
    } finally {
      if (browser) await browser.close();
      this.browser = null;
    }
  }

  private normalizeUrl(input: string): string | null {
    try {
      const url = new URL(input);
      url.hash = "";
      if (!["http:", "https:"].includes(url.protocol)) return null;
      return url.toString();
    } catch {
      return null;
    }
  }

  private async loadRobots(origin: URL): Promise<string[]> {
    try {
      const robotsUrl = new URL("/robots.txt", origin);
      const response = await this.fetchPublicResource(robotsUrl, AbortSignal.timeout(10_000));
      if (!response.ok) return [];
      const text = await response.text();
      let applies = false;
      const disallows: string[] = [];
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.split("#")[0].trim();
        const separator = line.indexOf(":");
        if (separator < 0) continue;
        const key = line.slice(0, separator).trim().toLowerCase();
        const value = line.slice(separator + 1).trim();
        if (key === "user-agent") {
          applies = value === "*";
        } else if (applies && key === "disallow" && value) {
          disallows.push(value);
        }
      }
      return disallows;
    } catch {
      return [];
    }
  }

  private isRobotsBlocked(pathname: string, disallows: string[]): boolean {
    return disallows.some((rule) => pathname.startsWith(rule));
  }

  private async waitForPageSettle(page: Page, options: CrawlReadinessOptions): Promise<string[]> {
    await this.waitForOptionalLoadState(page, "load", LOAD_STATE_TIMEOUT_MS);
    await this.waitForOptionalLoadState(page, "networkidle", LOAD_STATE_TIMEOUT_MS);
    const warnings: string[] = [];
    const selectors = await page.evaluate(({ readySelector, loadingSelector }) => {
      const selectorValidity = [readySelector, loadingSelector].map((selector) => {
        if (!selector) return true;
        try {
          document.querySelector(selector);
          return true;
        } catch {
          return false;
        }
      });
      const stateWindow = window as Window & {
        __scrawlerLastMutationAt?: number;
        __scrawlerReadinessObserver?: MutationObserver;
      };
      stateWindow.__scrawlerReadinessObserver?.disconnect();
      stateWindow.__scrawlerLastMutationAt = performance.now();
      if (document.documentElement) {
        const observer = new MutationObserver(() => {
          stateWindow.__scrawlerLastMutationAt = performance.now();
        });
        observer.observe(document.documentElement, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
          attributeFilter: ["class", "style", "hidden", "aria-busy"]
        });
        stateWindow.__scrawlerReadinessObserver = observer;
      }
      return {
        readySelectorValid: selectorValidity[0]!,
        loadingSelectorValid: selectorValidity[1]!
      };
    }, options);
    if (!selectors.readySelectorValid) warnings.push("ready-selector-invalid");
    if (!selectors.loadingSelectorValid) warnings.push("loading-selector-invalid");
    const readySelector = selectors.readySelectorValid ? options.readySelector : undefined;
    const loadingSelector = selectors.loadingSelectorValid ? options.loadingSelector : undefined;
    const timeout = options.waitMode === "patient" ? 45_000 : LOADER_SETTLE_TIMEOUT_MS;
    const stableForMs = options.waitMode === "patient" ? 2_000 : 1_000;
    try {
      await page.waitForFunction(({ readySelector: requiredSelector, loadingSelector: customLoadingSelector, stableFor }) => {
        const defaultLoadingSelectors = [
          "[id*='loader' i]",
          "[class*='loader' i]",
          "[id*='loading' i]",
          "[class*='loading' i]",
          "[role='status']",
          "[role='progressbar']"
        ];
        const stateWindow = window as Window & { __scrawlerLastMutationAt?: number };
        const loadingSelectors = customLoadingSelector
          ? [...defaultLoadingSelectors, customLoadingSelector]
          : defaultLoadingSelectors;
        const loadingVisible = loadingSelectors.some((selector) =>
          Array.from(document.querySelectorAll<HTMLElement>(selector)).some((element) => {
            if (element.getAttribute("role") === "status" && !/\b(loading|starting|preparing)\b/i.test(element.textContent ?? "")) {
              return false;
            }
            const style = window.getComputedStyle(element);
            const bounds = element.getBoundingClientRect();
            return style.display !== "none" && style.visibility !== "hidden" &&
              Number(style.opacity) > 0 && bounds.width > 0 && bounds.height > 0;
          })
        );
        const requiredContentVisible = !requiredSelector ||
          Array.from(document.querySelectorAll(requiredSelector)).some((element) => {
            const style = window.getComputedStyle(element);
            const bounds = element.getBoundingClientRect();
            return style.display !== "none" && style.visibility !== "hidden" &&
              Number(style.opacity) > 0 && bounds.width > 0 && bounds.height > 0;
          });
        const lastMutationAt = stateWindow.__scrawlerLastMutationAt ?? performance.now();
        return document.readyState !== "loading" && !loadingVisible && requiredContentVisible &&
          performance.now() - lastMutationAt >= stableFor;
      }, { readySelector, loadingSelector, stableFor: stableForMs }, { timeout });
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
      warnings.push("page-readiness-timeout");
      const blockers = await page.evaluate(({ readySelector: requiredSelector, loadingSelector: customLoadingSelector }) => {
        const defaultLoadingSelectors = [
          "[id*='loader' i]",
          "[class*='loader' i]",
          "[id*='loading' i]",
          "[class*='loading' i]",
          "[role='status']",
          "[role='progressbar']"
        ];
        const loadingSelectors = customLoadingSelector
          ? [...defaultLoadingSelectors, customLoadingSelector]
          : defaultLoadingSelectors;
        const loadingVisible = loadingSelectors.some((selector) =>
          Array.from(document.querySelectorAll<HTMLElement>(selector)).some((element) => {
            if (element.getAttribute("role") === "status" && !/\b(loading|starting|preparing)\b/i.test(element.textContent ?? "")) {
              return false;
            }
            const style = window.getComputedStyle(element);
            const bounds = element.getBoundingClientRect();
            return style.display !== "none" && style.visibility !== "hidden" &&
              Number(style.opacity) > 0 && bounds.width > 0 && bounds.height > 0;
          })
        );
        return {
          loadingVisible,
          readySelectorMissing: Boolean(requiredSelector) &&
            !Array.from(document.querySelectorAll(requiredSelector!)).some((element) => {
              const style = window.getComputedStyle(element);
              const bounds = element.getBoundingClientRect();
              return style.display !== "none" && style.visibility !== "hidden" &&
                Number(style.opacity) > 0 && bounds.width > 0 && bounds.height > 0;
            })
        };
      }, { readySelector, loadingSelector });
      if (blockers.loadingVisible) warnings.push("loading-indicator-still-visible");
      if (blockers.readySelectorMissing) warnings.push("ready-selector-not-found");
    } finally {
      await page.evaluate(() => {
        const stateWindow = window as Window & { __scrawlerReadinessObserver?: MutationObserver };
        stateWindow.__scrawlerReadinessObserver?.disconnect();
        delete stateWindow.__scrawlerReadinessObserver;
      });
    }
    return warnings;
  }

  private async waitForOptionalLoadState(page: Page, state: "load" | "networkidle", timeout: number): Promise<void> {
    try {
      await page.waitForLoadState(state, { timeout });
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
    }
  }

  private async scrollForLazyResources(page: Page): Promise<{
    steps: number;
    limitReached: boolean;
    timeLimitReached: boolean;
  }> {
    return page.evaluate(async ({ maxSteps, maxDurationMs }) => {
      const step = Math.max(window.innerHeight * 0.8, 400);
      const end = Math.min(document.documentElement.scrollHeight, step * maxSteps);
      const startedAt = performance.now();
      let position = 0;
      let steps = 0;
      let timeLimitReached = false;
      for (; position < end && steps < maxSteps; position += step, steps++) {
        if (performance.now() - startedAt >= maxDurationMs) {
          timeLimitReached = true;
          break;
        }
        window.scrollTo(0, position);
        await new Promise((resolve) => window.setTimeout(resolve, 150));
      }
      window.scrollTo(0, 0);
      return {
        steps,
        limitReached: document.documentElement.scrollHeight > step * maxSteps || position < end,
        timeLimitReached
      };
    }, {
      maxSteps: config.crawlerMaxScrollSteps,
      maxDurationMs: config.crawlerMaxExplorationMs
    });
  }

  private async exploreSafeInteractions(
    page: Page,
    pageUrl: string,
    explorationStartedAt: number,
    beginObservation: () => void
  ): Promise<{ ran: boolean; count: number; limitReached: boolean; timeLimitReached: boolean }> {
    if (!config.crawlerInteractionDiscovery) {
      return { ran: false, count: 0, limitReached: false, timeLimitReached: false };
    }
    const remainingOverallMs = config.crawlerMaxExplorationMs - (Date.now() - explorationStartedAt);
    if (remainingOverallMs <= 0) {
      return { ran: false, count: 0, limitReached: false, timeLimitReached: true };
    }

    beginObservation();
    const startedAt = Date.now();
    const budgetMs = Math.min(config.crawlerInteractionTimeoutMs, remainingOverallMs);
    const attempted = new Set<string>();
    let count = 0;
    let limitReached = false;
    while (count < config.crawlerMaxInteractionsPerPage && Date.now() - startedAt < budgetMs) {
      const candidates = await page.locator("button,[role=button],[role=tab],summary").evaluateAll((elements) =>
        elements.map((element, index) => {
          const tagName = element.tagName.toLowerCase();
          const role = element.getAttribute("role") ?? "";
          const controls = element.getAttribute("aria-controls") ?? "";
          const label = (element.getAttribute("aria-label") || element.textContent || element.getAttribute("title") || "")
            .replace(/\s+/g, " ").trim().slice(0, 120);
          return {
            index,
            tagName,
            role,
            label,
            hasControlTarget: Boolean(controls || element.hasAttribute("aria-expanded")),
            insideForm: Boolean(element.closest("form")),
            disabled: element.hasAttribute("disabled") || element.getAttribute("aria-disabled") === "true",
            key: `${tagName}|${role}|${label}|${controls}`
          };
        })
      );
      const candidate = candidates.find((item) =>
        !attempted.has(item.key) && isSafeInteractionCandidate(item)
      );
      if (!candidate) break;
      attempted.add(candidate.key);
      const remainingMs = budgetMs - (Date.now() - startedAt);
      if (remainingMs <= 0) break;
      try {
        await page.locator("button,[role=button],[role=tab],summary").nth(candidate.index)
          .click({ timeout: Math.min(remainingMs, 1000) });
        count++;
        await page.waitForTimeout(Math.min(150, remainingMs));
        if (page.url() !== pageUrl) {
          const navigatedTo = new URL(page.url());
          if (navigatedTo.origin !== new URL(pageUrl).origin) {
            throw new Error("INTERACTION_CROSS_ORIGIN_NAVIGATION_BLOCKED");
          }
          await page.goto(pageUrl, { waitUntil: "commit", timeout: config.crawlerTimeoutMs });
          break;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "INTERACTION_FAILED";
        console.warn(`Safe interaction was not completed on ${new URL(pageUrl).pathname}: ${message.slice(0, 180)}`);
      }
    }

    if (count >= config.crawlerMaxInteractionsPerPage) {
      const remainingCandidates = await page.locator("button,[role=button],[role=tab],summary").evaluateAll((elements) =>
        elements.map((element) => {
          const candidate = {
            tagName: element.tagName.toLowerCase(),
            role: element.getAttribute("role") ?? "",
            label: (element.getAttribute("aria-label") || element.textContent || element.getAttribute("title") || "")
              .replace(/\s+/g, " ").trim().slice(0, 120),
            hasControlTarget: Boolean(element.getAttribute("aria-controls") || element.hasAttribute("aria-expanded")),
            insideForm: Boolean(element.closest("form")),
            disabled: element.hasAttribute("disabled") || element.getAttribute("aria-disabled") === "true",
            key: `${element.tagName.toLowerCase()}|${element.getAttribute("role") ?? ""}|${(element.getAttribute("aria-label") || element.textContent || element.getAttribute("title") || "")
              .replace(/\s+/g, " ").trim().slice(0, 120)}|${element.getAttribute("aria-controls") ?? ""}`
          };
          return candidate;
        })
      );
      limitReached = remainingCandidates.some((item) =>
        !attempted.has(item.key) && isSafeInteractionCandidate(item)
      );
    }
    return {
      ran: true,
      count,
      limitReached,
      timeLimitReached: Date.now() - startedAt >= budgetMs
    };
  }

  private async fetchPublicResource(input: URL, signal: AbortSignal, headers?: HeadersInit): Promise<Response> {
    return fetchPublicHttpWithRedirects(input, {
      headers,
      signal: AbortSignal.any([signal, AbortSignal.timeout(config.crawlerResourceTimeoutMs)])
    });
  }

  private async loadSitemapUrls(origin: URL): Promise<string[]> {
    try {
      const candidates = [new URL("/sitemap.xml", origin)];
      const robotsResponse = await this.fetchPublicResource(new URL("/robots.txt", origin), AbortSignal.timeout(10_000));
      const robotsText = robotsResponse.ok ? await robotsResponse.text() : "";
      for (const line of robotsText.split(/\r?\n/)) {
        const match = /^sitemap:\s*(.+)$/i.exec(line.trim());
        if (match?.[1]) candidates.push(new URL(match[1]));
      }
      const urls = new Set<string>();
      for (const sitemapUrl of candidates) {
        const response = await this.fetchPublicResource(sitemapUrl, AbortSignal.timeout(10_000));
        if (!response.ok) continue;
        const text = await response.text();
        for (const match of text.matchAll(/<loc>([^<]+)<\/loc>/gi)) {
          const candidate = new URL(match[1].trim());
          await assertPublicHttpUrl(candidate.toString());
          if (candidate.origin === origin.origin) urls.add(candidate.toString());
        }
      }
      return [...urls];
    } catch {
      return [];
    }
  }

  private async downloadAssets(
    database: Database,
    projectId: string,
    runId: string,
    pageKey: string,
    sourcePage: string,
    assetDiscoveries: ResourceDiscovery[],
    capturedBrowserResponses: Map<string, CapturedBrowserResponse> = new Map()
  ): Promise<{ count: number; assetUrls: string[]; limitReached: boolean }> {
    const assetDirectory = path.join(config.artifactsPath, `${runId}-assets`, pageKey);
    fs.mkdirSync(assetDirectory, { recursive: true });
    let count = 0;
    let downloadedBytes = database.getCrawlAssetReport(runId).totalDownloadedBytes;
    const seen = new Set<string>();
    const queue = [...assetDiscoveries];
    let cursor = 0;
    let limitReached = false;
    const enqueueTextReferences = (body: string, category: CrawlAsset["category"], mimeType: string | null, baseUrl: string) => {
      const extension = path.extname(new URL(baseUrl).pathname).slice(1).toLowerCase();
      const isTextResource = category === "stylesheet" || category === "script" ||
        category === "data" && extension !== "lottie" ||
        category === "image" && mimeType === "image/svg+xml" ||
        ["m3u8", "mpd"].includes(extension);
      if (!isTextResource || Buffer.byteLength(body) > MAX_INLINE_TEXT_ASSET_BYTES) return;
      const nestedMethod = category === "stylesheet"
        ? "css-reference"
        : category === "script" ? "javascript-reference" : "embedded-resource-reference";
      const references = category === "stylesheet"
        ? extractCssResourceReferences(body, baseUrl)
        : extractResourceReferences(body, mimeType ?? "", baseUrl)
          .map((url) => ({ url, originalReference: url }));
      const availableSlots = Math.max(0, config.crawlerMaxAssetsPerPage - seen.size - queue.length);
      for (const reference of references.slice(0, availableSlots)) {
        queue.push({
          url: reference.url,
          discoveryMethods: [nestedMethod],
          sourceStylesheets: category === "stylesheet" ? [baseUrl] : [],
          originalReferences: [reference.originalReference]
        });
      }
      if (references.length > availableSlots) limitReached = true;
    };
    while (cursor < queue.length && seen.size < config.crawlerMaxAssetsPerPage) {
      const discovery = queue[cursor++]!;
      if (isTransientChallengePlatformUrl(discovery.url)) continue;
      const normalizedUrl = normalizeAssetUrl(discovery.url);
      if (!normalizedUrl) continue;
      const url = new URL(normalizedUrl);
      const initialMetadata = identifyAsset(normalizedUrl);
      let asset = database.registerCrawlAsset({
        projectId,
        runId,
        url: normalizedUrl,
        canonicalUrl: normalizedUrl,
        category: initialMetadata.category,
        filename: initialMetadata.filename,
        extension: initialMetadata.extension,
        sourcePage,
        discoveryMethod: discovery.discoveryMethods[0] ?? "unknown",
        sourceStylesheets: discovery.sourceStylesheets,
        originalReferences: discovery.originalReferences
      });
      asset = database.updateCrawlAsset(asset.id, {
        discoveryMethods: [...new Set([...asset.discoveryMethods, ...discovery.discoveryMethods])],
        ...(discovery.browserMetadata ?? {})
      }) ?? asset;
      if (seen.has(normalizedUrl)) continue;
      seen.add(normalizedUrl);
      if (isCloudflareRumTelemetryUrl(normalizedUrl)) {
        database.updateCrawlAsset(asset.id, {
          finalUrl: null,
          mimeType: null,
          httpStatus: null,
          downloadStatus: "skipped",
          errorMessage: "NON_ASSET_TELEMETRY"
        });
        continue;
      }
      const filePath = crawlAssetPath(config.artifactsPath, runId, pageKey, normalizedUrl);
      if (asset.downloadStatus === "downloaded" && asset.storagePath) {
        const existingPath = path.resolve(config.artifactsPath, ...asset.storagePath.split("/"));
        const artifactRoot = path.resolve(config.artifactsPath);
        if (existingPath.startsWith(`${artifactRoot}${path.sep}`) && fs.existsSync(existingPath)) {
          if (existingPath !== filePath) fs.copyFileSync(existingPath, filePath);
          database.updateCrawlAsset(asset.id, { captureSource: "existing" });
          count++;
          continue;
        }
        asset = database.updateCrawlAsset(asset.id, {
          downloadStatus: "pending",
          storagePath: null,
          errorMessage: "ASSET_FILE_MISSING"
        }) ?? asset;
      }
      if (asset.downloadStatus !== "pending") continue;

      const allowedBytes = Math.min(config.crawlerMaxAssetBytes, config.crawlerMaxTotalAssetBytes - downloadedBytes);
      if (allowedBytes <= 0) {
        database.updateCrawlAsset(asset.id, {
          downloadStatus: "skipped",
          errorMessage: "CRAWL_ASSET_BYTE_LIMIT_REACHED"
        });
        continue;
      }

      const captured = capturedBrowserResponses.get(normalizedUrl);
      if (captured) {
        const finalUrl = normalizeAssetUrl(captured.finalUrl) ?? normalizedUrl;
        const contentType = captured.mimeType;
        const metadata = identifyAssetResponse(finalUrl, contentType, captured.status);
        asset = database.updateCrawlAsset(asset.id, {
          finalUrl,
          filename: metadata.filename,
          extension: metadata.extension,
          category: metadata.category,
          mimeType: metadata.mimeType,
          httpStatus: captured.status,
          contentEncoding: captured.contentEncoding,
          captureSource: "browser",
          browserStatus: captured.status,
          browserMimeType: captured.mimeType,
          browserContentLength: captured.contentLength,
          lastAttemptedAt: new Date().toISOString()
        }) ?? asset;
        const htmlResponse = metadata.mimeType === "text/html" || metadata.mimeType === "application/xhtml+xml";
        if (htmlResponse || !isSupportedAsset(metadata.category)) {
          database.updateCrawlAsset(asset.id, {
            downloadStatus: "skipped",
            errorMessage: htmlResponse ? "NON_ASSET_HTML_RESPONSE" : "UNSUPPORTED_RESOURCE_TYPE"
          });
          continue;
        }
        if (captured.bytes.length > allowedBytes) {
          database.updateCrawlAsset(asset.id, {
            downloadStatus: "skipped",
            errorMessage: captured.bytes.length > config.crawlerMaxAssetBytes
              ? "ASSET_FILE_SIZE_LIMIT_EXCEEDED"
              : "CRAWL_ASSET_BYTE_LIMIT_REACHED"
          });
          continue;
        }
        const temporaryPath = `${filePath}.${randomUUID()}.part`;
        try {
          fs.writeFileSync(temporaryPath, captured.bytes, { flag: "wx" });
          const head = Buffer.from(captured.bytes.subarray(0, Math.min(captured.bytes.length, 256 * 1024)));
          const invalidContent = validateAssetContent(head, metadata.category, metadata.mimeType, metadata.extension);
          if (invalidContent) {
            fs.rmSync(temporaryPath, { force: true });
            database.updateCrawlAsset(asset.id, {
              downloadStatus: "failed",
              errorMessage: invalidContent
            });
            continue;
          }
          fs.renameSync(temporaryPath, filePath);
          const dimensions = extractImageDimensions(head, metadata.mimeType, metadata.extension);
          const sha256 = createHash("sha256").update(captured.bytes).digest("hex");
          const duplicate = database.getCrawlAssetBySha256(runId, sha256);
          const storagePath = path.relative(config.artifactsPath, filePath).split(path.sep).join("/");
          database.updateCrawlAsset(asset.id, {
            sizeBytes: captured.bytes.length,
            width: dimensions?.width ?? null,
            height: dimensions?.height ?? null,
            downloadStatus: "downloaded",
            downloadedAt: new Date().toISOString(),
            captureSource: "browser",
            storagePath,
            sha256,
            duplicateOfId: duplicate?.id ?? null,
            retryCount: 0,
            errorMessage: null
          });
          downloadedBytes += captured.bytes.length;
          count++;
          enqueueTextReferences(
            Buffer.from(captured.bytes).toString("utf8"),
            metadata.category,
            metadata.mimeType,
            finalUrl
          );
          continue;
        } catch (error) {
          fs.rmSync(temporaryPath, { force: true });
          const message = error instanceof Error ? error.message : "ASSET_CAPTURE_FAILED";
          database.updateCrawlAsset(asset.id, {
            downloadStatus: "failed",
            errorMessage: message.slice(0, 500)
          });
          continue;
        }
      }

      const browserStatus = asset.browserStatus;
      if (browserStatus !== null && browserStatus !== undefined &&
        (browserStatus === 401 || browserStatus === 403 || browserStatus === 404 ||
          browserStatus === 406 || (browserStatus >= 400 && browserStatus < 408))) {
        const failure = classifyAssetHttpFailure(browserStatus);
        database.updateCrawlAsset(asset.id, {
          httpStatus: browserStatus,
          mimeType: asset.browserMimeType,
          downloadStatus: browserStatus === 406 ? "failed" : failure.downloadStatus,
          errorMessage: browserStatus === 406 ? "HTTP_406" : failure.errorMessage
        });
        continue;
      }

      let terminalStatus: "failed" | "skipped" | "blocked" = "failed";
      let terminalMessage = "ASSET_DOWNLOAD_FAILED";
      let success = false;
      const temporaryPath = `${filePath}.${randomUUID()}.part`;
      for (let attempt = 0; attempt <= config.crawlerAssetRetries; attempt++) {
        if (this.cancelled.has(runId)) {
          terminalStatus = "skipped";
          terminalMessage = "CRAWL_CANCELLED";
          break;
        }
        let bytesReceived = 0;
        let hash: ReturnType<typeof createHash> | null = null;
        let renamedFile = false;
        const controller = new AbortController();
        this.assetAbortControllers.set(runId, controller);
        database.updateCrawlAsset(asset.id, {
          lastAttemptedAt: new Date().toISOString(),
          retryCount: attempt,
          downloadStatus: "pending",
          downloadedAt: null,
          errorMessage: null
        });
        try {
          const response = await this.fetchPublicResource(
            url,
            controller.signal,
            createAssetRequestHeaders(discovery.browserMetadata?.referrerUrl ?? sourcePage)
          );
          const finalUrl = normalizeAssetUrl(response.url || normalizedUrl) ?? normalizedUrl;
          const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase() || null;
          const metadata = identifyAssetResponse(finalUrl, contentType, response.status);
          asset = database.updateCrawlAsset(asset.id, {
            finalUrl,
            filename: metadata.filename,
            extension: metadata.extension,
            category: metadata.category,
            mimeType: metadata.mimeType,
            httpStatus: response.status,
            contentEncoding: response.headers.get("content-encoding")
          }) ?? asset;
          if (!response.ok) {
            await response.body?.cancel();
            const failure = classifyAssetHttpFailure(response.status);
            terminalStatus = failure.downloadStatus;
            terminalMessage = failure.errorMessage;
            if (attempt < config.crawlerAssetRetries && (response.status === 408 || response.status === 429 || response.status >= 500)) {
              await new Promise((resolve) => setTimeout(resolve, getPublicHttpRetryDelay(response, attempt)));
              continue;
            }
            break;
          }
          if (response.status === 206) {
            await response.body?.cancel();
            terminalStatus = "failed";
            terminalMessage = "PARTIAL_ASSET_RESPONSE";
            break;
          }
          const htmlResponse = metadata.mimeType === "text/html" || metadata.mimeType === "application/xhtml+xml";
          if (htmlResponse || !isSupportedAsset(metadata.category)) {
            await response.body?.cancel();
            terminalStatus = "skipped";
            terminalMessage = htmlResponse
              ? "NON_ASSET_HTML_RESPONSE"
              : "UNSUPPORTED_RESOURCE_TYPE";
            database.updateCrawlAsset(asset.id, {
              mimeType: metadata.mimeType,
              errorMessage: terminalMessage,
              downloadStatus: terminalStatus
            });
            break;
          }
          if (!response.body) {
            terminalStatus = "failed";
            terminalMessage = "EMPTY_ASSET_RESPONSE";
            break;
          }

          const contentLength = Number(response.headers.get("content-length"));
          if (Number.isFinite(contentLength) && contentLength > allowedBytes) {
            await response.body.cancel();
            terminalStatus = "skipped";
            terminalMessage = contentLength > config.crawlerMaxAssetBytes
              ? "ASSET_FILE_SIZE_LIMIT_EXCEEDED"
              : "CRAWL_ASSET_BYTE_LIMIT_REACHED";
            database.updateCrawlAsset(asset.id, {
              finalUrl,
              mimeType: metadata.mimeType,
              httpStatus: response.status,
              contentEncoding: response.headers.get("content-encoding"),
              downloadStatus: terminalStatus,
              errorMessage: terminalMessage
            });
            break;
          }

          hash = createHash("sha256");
          const limiter = createAssetByteLimitTransform(allowedBytes, (chunk) => {
            hash!.update(chunk);
            bytesReceived += chunk.length;
          });
          await pipeline(Readable.from(response.body), limiter, fs.createWriteStream(temporaryPath, { flags: "wx" }));
          if (bytesReceived === 0) {
            fs.rmSync(temporaryPath, { force: true });
            terminalStatus = "failed";
            terminalMessage = "EMPTY_ASSET_RESPONSE";
            break;
          }

          const contentLengthHeader = response.headers.get("content-length");
          const declaredLength = contentLengthHeader === null ? Number.NaN : Number(contentLengthHeader);
          if (Number.isSafeInteger(declaredLength) && declaredLength >= 0 && declaredLength !== bytesReceived) {
            fs.rmSync(temporaryPath, { force: true });
            terminalStatus = "failed";
            terminalMessage = "INCOMPLETE_ASSET_RESPONSE";
            if (attempt < config.crawlerAssetRetries) {
              await new Promise((resolve) => setTimeout(resolve, getPublicHttpRetryDelay(response, attempt)));
              continue;
            }
            break;
          }

          const head = Buffer.alloc(Math.min(bytesReceived, 256 * 1024));
          const fd = fs.openSync(temporaryPath, "r");
          try {
            fs.readSync(fd, head, 0, head.length, 0);
          } finally {
            fs.closeSync(fd);
          }
          const invalidContent = validateAssetContent(head, metadata.category, metadata.mimeType, metadata.extension);
          if (invalidContent) {
            fs.rmSync(temporaryPath, { force: true });
            terminalStatus = "failed";
            terminalMessage = invalidContent;
            break;
          }
          const dimensions = extractImageDimensions(head, metadata.mimeType, metadata.extension);
          fs.renameSync(temporaryPath, filePath);
          renamedFile = true;
          const storagePath = path.relative(config.artifactsPath, filePath).split(path.sep).join("/");
          const sha256 = hash.digest("hex");
          const duplicate = database.getCrawlAssetBySha256(runId, sha256);
          database.updateCrawlAsset(asset.id, {
            finalUrl,
            filename: metadata.filename,
            extension: metadata.extension,
            category: metadata.category,
            mimeType: metadata.mimeType,
            httpStatus: response.status,
            contentEncoding: response.headers.get("content-encoding"),
            sizeBytes: bytesReceived,
            width: dimensions?.width ?? null,
            height: dimensions?.height ?? null,
            downloadStatus: "downloaded",
            downloadedAt: new Date().toISOString(),
            captureSource: "direct",
            storagePath,
            sha256,
            duplicateOfId: duplicate?.id ?? null,
            errorMessage: null
          });
          downloadedBytes += bytesReceived;
          count++;
          success = true;

          enqueueTextReferences(fs.readFileSync(filePath, "utf8"), metadata.category, metadata.mimeType, finalUrl);
          break;
        } catch (error) {
          if (fs.existsSync(temporaryPath)) fs.rmSync(temporaryPath, { force: true });
          if (renamedFile && fs.existsSync(filePath)) {
            fs.rmSync(filePath, { force: true });
          }
          const message = error instanceof Error ? error.message : "ASSET_DOWNLOAD_FAILED";
          terminalStatus = this.cancelled.has(runId) ? "skipped"
            : /PRIVATE_NETWORK|INVALID_PROTOCOL|CREDENTIAL_URL|HOST_NOT_RESOLVED/.test(message) ? "blocked"
              : /ASSET_SIZE_LIMIT/.test(message) ? "skipped" : "failed";
          terminalMessage = this.cancelled.has(runId) ? "CRAWL_CANCELLED"
            : /ASSET_SIZE_LIMIT/.test(message) ? "ASSET_SIZE_LIMIT_EXCEEDED" : message.slice(0, 500);
          if (terminalStatus === "failed" && attempt < config.crawlerAssetRetries) {
            await new Promise((resolve) => setTimeout(resolve, getPublicHttpRetryDelay(null, attempt)));
            continue;
          }
          break;
        } finally {
          if (this.assetAbortControllers.get(runId) === controller) this.assetAbortControllers.delete(runId);
        }
      }
      if (!success) {
        database.updateCrawlAsset(asset.id, {
          downloadStatus: terminalStatus,
          downloadedAt: null,
          errorMessage: terminalMessage
        });
        if (terminalStatus === "failed" || terminalStatus === "blocked") {
          console.warn(`Failed to capture crawl asset ${url.origin}${url.pathname}: ${terminalMessage}`);
        }
      }
      if (this.cancelled.has(runId)) break;
    }
    if (!this.cancelled.has(runId) && seen.size >= config.crawlerMaxAssetsPerPage && cursor < queue.length) {
      limitReached = true;
    }
    return { count, assetUrls: [...seen], limitReached };
  }
}
