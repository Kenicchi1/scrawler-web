import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { strToU8, Zip, ZipPassThrough } from "fflate";
import { init as initializeModuleLexer, parse as parseModule } from "es-module-lexer";
import { defaultTreeAdapter, html as parse5Html, parse, serialize, type DefaultTreeAdapterMap } from "parse5";
import type { CrawlAsset, CrawlAssetReport, CrawledPage, CrawlRun } from "@extractor/shared";
import { findUniqueAssetFallbacks, identifyAsset } from "./asset-intelligence.js";

const MAX_TEXT_REWRITE_BYTES = 50 * 1024 * 1024;
const MAX_PORTABLE_ARCHIVE_PATH_BYTES = 180;
const MAX_PORTABLE_ARCHIVE_SEGMENT_BYTES = 128;

export function crawlPageKey(url: string): string {
  return createHash("sha256").update(url).digest("hex").slice(0, 20);
}

export function crawlAssetPath(artifactsPath: string, runId: string, pageKey: string, url: string): string {
  let extension = path.extname(new URL(url).pathname).replace(/[^a-z0-9.]/gi, "").toLowerCase();
  if (!extension || extension.length > 12) extension = ".asset";
  const hash = createHash("sha256").update(url).digest("hex");
  return path.join(artifactsPath, `${runId}-assets`, pageKey, `${hash}${extension}`);
}

export function crawlSourcePath(artifactsPath: string, runId: string, pageKey: string): string {
  return path.join(artifactsPath, `${runId}-${pageKey}-source.html`);
}

function safeSegment(value: string): string {
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    // Keep malformed path segments as their encoded form.
  }
  const safe = decoded
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/g, "");
  if (!safe || safe === "." || safe === "..") return "_";
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(safe) ? `_${safe}` : safe;
}

function appendQueryHash(filename: string, search: string): string {
  if (!search) return filename;
  const suffix = createHash("sha256").update(search).digest("hex").slice(0, 8);
  const extension = path.posix.extname(filename);
  return extension
    ? `${filename.slice(0, -extension.length)}-${suffix}${extension}`
    : `${filename}-${suffix}`;
}

function isPortableArchivePath(archivePath: string): boolean {
  return Buffer.byteLength(archivePath) <= MAX_PORTABLE_ARCHIVE_PATH_BYTES &&
    archivePath.split("/").every((segment) => Buffer.byteLength(segment) <= MAX_PORTABLE_ARCHIVE_SEGMENT_BYTES);
}

function urlArchivePath(input: string, root: string, page: boolean): string {
  const url = new URL(input);
  const segments = url.pathname.split("/").filter(Boolean).map(safeSegment);
  if (page) {
    const last = segments[segments.length - 1] ?? "";
    if (!last || url.pathname.endsWith("/") || !path.posix.extname(last)) {
      segments.push("index.html");
    } else if (!/\.html?$/i.test(last)) {
      segments[segments.length - 1] = `${last}.html`;
    }
  } else if (segments.length === 0 || url.pathname.endsWith("/")) {
    segments.push("index.asset");
  }
  const finalName = appendQueryHash(segments[segments.length - 1], url.search);
  segments[segments.length - 1] = finalName;
  const archivePath = [root, segments.join("/")].filter(Boolean).join("/");
  if (isPortableArchivePath(archivePath)) return archivePath;

  const extension = page
    ? ".html"
    : path.posix.extname(url.pathname).toLowerCase().replace(/[^a-z0-9.]/g, "").slice(0, 12) || ".asset";
  const fallbackRoot = page ? "_long-pages" : root;
  const hash = createHash("sha256").update(url.toString()).digest("hex");
  return [fallbackRoot, `${hash}${extension}`].filter(Boolean).join("/");
}

function pageArchivePath(url: string): string {
  return urlArchivePath(url, "", true);
}

function runtimeAssetAliasPath(input: string, javascriptAsset = false): string {
  const url = new URL(input);
  if (javascriptAsset && !path.posix.extname(url.pathname)) url.pathname += ".js";
  const segments = url.pathname.split("/").filter(Boolean).map(safeSegment);
  if (segments.length === 0 || url.pathname.endsWith("/")) segments.push("index.asset");
  return segments.join("/");
}

function isNextImageOptimizerUrl(input: string): boolean {
  try {
    const url = new URL(input);
    return url.pathname === "/_next/image" && url.searchParams.has("url");
  } catch {
    return false;
  }
}

function isJavaScriptMimeType(mimeType: string | null | undefined): boolean {
  const mime = mimeType?.split(";")[0]?.trim().toLowerCase();
  return Boolean(mime && [
    "text/javascript",
    "application/javascript",
    "application/x-javascript",
    "text/ecmascript",
    "application/ecmascript"
  ].includes(mime));
}

function archiveMimeType(archivePath: string): string {
  const extension = path.posix.extname(archivePath).toLowerCase();
  const mimeTypes: Record<string, string> = {
    ".avif": "image/avif",
    ".css": "text/css",
    ".gif": "image/gif",
    ".html": "text/html",
    ".ico": "image/vnd.microsoft.icon",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".js": "text/javascript",
    ".json": "application/json",
    ".mjs": "text/javascript",
    ".mp3": "audio/mpeg",
    ".mp4": "video/mp4",
    ".otf": "font/otf",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".wasm": "application/wasm",
    ".webmanifest": "application/manifest+json",
    ".webp": "image/webp",
    ".webm": "video/webm",
    ".woff": "font/woff",
    ".woff2": "font/woff2"
  };
  return mimeTypes[extension] ?? "application/octet-stream";
}

function mimeTypeMatches(expected: string, actual: string): boolean {
  const expectedMime = expected.split(";")[0]!.trim().toLowerCase();
  const actualMime = actual.split(";")[0]!.trim().toLowerCase();
  if (isJavaScriptMimeType(expectedMime)) return isJavaScriptMimeType(actualMime);
  if (expectedMime === "application/manifest+json") {
    return actualMime === "application/manifest+json" || actualMime === "application/json";
  }
  return expectedMime === actualMime;
}

function isManifestAsset(url: string, mimeType?: string | null): boolean {
  return path.posix.extname(new URL(url).pathname).toLowerCase() === ".webmanifest" ||
    mimeType?.split(";")[0]?.trim().toLowerCase() === "application/manifest+json";
}

function needsRootAssetAlias(asset: CrawlAsset | undefined, url: string): boolean {
  if (isNextImageOptimizerUrl(url)) return false;
  const category = asset?.category ?? identifyAsset(url).category;
  return category !== "data" || isManifestAsset(url, asset?.mimeType ?? asset?.browserMimeType);
}

function nextImageExtension(mimeType: string | null | undefined): string | null {
  const mime = mimeType?.split(";")[0]?.trim().toLowerCase();
  const extensions: Record<string, string> = {
    "image/avif": ".avif",
    "image/gif": ".gif",
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/svg+xml": ".svg",
    "image/webp": ".webp"
  };
  return mime ? extensions[mime] ?? null : null;
}

function archiveAssetPath(url: string, javascriptAsset: boolean, mimeType?: string | null): string {
  const parsed = new URL(url);
  if (javascriptAsset && !path.posix.extname(parsed.pathname)) {
    parsed.pathname += ".js";
  } else if (isNextImageOptimizerUrl(url) && !path.posix.extname(parsed.pathname)) {
    parsed.pathname += nextImageExtension(mimeType) ?? ".asset";
  }
  const host = safeSegment(parsed.host);
  const boundedHost = Buffer.byteLength(host) <= 64
    ? host
    : `${host.slice(0, 40)}-${createHash("sha256").update(host).digest("hex").slice(0, 16)}`;
  return urlArchivePath(parsed.toString(), `assets/${boundedHost}`, false);
}

export function crawlPageArchivePath(url: string): string {
  return pageArchivePath(url);
}

export function crawlAssetArchivePath(url: string, mimeType?: string | null): string {
  return archiveAssetPath(url, false, mimeType);
}

function normalizedUrl(input: string, baseUrl: string): string | null {
  try {
    const url = new URL(input, baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function safeArtifactPath(artifactsPath: string, filePath: string | null): string | null {
  if (!filePath) return null;
  const root = path.resolve(artifactsPath);
  const resolved = path.resolve(filePath);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) return null;
  return resolved;
}

type ArchiveEntry = { filePath: string } | { data: Uint8Array };
type ArchivedAsset = Pick<CrawlAsset,
  "id" | "url" | "canonicalUrl" | "finalUrl" | "filename" | "extension" | "category" | "mimeType" |
  "httpStatus" | "contentEncoding" | "requestMethod" | "resourceType" | "initiatorType" |
  "browserStatus" | "browserMimeType" | "browserContentLength" | "captureSource" | "sizeBytes" | "width" | "height" |
  "sourcePages" | "sourceStylesheets" | "originalReferences" | "discoveryMethods" | "referenceCount" | "discoveredAt" | "lastAttemptedAt" |
  "retryCount" | "downloadStatus" | "sha256" | "duplicateOfId" | "errorMessage"
> & {
  path: string | null;
  available: boolean;
  fallback: { assetId: string; url: string; path: string } | null;
};

function addFile(files: Map<string, ArchiveEntry>, archivePath: string, filePath: string | null): boolean {
  if (!filePath || !fs.existsSync(filePath) || !fs.lstatSync(filePath).isFile()) return false;
  files.set(archivePath, { filePath });
  return true;
}

function findArchivePathConflict(paths: Iterable<string>, candidatePath: string): string | null {
  for (const existingPath of paths) {
    if (existingPath === candidatePath ||
      existingPath.startsWith(`${candidatePath}/`) ||
      candidatePath.startsWith(`${existingPath}/`)) return existingPath;
  }
  return null;
}

function createZipStream(files: Map<string, ArchiveEntry>): Readable {
  const output = new PassThrough();
  let drainPromise: Promise<void> | null = null;
  const zip = new Zip((error, chunk, final) => {
    if (output.destroyed) return;
    if (error) {
      output.destroy(error);
      return;
    }
    if (chunk?.length && !output.write(Buffer.from(chunk))) {
      const currentDrain = once(output, "drain").then(() => undefined);
      drainPromise = drainPromise
        ? Promise.all([drainPromise, currentDrain]).then(() => undefined)
        : currentDrain;
    }
    if (final) output.end();
  });
  const waitForDrain = async () => {
    if (drainPromise) {
      const current = drainPromise;
      drainPromise = null;
      await Promise.race([
        current,
        once(output, "close").then(() => {
          throw new Error("ARCHIVE_STREAM_CLOSED");
        })
      ]);
    }
  };
  void (async () => {
    for (const [filename, entry] of files) {
      if (output.destroyed) return;
      const zipFile = new ZipPassThrough(filename);
      zip.add(zipFile);
      if ("data" in entry) {
        zipFile.push(entry.data, true);
        await waitForDrain();
        continue;
      }
      for await (const chunk of fs.createReadStream(entry.filePath)) {
        zipFile.push(chunk);
        await waitForDrain();
        if (output.destroyed) return;
      }
      zipFile.push(new Uint8Array(), true);
      await waitForDrain();
    }
    zip.end();
  })().catch((error: unknown) => output.destroy(error instanceof Error ? error : new Error(String(error))));
  return output;
}

function relativeArchivePath(fromPath: string, toPath: string): string {
  const relative = path.posix.relative(path.posix.dirname(fromPath), toPath);
  return relative.startsWith(".") ? relative : `./${relative}`;
}

function isUnavailableAssetReference(
  reference: string,
  baseUrl: string,
  assetPaths: Map<string, string>,
  unavailableAssetUrls: Set<string>
): boolean {
  const resolved = normalizedUrl(reference.trim(), baseUrl);
  return Boolean(resolved && unavailableAssetUrls.has(resolved) && !assetPaths.has(resolved));
}

function encodeArchivePath(archivePath: string): string {
  return archivePath.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

function rewriteReference(
  reference: string,
  baseUrl: string,
  fromPath: string,
  pagePaths: Map<string, string>,
  assetPaths: Map<string, string>,
  preservedAssetUrls: Set<string> = new Set()
): string {
  const resolved = normalizedUrl(reference.trim(), baseUrl);
  if (!resolved) return reference;
  if (preservedAssetUrls.has(resolved)) return reference;
  const target = pagePaths.get(resolved) ?? assetPaths.get(resolved);
  if (!target) return reference;
  const fragment = (() => {
    try {
      return new URL(reference, baseUrl).hash;
    } catch {
      return "";
    }
  })();
  if (target.startsWith("/")) return `${target}${fragment}`;
  return `${encodeArchivePath(relativeArchivePath(fromPath, target))}${fragment}`;
}

function rewriteKnownAssetPaths(
  source: string,
  baseUrl: string,
  assetPaths: Map<string, string>,
  includeRelativeReferences = false,
  excludedRanges: Array<{ start: number; end: number }> = [],
  preservedAssetUrls: Set<string> = new Set()
): string {
  const base = new URL(baseUrl);
  const replacements = new Map<string, string>();
  for (const [assetUrl] of assetPaths) {
    if (preservedAssetUrls.has(assetUrl)) continue;
    const parsed = new URL(assetUrl);
    const references = parsed.origin === base.origin
      ? [`${parsed.pathname}${parsed.search}`, parsed.toString()]
      : [parsed.toString()];
    if (includeRelativeReferences && parsed.origin === base.origin) {
      const relativePath = path.posix.relative(path.posix.dirname(base.pathname), parsed.pathname);
      if (relativePath) {
        references.push(`${relativePath}${parsed.search}`, `./${relativePath}${parsed.search}`);
      }
      references.push(`${parsed.pathname.replace(/^\/+/, "")}${parsed.search}`);
    }
    for (const reference of references) {
      const target = assetPaths.get(assetUrl)!;
      const barePathReference = includeRelativeReferences &&
        parsed.origin === base.origin &&
        reference === `${parsed.pathname.replace(/^\/+/, "")}${parsed.search}`;
      const replacement = target.startsWith("/")
        ? target
        : `${barePathReference ? "" : "/"}${encodeArchivePath(target)}`;
      replacements.set(reference, replacement);
      const escapedReference = reference.replace(/\//g, "\\/");
      if (escapedReference !== reference) replacements.set(escapedReference, replacement.replace(/\//g, "\\/"));
    }
  }
  if (replacements.size === 0) return source;
  const escaped = [...replacements.keys()]
    .sort((left, right) => right.length - left.length)
    .map((reference) => reference.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`(^|[^A-Za-z0-9_./-])(${escaped.join("|")})`, "g");
  return source.replace(pattern, (match, prefix: string, reference: string, offset: number) => {
    const referenceStart = offset + prefix.length;
    if (excludedRanges.some((range) => referenceStart >= range.start && referenceStart < range.end)) return match;
    return `${prefix}${replacements.get(reference)!}`;
  });
}

function rewriteSrcset(
  value: string,
  baseUrl: string,
  fromPath: string,
  pagePaths: Map<string, string>,
  assetPaths: Map<string, string>,
  unavailableAssetUrls: Set<string> = new Set(),
  preservedAssetUrls: Set<string> = new Set()
): string | null {
  if (/data:/i.test(value)) return value;
  const rewrittenCandidates = value.split(",").flatMap((candidate) => {
    const [url, ...descriptors] = candidate.trim().split(/\s+/);
    if (!url) return candidate;
    if (isUnavailableAssetReference(url, baseUrl, assetPaths, unavailableAssetUrls)) return [];
    const rewritten = rewriteReference(url, baseUrl, fromPath, pagePaths, assetPaths, preservedAssetUrls);
    return [[rewritten, ...descriptors].join(" ")];
  });
  return rewrittenCandidates.length > 0 ? rewrittenCandidates.join(", ") : null;
}

function rewriteCss(
  css: string,
  baseUrl: string,
  fromPath: string,
  pagePaths: Map<string, string>,
  assetPaths: Map<string, string>,
  unavailableAssetUrls: Set<string> = new Set(),
  preservedAssetUrls: Set<string> = new Set()
): string {
  const withUrls = css.replace(/url\(\s*(?:(["'])(.*?)\1|([^)]*?))\s*\)/gi, (match, quote: string | undefined, quoted: string | undefined, unquoted: string | undefined) => {
    const reference = (quoted ?? unquoted ?? "").trim();
    if (!reference) return match;
    if (isUnavailableAssetReference(reference, baseUrl, assetPaths, unavailableAssetUrls)) return "url(\"data:,\")";
    const rewritten = rewriteReference(reference, baseUrl, fromPath, pagePaths, assetPaths, preservedAssetUrls);
    return `url("${rewritten}")`;
  });
  const withImports = withUrls.replace(/(@import\s+)(["'])(.*?)\2;?/gi, (match, prefix: string, quote: string, reference: string) => {
    if (isUnavailableAssetReference(reference, baseUrl, assetPaths, unavailableAssetUrls)) return "";
    const rewritten = rewriteReference(reference, baseUrl, fromPath, pagePaths, assetPaths, preservedAssetUrls);
    return `${prefix}${quote}${rewritten}${quote};`;
  });
  return rewriteKnownAssetPaths(withImports, baseUrl, assetPaths, false, [], preservedAssetUrls);
}

function rewriteHlsManifest(
  manifest: string,
  baseUrl: string,
  fromPath: string,
  assetPaths: Map<string, string>
): string {
  const rewriteUri = (uri: string) => rewriteReference(uri, baseUrl, fromPath, new Map(), assetPaths);
  return manifest.split(/\r?\n/).map((line) => {
    if (!line.trim()) return line;
    if (!line.startsWith("#")) return rewriteUri(line.trim());
    return line.replace(/URI=(["'])(.*?)\1/gi, (_match, quote: string, uri: string) => `URI=${quote}${rewriteUri(uri)}${quote}`);
  }).join("\n");
}

function rewriteDashManifest(
  manifest: string,
  baseUrl: string,
  fromPath: string,
  assetPaths: Map<string, string>
): string {
  const rewriteUri = (uri: string) => rewriteReference(uri, baseUrl, fromPath, new Map(), assetPaths);
  const attributes = manifest.replace(
    /\b(media|sourceURL)\s*=\s*(["'])(.*?)\2/gi,
    (_match, name: string, quote: string, uri: string) => `${name}=${quote}${rewriteUri(uri)}${quote}`
  );
  return attributes.replace(
    /(<BaseURL\b[^>]*>)([\s\S]*?)(<\/BaseURL\s*>)/gi,
    (_match, open: string, uri: string, close: string) => `${open}${rewriteUri(uri.trim())}${close}`
  );
}

function parseJavaScriptImports(source: string) {
  try {
    return parseModule(source)[0];
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Parse error @:")) return null;
    throw error;
  }
}

async function rewriteJavaScriptModules(
  source: string,
  baseUrl: string,
  fromPath: string,
  assetPaths: Map<string, string>,
  preservedAssetUrls: Set<string> = new Set()
): Promise<string | null> {
  await initializeModuleLexer;
  const imports = parseJavaScriptImports(source);
  if (!imports) return null;
  const edits = imports
    .filter((entry) => entry.n && /^(?:\.{1,2}\/|\/|https?:\/\/|\/\/)/i.test(entry.n))
    .map((entry) => {
      const specifier = entry.n ?? "";
      const originalLiteral = source.slice(entry.s, entry.e);
      const delimiter = originalLiteral[0];
      const wrapped = (delimiter === "\"" || delimiter === "'" || delimiter === "`") &&
        originalLiteral.endsWith(delimiter);
      const rewrittenSpecifier = rewriteReference(
        specifier,
        baseUrl,
        fromPath,
        new Map(),
        assetPaths,
        preservedAssetUrls
      );
      return {
        start: entry.s,
        end: entry.e,
        replacement: wrapped ? `${delimiter}${rewrittenSpecifier}${delimiter}` : rewrittenSpecifier
      };
    })
    .filter((entry) => source.slice(entry.start, entry.end) !== entry.replacement)
    .sort((left, right) => right.start - left.start);

  let rewritten = source;
  for (const edit of edits) {
    rewritten = `${rewritten.slice(0, edit.start)}${edit.replacement}${rewritten.slice(edit.end)}`;
  }
  const rewrittenImports = parseJavaScriptImports(rewritten);
  if (!rewrittenImports) return null;
  const importRanges = rewrittenImports
    .filter((entry) => Boolean(entry.n))
    .map((entry) => ({ start: entry.s, end: entry.e }));
  return rewriteKnownAssetPaths(rewritten, baseUrl, assetPaths, true, importRanges, preservedAssetUrls);
}

function containsZeroProgressLoader(html: string): boolean {
  const document = parse(html);
  const textContent = (node: DefaultTreeAdapterMap["node"]): string => {
    if ("value" in node) return node.value;
    return "childNodes" in node ? node.childNodes.map(textContent).join("") : "";
  };
  return /\bloading\s*0(?:\s*%|\b)/i.test(textContent(document).replace(/\s+/g, " "));
}

function renderedContentStats(html: string): { textCharacters: number; semanticElements: number } {
  const document = parse(html);
  const ignoredElements = new Set(["script", "style", "noscript", "template"]);
  const semanticElementNames = new Set([
    "a", "article", "aside", "audio", "button", "details", "figure", "h1", "h2", "h3",
    "img", "input", "li", "main", "nav", "p", "section", "summary", "video"
  ]);
  let text = "";
  let semanticElements = 0;
  const visit = (node: DefaultTreeAdapterMap["node"]): void => {
    if ("tagName" in node) {
      if (ignoredElements.has(node.tagName)) return;
      if (semanticElementNames.has(node.tagName)) semanticElements += 1;
    }
    if ("value" in node) text += node.value;
    if ("childNodes" in node) node.childNodes.forEach(visit);
  };
  visit(document);
  return {
    textCharacters: text.replace(/\s+/g, " ").trim().length,
    semanticElements
  };
}

function settledHtmlHasMoreRenderedContent(originalHtml: string, settledHtml: string): boolean {
  const original = renderedContentStats(originalHtml);
  const settled = renderedContentStats(settledHtml);
  const textGrowth = settled.textCharacters - original.textCharacters >= 120 &&
    settled.textCharacters >= Math.max(160, original.textCharacters * 1.5);
  const semanticGrowth = settled.semanticElements - original.semanticElements >= 8 &&
    settled.semanticElements >= Math.max(12, original.semanticElements * 1.5);
  return textGrowth || semanticGrowth;
}

function rewriteHtml(
  html: string,
  pageUrl: string,
  pagePath: string,
  pagePaths: Map<string, string>,
  assetPaths: Map<string, string>,
  unavailableAssetUrls: Set<string> = new Set(),
  preservedAssetUrls: Set<string> = new Set()
): string {
  const document = parse(html);
  const rewriteNode = (node: DefaultTreeAdapterMap["node"]): void => {
    if ("tagName" in node) {
      const rewrittenAttributes = [];
      for (const attribute of node.attrs) {
        if (["srcset", "imagesrcset", "data-srcset", "data-lazy-srcset"].includes(attribute.name)) {
          const rewritten = rewriteSrcset(
            attribute.value,
            pageUrl,
            pagePath,
            pagePaths,
            assetPaths,
            unavailableAssetUrls,
            preservedAssetUrls
          );
          if (rewritten === null) continue;
          attribute.value = rewritten;
        } else if ([
          "src",
          "poster",
          "xlink:href",
          "data-src",
          "data-lazy-src",
          "data-original",
          "data-background",
          "data-bg",
          "data-poster"
        ].includes(attribute.name)) {
          if (isUnavailableAssetReference(attribute.value, pageUrl, assetPaths, unavailableAssetUrls)) continue;
          attribute.value = rewriteReference(attribute.value, pageUrl, pagePath, pagePaths, assetPaths, preservedAssetUrls);
        } else if (attribute.name === "href") {
          if (node.tagName === "link" &&
            isUnavailableAssetReference(attribute.value, pageUrl, assetPaths, unavailableAssetUrls)) continue;
          attribute.value = rewriteReference(attribute.value, pageUrl, pagePath, pagePaths, assetPaths, preservedAssetUrls);
        } else if (attribute.name === "style") {
          attribute.value = rewriteCss(
            attribute.value,
            pageUrl,
            pagePath,
            pagePaths,
            assetPaths,
            unavailableAssetUrls,
            preservedAssetUrls
          );
        }
        rewrittenAttributes.push(attribute);
      }
      node.attrs.splice(0, node.attrs.length, ...rewrittenAttributes);
      if (node.tagName === "style") {
        for (const child of node.childNodes) {
          if ("value" in child) {
            child.value = rewriteCss(
              child.value,
              pageUrl,
              pagePath,
              pagePaths,
              assetPaths,
              unavailableAssetUrls,
              preservedAssetUrls
            );
          }
        }
      } else if (node.tagName === "script") {
        for (const child of node.childNodes) {
          if ("value" in child) {
            child.value = rewriteKnownAssetPaths(child.value, pageUrl, assetPaths, true, [], preservedAssetUrls);
          }
        }
      }
    }
    if ("childNodes" in node) {
      for (const child of node.childNodes) rewriteNode(child);
    }
  };
  rewriteNode(document);
  return serialize(document);
}

function addNextImageBridge(html: string, bridgePath: string): string {
  const document = parse(html);
  const findHead = (node: DefaultTreeAdapterMap["node"]): DefaultTreeAdapterMap["element"] | null => {
    if ("tagName" in node && node.tagName === "head") return node;
    if ("childNodes" in node) {
      for (const child of node.childNodes) {
        const head = findHead(child);
        if (head) return head;
      }
    }
    return null;
  };
  const head = findHead(document);
  if (!head) return html;
  const script = defaultTreeAdapter.createElement("script", parse5Html.NS.HTML, [{
    name: "src",
    value: `/${encodeArchivePath(bridgePath)}`
  }]);
  defaultTreeAdapter.insertBefore(head, script, head.childNodes[0] ?? null);
  return serialize(document);
}

function nextImageBridgeScript(
  mappings: Array<{ source: string; localPath: string }>,
  capturedRoutes: Array<{ sourcePath: string; localPath: string }>
): string {
  return `(() => {
  const localImages = new Map(Object.entries(${JSON.stringify(Object.fromEntries(
    mappings.map((mapping) => [mapping.source, mapping.localPath])
  ))}));
  const localRoutes = new Map(Object.entries(${JSON.stringify(Object.fromEntries(
    capturedRoutes.map((route) => [route.sourcePath, route.localPath])
  ))}));
  const normalizePath = (value) => {
    try {
      const url = new URL(value, location.href);
      return url.origin === location.origin ? url.pathname : null;
    } catch {
      return null;
    }
  };
  const rewriteUrl = (value) => {
    try {
      const url = new URL(value, document.baseURI);
      url.hash = "";
      const directMatch = localImages.get(url.toString());
      if (directMatch) return directMatch;
      if (url.origin !== location.origin || url.pathname !== "/_next/image") return value;
      return localImages.get(url.searchParams.get("url")) || value;
    } catch {
      return value;
    }
  };
  const rewriteSrcset = (value) => value.split(",").map((candidate) => {
    const [url, ...descriptors] = candidate.trim().split(/\\s+/);
    return [rewriteUrl(url), ...descriptors].join(" ");
  }).join(", ");
  const setAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function(name, value) {
    const attribute = name.toLowerCase();
    if (this instanceof HTMLImageElement && attribute === "src") value = rewriteUrl(value);
    if (this instanceof HTMLImageElement && attribute === "srcset") value = rewriteSrcset(value);
    if (this instanceof HTMLLinkElement && attribute === "href") value = rewriteUrl(value);
    if (this instanceof HTMLLinkElement && attribute === "imagesrcset") value = rewriteSrcset(value);
    return setAttribute.call(this, name, value);
  };
  for (const [prototype, property, rewrite] of [
    [HTMLImageElement.prototype, "src", rewriteUrl],
    [HTMLImageElement.prototype, "srcset", rewriteSrcset],
    [HTMLLinkElement.prototype, "href", rewriteUrl],
    [HTMLLinkElement.prototype, "imageSrcset", rewriteSrcset]
  ]) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, property);
    if (!descriptor?.get || !descriptor.set || !descriptor.configurable) continue;
    Object.defineProperty(prototype, property, {
      configurable: descriptor.configurable,
      enumerable: descriptor.enumerable,
      get: descriptor.get,
      set(value) { descriptor.set.call(this, rewrite(String(value))); }
    });
  }
  window.addEventListener("click", (event) => {
    if (!(event instanceof MouseEvent) || event.defaultPrevented ||
      event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!(target instanceof HTMLAnchorElement) || target.target && target.target !== "_self" ||
      target.hasAttribute("download")) return;
    const path = normalizePath(target.href);
    if (!path) return;
    const localPath = localRoutes.get(path);
    if (!localPath) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    location.assign(localPath);
  }, true);
  const nativeFetch = window.fetch;
  window.fetch = function(input, init) {
    let url;
    try {
      const requestUrl = input instanceof Request ? input.url : String(input);
      url = new URL(requestUrl, location.href);
    } catch {
      return nativeFetch.call(this, input, init);
    }
    if (url.origin === location.origin && url.searchParams.has("_rsc")) {
      return Promise.reject(new DOMException("RSC navigation is unavailable in a static archive", "AbortError"));
    }
    return nativeFetch.call(this, input, init);
  };
})();`;
}

function archivePathFromLocalReference(reference: string, pagePath: string): string | null {
  try {
    const url = new URL(reference, `http://scrawler-archive.invalid/${encodeArchivePath(pagePath)}`);
    if (url.origin !== "http://scrawler-archive.invalid") return null;
    return url.pathname.split("/").filter(Boolean).map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    }).join("/");
  } catch {
    return null;
  }
}

function rewriteLocalSubresourceIntegrity(
  html: string,
  pagePath: string,
  files: Map<string, ArchiveEntry>
): { html: string; updatedResources: number } {
  const document = parse(html);
  let updatedResources = 0;
  const visit = (node: DefaultTreeAdapterMap["node"]): void => {
    if ("tagName" in node && (node.tagName === "script" || node.tagName === "link")) {
      const integrity = node.attrs.find((attribute) => attribute.name === "integrity");
      const resource = node.attrs.find((attribute) =>
        node.tagName === "script"
          ? attribute.name === "src"
          : attribute.name === "href"
      );
      const rel = node.attrs.find((attribute) => attribute.name === "rel")?.value.toLowerCase().split(/\s+/) ?? [];
      const supportsIntegrity = node.tagName === "script" ||
        rel.some((value) => ["stylesheet", "preload", "modulepreload"].includes(value));
      if (integrity && resource && supportsIntegrity) {
        const archivePath = archivePathFromLocalReference(resource.value, pagePath);
        const entry = archivePath ? files.get(archivePath) : undefined;
        if (entry) {
          const bytes = "data" in entry ? entry.data : fs.readFileSync(entry.filePath);
          const algorithms = integrity.value
            .split(/\s+/)
            .map((token) => /^sha(256|384|512)-/.exec(token)?.[1])
            .filter((algorithm): algorithm is string => Boolean(algorithm));
          const algorithm = algorithms
            .sort((left, right) => Number(right) - Number(left))[0] ?? "384";
          const replacement = `sha${algorithm}-${createHash(`sha${algorithm}`).update(bytes).digest("base64")}`;
          if (integrity.value !== replacement) {
            integrity.value = replacement;
            updatedResources++;
          }
        }
      }
    }
    if ("childNodes" in node) node.childNodes.forEach(visit);
  };
  visit(document);
  return { html: serialize(document), updatedResources };
}

function findBackendDependentForms(
  html: string,
  pageUrl: string,
  localPath: string
): Array<{
  type: "form-submission";
  pageUrl: string;
  localPath: string;
  action: string | null;
  method: string;
  reason: "FORM_SUBMISSION_REQUIRES_ORIGINAL_BACKEND";
}> {
  const document = parse(html);
  const dependencies: Array<{
    type: "form-submission";
    pageUrl: string;
    localPath: string;
    action: string | null;
    method: string;
    reason: "FORM_SUBMISSION_REQUIRES_ORIGINAL_BACKEND";
  }> = [];
  const visit = (node: DefaultTreeAdapterMap["node"]): void => {
    if ("tagName" in node && node.tagName === "form") {
      const action = node.attrs.find((attribute) => attribute.name === "action")?.value ?? null;
      if (!action || !/^mailto:/i.test(action)) {
        dependencies.push({
          type: "form-submission",
          pageUrl,
          localPath,
          action,
          method: node.attrs.find((attribute) => attribute.name === "method")?.value.toLowerCase() ?? "get",
          reason: "FORM_SUBMISSION_REQUIRES_ORIGINAL_BACKEND"
        });
      }
    }
    if ("childNodes" in node) node.childNodes.forEach(visit);
  };
  visit(document);
  return dependencies;
}

export function rewriteCrawlPreviewHtml(
  html: string,
  pageUrl: string,
  pagePath: string,
  pagePaths: Map<string, string>,
  assetPaths: Map<string, string>
): string {
  return rewriteHtml(html, pageUrl, pagePath, pagePaths, assetPaths);
}

export function rewriteCrawlPreviewCss(css: string, stylesheetUrl: string, assetPaths: Map<string, string>): string {
  return rewriteCss(css, stylesheetUrl, "", new Map(), assetPaths);
}

export async function rewriteCrawlPreviewJavaScript(
  source: string,
  scriptUrl: string,
  assetPaths: Map<string, string>
): Promise<string> {
  const rewritten = await rewriteJavaScriptModules(source, scriptUrl, "", assetPaths);
  if (rewritten === null) throw new Error("JAVASCRIPT_PARSE_FAILED");
  return rewritten;
}

export async function createDirectoryArchive(directory: string): Promise<Readable> {
  const root = await fs.promises.realpath(path.resolve(directory));
  const files = new Map<string, ArchiveEntry>();
  const visit = async (current: string): Promise<void> => {
    const entries = await fs.promises.readdir(current, { withFileTypes: true });
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await visit(absolute);
      } else if (entry.isFile()) {
        const realPath = await fs.promises.realpath(absolute);
        if (realPath !== root && !realPath.startsWith(`${root}${path.sep}`)) continue;
        const archivePath = path.relative(root, absolute).split(path.sep).join("/");
        files.set(archivePath, { filePath: realPath });
      }
    }
  };
  await visit(root);
  return createZipStream(files);
}

export async function createCrawlArchive(
  run: CrawlRun,
  pages: CrawledPage[],
  artifactsPath: string,
  assets: CrawlAsset[] = [],
  assetReport: CrawlAssetReport | null = null
): Promise<Readable> {
  const files = new Map<string, ArchiveEntry>();
  const mappedAssetPaths = new Set<string>();
  const pagePaths = new Map<string, string>();
  const assetPaths = new Map<string, string>();
  const preservedAssetUrls = new Set<string>();
  const inventoryByUrl = new Map<string, CrawlAsset>();
  const archivedAssets: ArchivedAsset[] = [];
  const fallbackMetadataByAssetId = new Map<string, NonNullable<ArchivedAsset["fallback"]>>();
  const javascriptAssetUrls = new Set(
    pages.flatMap((page) => page.scriptUrls
      .map((url) => normalizedUrl(url, page.url))
      .filter((url): url is string => Boolean(url)))
  );
  const runtimeAssetAliasConflicts: Array<{
    path: string;
    urls: string[];
    reason: "PAGE_PATH_CONFLICT" | "ASSET_PATH_CONFLICT" | "RESERVED_PATH_CONFLICT" | "PATH_TOO_LONG_FOR_PORTABLE_EXTRACTION";
  }> = [];
  const runtimePageRouteConflicts: Array<{ path: string; localPaths: string[] }> = [];
  let runtimeAssetAliasesMapped = 0;
  const pageKeys = pages.map((page) => crawlPageKey(page.url));

  for (const asset of assets) {
    const aliases = [asset.url, asset.canonicalUrl, asset.finalUrl]
      .filter((url): url is string => Boolean(url))
      .map((url) => normalizedUrl(url, asset.url))
      .filter((url): url is string => Boolean(url));
    for (const alias of aliases) inventoryByUrl.set(alias, asset);
    if (asset.category === "data" && !aliases.some((alias) => isManifestAsset(alias, asset.mimeType))) {
      aliases.forEach((alias) => preservedAssetUrls.add(alias));
    }

    let archivePath: string | null = null;
    const storagePath = asset.storagePath
      ? safeArtifactPath(artifactsPath, path.resolve(artifactsPath, asset.storagePath))
      : null;
    const archiveUrl = normalizedUrl(asset.canonicalUrl || asset.url, asset.url);
    if (asset.downloadStatus === "downloaded" && storagePath && archiveUrl) {
      try {
        const candidatePath = archiveAssetPath(
          archiveUrl,
          javascriptAssetUrls.has(archiveUrl) || asset.category === "script" ||
            isJavaScriptMimeType(asset.mimeType ?? asset.browserMimeType),
          asset.mimeType ?? asset.browserMimeType
        );
        if (addFile(files, candidatePath, storagePath)) {
          archivePath = candidatePath;
          mappedAssetPaths.add(path.resolve(storagePath));
          for (const alias of aliases) assetPaths.set(alias, archivePath);
        }
      } catch {
        // The inventory remains in the manifest even when a URL cannot be represented in the archive.
      }
    }

    archivedAssets.push({
      id: asset.id,
      url: asset.url,
      canonicalUrl: asset.canonicalUrl,
      finalUrl: asset.finalUrl,
      filename: asset.filename,
      extension: asset.extension,
      path: archivePath,
      available: archivePath !== null,
      fallback: null,
      category: asset.category,
      mimeType: asset.mimeType,
      httpStatus: asset.httpStatus,
      contentEncoding: asset.contentEncoding,
      requestMethod: asset.requestMethod,
      resourceType: asset.resourceType,
      initiatorType: asset.initiatorType,
      browserStatus: asset.browserStatus,
      browserMimeType: asset.browserMimeType,
      browserContentLength: asset.browserContentLength,
      captureSource: asset.captureSource,
      sizeBytes: asset.sizeBytes,
      width: asset.width,
      height: asset.height,
      sourcePages: asset.sourcePages,
      sourceStylesheets: asset.sourceStylesheets,
      originalReferences: asset.originalReferences,
      discoveryMethods: asset.discoveryMethods,
      referenceCount: asset.referenceCount,
      discoveredAt: asset.discoveredAt,
      lastAttemptedAt: asset.lastAttemptedAt,
      retryCount: asset.retryCount,
      downloadStatus: asset.downloadStatus,
      sha256: asset.sha256,
      duplicateOfId: asset.duplicateOfId,
      errorMessage: asset.errorMessage
    });
  }

  for (const [failedAssetId, candidate] of findUniqueAssetFallbacks(assets)) {
    const failedAsset = assets.find((asset) => asset.id === failedAssetId);
    const candidateUrl = normalizedUrl(candidate.canonicalUrl || candidate.url, candidate.url);
    const fallbackPath = candidateUrl ? assetPaths.get(candidateUrl) : undefined;
    if (!failedAsset || !fallbackPath) continue;
    const fallback = { assetId: candidate.id, url: candidate.url, path: fallbackPath };
    const archivedAsset = archivedAssets.find((asset) => asset.id === failedAssetId);
    if (!archivedAsset) continue;
    archivedAsset.fallback = fallback;
    fallbackMetadataByAssetId.set(failedAssetId, fallback);
    for (const alias of [failedAsset.url, failedAsset.canonicalUrl, failedAsset.finalUrl]) {
      if (!alias) continue;
      const normalized = normalizedUrl(alias, failedAsset.url);
      if (normalized && !assetPaths.has(normalized)) assetPaths.set(normalized, fallbackPath);
    }
  }

  for (const page of pages) {
    const normalized = normalizedUrl(page.url, page.url);
    if (!normalized) continue;
    const archivePath = page.depth === 0 ? "index.html" : pageArchivePath(normalized);
    pagePaths.set(normalized, archivePath);
    const alias = new URL(normalized);
    if (alias.pathname !== "/") {
      alias.pathname = alias.pathname.endsWith("/") ? alias.pathname.slice(0, -1) : `${alias.pathname}/`;
      const aliasUrl = normalizedUrl(alias.toString(), alias.toString());
      if (aliasUrl && !pagePaths.has(aliasUrl)) pagePaths.set(aliasUrl, archivePath);
    }
  }

  pages.forEach((page, index) => {
    const pageKey = pageKeys[index];
    for (const resourceUrl of page.assetUrls) {
      const normalized = normalizedUrl(resourceUrl, page.url);
      if (!normalized || assetPaths.has(normalized) || inventoryByUrl.has(normalized)) continue;
      try {
        const source = crawlAssetPath(artifactsPath, run.id, pageKey, normalized);
        const archivePath = archiveAssetPath(normalized, javascriptAssetUrls.has(normalized));
        if (addFile(files, archivePath, source)) {
          assetPaths.set(normalized, archivePath);
          mappedAssetPaths.add(path.resolve(source));
        }
      } catch {
        // Invalid resource URLs remain listed in the page manifest without a local file.
      }
    }
  });

  const pageOrigins = new Set(pages.map((page) => new URL(page.url).origin));
  const runtimeAliasPathsByUrl = new Map<string, string>();
  const runtimeAliasCandidates = new Map<string, { archivePath: string; urls: Set<string>; conflict: boolean }>();
  for (const [url, archivePath] of assetPaths) {
    const asset = inventoryByUrl.get(url);
    if (!needsRootAssetAlias(asset, url)) continue;
    const parsedUrl = new URL(url);
    if (!pageOrigins.has(parsedUrl.origin)) continue;
    const javascriptAsset = javascriptAssetUrls.has(url) || asset?.category === "script" ||
      isJavaScriptMimeType(asset?.mimeType ?? asset?.browserMimeType);
    const aliasPath = runtimeAssetAliasPath(url, javascriptAsset);
    runtimeAliasPathsByUrl.set(url, aliasPath);
    if (!isPortableArchivePath(aliasPath)) {
      runtimeAssetAliasConflicts.push({
        path: aliasPath,
        urls: [url],
        reason: "PATH_TOO_LONG_FOR_PORTABLE_EXTRACTION"
      });
      continue;
    }
    const existing = runtimeAliasCandidates.get(aliasPath);
    if (existing) {
      existing.urls.add(url);
      if (existing.archivePath !== archivePath) existing.conflict = true;
    } else {
      runtimeAliasCandidates.set(aliasPath, { archivePath, urls: new Set([url]), conflict: false });
    }
  }

  const pagePathValues = new Set(pagePaths.values());
  const reservedPaths = new Set([
    ...pagePathValues,
    "README.txt",
    "manifest.json",
    ...pages.map((_page, index) => `screenshots/page-${String(index + 1).padStart(3, "0")}.png`)
  ]);
  const referenceAssetPaths = new Map(assetPaths);
  const mappedRuntimeAssetAliasPathsByUrl = new Map<string, string>();
  for (const [aliasPath, candidate] of runtimeAliasCandidates) {
    const reservedConflict = findArchivePathConflict(reservedPaths, aliasPath);
    if (reservedConflict) {
      runtimeAssetAliasConflicts.push({
        path: aliasPath,
        urls: [...candidate.urls],
        reason: findArchivePathConflict(pagePathValues, aliasPath)
          ? "PAGE_PATH_CONFLICT"
          : "RESERVED_PATH_CONFLICT"
      });
      continue;
    }
    if (candidate.conflict) {
      runtimeAssetAliasConflicts.push({
        path: aliasPath,
        urls: [...candidate.urls],
        reason: "ASSET_PATH_CONFLICT"
      });
      continue;
    }
    const entry = files.get(candidate.archivePath);
    if (!entry || findArchivePathConflict(files.keys(), aliasPath)) {
      runtimeAssetAliasConflicts.push({
        path: aliasPath,
        urls: [...candidate.urls],
        reason: "ASSET_PATH_CONFLICT"
      });
      continue;
    }
    files.set(aliasPath, entry);
    for (const url of candidate.urls) {
      if (new URL(url).pathname.startsWith("/_next/static/")) {
        referenceAssetPaths.set(url, `/${encodeArchivePath(aliasPath)}`);
      }
      mappedRuntimeAssetAliasPathsByUrl.set(url, aliasPath);
    }
    runtimeAssetAliasesMapped++;
  }

  const nextImageVariantsBySource = new Map<string, {
    sources: Set<string>;
    variants: Map<string, { url: string; archivePath: string; width: number }>;
  }>();
  for (const [url, archivePath] of assetPaths) {
    if (!isNextImageOptimizerUrl(url)) continue;
    const parsedUrl = new URL(url);
    const source = parsedUrl.searchParams.get("url");
    if (!source) continue;
    const sourceKey = normalizedUrl(source, parsedUrl.origin) ?? source;
    let sourceGroup = nextImageVariantsBySource.get(sourceKey);
    if (!sourceGroup) {
      sourceGroup = { sources: new Set(), variants: new Map() };
      nextImageVariantsBySource.set(sourceKey, sourceGroup);
    }
    sourceGroup.sources.add(source);
    sourceGroup.variants.set(url, {
      url,
      archivePath,
      width: Number.parseInt(parsedUrl.searchParams.get("w") ?? "0", 10) || 0
    });
  }
  const runtimeNextImageMappingsBySource = new Map<string, {
    source: string;
    selectedUrl: string;
    localPath: string;
    variants: number;
  }>();
  const runtimeNextImageMappingConflicts: Array<{
    source: string;
    localPaths: string[];
    reason: "NEXT_IMAGE_SOURCE_MAPPING_CONFLICT";
  }> = [];
  const conflictedNextImageSources = new Set<string>();
  for (const [source, sourceGroup] of nextImageVariantsBySource) {
    const candidates = [...sourceGroup.variants.values()].sort((left, right) =>
      right.width - left.width || left.url.localeCompare(right.url)
    );
    const selected = candidates[0]!;
    const mapping = {
      selectedUrl: selected.url,
      localPath: `/${encodeArchivePath(selected.archivePath)}`,
      variants: candidates.length
    };
    const sourceKeys = new Set([source, ...sourceGroup.sources]);
    const resolvedSource = normalizedUrl(source, new URL(selected.url).origin);
    if (resolvedSource) {
      const sourceArchivePath = assetPaths.get(resolvedSource);
      const rewrittenSourcePath = referenceAssetPaths.get(resolvedSource) ?? sourceArchivePath;
      if (rewrittenSourcePath) {
        sourceKeys.add(rewrittenSourcePath.startsWith("/")
          ? rewrittenSourcePath
          : `/${encodeArchivePath(rewrittenSourcePath)}`);
      }
    }
    for (const runtimeSource of sourceKeys) {
      if (conflictedNextImageSources.has(runtimeSource)) continue;
      const existing = runtimeNextImageMappingsBySource.get(runtimeSource);
      if (existing && existing.localPath !== mapping.localPath) {
        runtimeNextImageMappingsBySource.delete(runtimeSource);
        conflictedNextImageSources.add(runtimeSource);
        runtimeNextImageMappingConflicts.push({
          source: runtimeSource,
          localPaths: [...new Set([existing.localPath, mapping.localPath])].sort(),
          reason: "NEXT_IMAGE_SOURCE_MAPPING_CONFLICT"
        });
      } else {
        runtimeNextImageMappingsBySource.set(runtimeSource, {
          source: runtimeSource,
          ...mapping,
          variants: Math.max(existing?.variants ?? 0, mapping.variants)
        });
      }
    }
  }
  const runtimeNextImageMappings = [...runtimeNextImageMappingsBySource.values()]
    .sort((left, right) => left.source.localeCompare(right.source));
  const runtimeImageMappingsBySource = new Map<string, string>();
  for (const [url, archivePath] of assetPaths) {
    const asset = inventoryByUrl.get(url);
    if (asset?.category !== "image" && identifyAsset(url, asset?.mimeType ?? "").category !== "image") continue;
    runtimeImageMappingsBySource.set(url, `/${encodeArchivePath(archivePath)}`);
  }
  for (const mapping of runtimeNextImageMappings) {
    runtimeImageMappingsBySource.set(mapping.source, mapping.localPath);
  }
  const runtimeImageMappings = [...runtimeImageMappingsBySource.entries()]
    .map(([source, localPath]) => ({ source, localPath }))
    .sort((left, right) => left.source.localeCompare(right.source));

  const runtimePageRoutesByPath = new Map<string, string>();
  const conflictedRuntimePageRoutes = new Set<string>();
  for (const page of pages) {
    const sourceUrl = normalizedUrl(page.url, page.url);
    if (!sourceUrl) continue;
    const source = new URL(sourceUrl);
    const localPath = `/${encodeArchivePath(page.depth === 0 ? "index.html" : pageArchivePath(sourceUrl))}`;
    const routePaths = new Set([source.pathname, `/${encodeArchivePath(page.depth === 0 ? "index.html" : pageArchivePath(sourceUrl))}`]);
    if (source.pathname !== "/") {
      routePaths.add(source.pathname.endsWith("/") ? source.pathname.slice(0, -1) : `${source.pathname}/`);
    } else {
      routePaths.add("/index.html");
    }
    for (const routePath of routePaths) {
      if (conflictedRuntimePageRoutes.has(routePath)) continue;
      const existing = runtimePageRoutesByPath.get(routePath);
      if (existing && existing !== localPath) {
        runtimePageRoutesByPath.delete(routePath);
        conflictedRuntimePageRoutes.add(routePath);
        runtimePageRouteConflicts.push({
          path: routePath,
          localPaths: [...new Set([existing, localPath])].sort()
        });
      } else {
        runtimePageRoutesByPath.set(routePath, localPath);
      }
    }
  }
  const runtimePageRoutes = [...runtimePageRoutesByPath.entries()]
    .map(([sourcePath, localPath]) => ({ sourcePath, localPath }))
    .sort((left, right) => left.sourcePath.localeCompare(right.sourcePath));

  let nextImageBridgePath: string | null = null;
  if (runtimeImageMappings.length > 0 || runtimePageRoutes.length > 0) {
    let suffix = 0;
    do {
      const filename = suffix === 0
        ? "offline-runtime-bridge.js"
        : `offline-runtime-bridge-${suffix}.js`;
      nextImageBridgePath = `__scrawler__/${filename}`;
      suffix++;
    } while (findArchivePathConflict([...files.keys(), ...reservedPaths], nextImageBridgePath));
    files.set(nextImageBridgePath, {
      data: strToU8(nextImageBridgeScript(runtimeImageMappings, runtimePageRoutes))
    });
  }

  const unavailableAssetUrls = new Set<string>();
  for (const asset of assets) {
    for (const alias of [asset.url, asset.canonicalUrl, asset.finalUrl]) {
      if (!alias) continue;
      const normalized = normalizedUrl(alias, asset.url);
      if (normalized && !assetPaths.has(normalized)) unavailableAssetUrls.add(normalized);
    }
  }
  for (const page of pages) {
    for (const resourceUrl of page.assetUrls) {
      const normalized = normalizedUrl(resourceUrl, page.url);
      if (normalized && !assetPaths.has(normalized)) unavailableAssetUrls.add(normalized);
    }
  }

  const archivedPages = [];
  for (const [index, page] of pages.entries()) {
    const pageNumber = index + 1;
    const pagePath = pagePaths.get(normalizedUrl(page.url, page.url) ?? "") ?? `page-${pageNumber}.html`;
    const screenshotPath = `screenshots/page-${String(pageNumber).padStart(3, "0")}.png`;
    const rawSource = crawlSourcePath(artifactsPath, run.id, pageKeys[index]);
    const settledHtml = safeArtifactPath(artifactsPath, page.domSnapshotPath);
    const originalHtml = safeArtifactPath(artifactsPath, rawSource);
    const originalHtmlContent = originalHtml && fs.existsSync(originalHtml)
      ? fs.readFileSync(originalHtml, "utf8")
      : null;
    const settledHtmlContent = settledHtml && fs.existsSync(settledHtml)
      ? fs.readFileSync(settledHtml, "utf8")
      : null;
    const useSettledHtml = originalHtmlContent !== null && settledHtmlContent !== null && (
      containsZeroProgressLoader(originalHtmlContent) && !containsZeroProgressLoader(settledHtmlContent) ||
      settledHtmlHasMoreRenderedContent(originalHtmlContent, settledHtmlContent)
    );
    const htmlToArchive = useSettledHtml ? settledHtmlContent : originalHtmlContent ?? settledHtmlContent;
    const htmlSource = useSettledHtml
      ? "settled-dom"
      : originalHtmlContent !== null
        ? "source-html"
        : settledHtmlContent !== null
          ? "settled-dom"
          : null;
    let htmlPath: string | null = null;
    if (htmlToArchive !== null) {
      const rewrittenHtml = rewriteHtml(
        htmlToArchive,
        page.url,
        pagePath,
        pagePaths,
        referenceAssetPaths,
        unavailableAssetUrls,
        preservedAssetUrls
      );
      const htmlWithImageBridge = nextImageBridgePath
        ? addNextImageBridge(rewrittenHtml, nextImageBridgePath)
        : rewrittenHtml;
      files.set(pagePath, {
        data: strToU8(htmlWithImageBridge)
      });
      htmlPath = pagePath;
    }
    const screenshotSource = safeArtifactPath(artifactsPath, page.screenshotPath);
    const hasScreenshot = addFile(files, screenshotPath, screenshotSource);

    archivedPages.push({
      url: page.url,
      title: page.title,
      statusCode: page.statusCode,
      crawlError: page.crawlError,
      depth: page.depth,
      path: htmlPath,
      htmlSource,
      screenshotPath: hasScreenshot ? screenshotPath : null,
      stylesheets: page.stylesheetUrls.map((url) => ({
        url,
        path: assetPaths.get(normalizedUrl(url, page.url) ?? "") ?? null
      })),
      scripts: page.scriptUrls.map((url) => ({
        url,
        path: assetPaths.get(normalizedUrl(url, page.url) ?? "") ?? null
      })),
      resources: page.assetUrls.map((url) => {
        const resourceUrl = normalizedUrl(url, page.url) ?? "";
        const archivedPath = assetPaths.get(resourceUrl) ?? null;
        const asset = inventoryByUrl.get(resourceUrl);
        return {
          url,
          path: archivedPath,
          category: asset?.category ?? null,
          downloadStatus: asset?.downloadStatus ?? (archivedPath ? "downloaded" : null),
          sha256: asset?.sha256 ?? null,
          errorMessage: asset?.errorMessage ?? null,
          fallback: asset ? fallbackMetadataByAssetId.get(asset.id) ?? null : null
        };
      })
    });
  }

  const stylesheetUrls = new Set(
    pages.flatMap((page) => page.stylesheetUrls.map((url) => normalizedUrl(url, page.url)).filter((url): url is string => Boolean(url)))
  );
  const scriptUrls = new Set(
    pages.flatMap((page) => page.scriptUrls.map((url) => normalizedUrl(url, page.url)).filter((url): url is string => Boolean(url)))
  );
  const rewrittenTextAssetPaths = new Set<string>();
  const javascriptRewriteWarnings: Array<{
    url: string;
    reason: "JAVASCRIPT_PARSE_FAILED" | "JAVASCRIPT_DEPENDENCY_UNAVAILABLE";
    dependencyUrl?: string;
  }> = [];
  for (const [url, archivePath] of assetPaths) {
    if (rewrittenTextAssetPaths.has(archivePath)) continue;
    const sourceAsset = inventoryByUrl.get(url);
    const sourceUrl = normalizedUrl(sourceAsset?.finalUrl ?? sourceAsset?.canonicalUrl ?? url, url) ?? url;
    const extension = path.extname(new URL(sourceUrl).pathname).toLowerCase();
    if (!stylesheetUrls.has(url) && !scriptUrls.has(url) &&
      ![".css", ".js", ".mjs", ".m3u8", ".mpd"].includes(extension)) continue;
    const entry = files.get(archivePath);
    if (entry) {
      rewrittenTextAssetPaths.add(archivePath);
      if ("filePath" in entry && fs.statSync(entry.filePath).size > MAX_TEXT_REWRITE_BYTES) continue;
      const source = "data" in entry ? entry.data : new Uint8Array(fs.readFileSync(entry.filePath));
      const contents = new TextDecoder().decode(source);
      if (extension === ".css" || stylesheetUrls.has(url)) {
        files.set(archivePath, {
          data: strToU8(rewriteCss(contents, sourceUrl, archivePath, pagePaths, referenceAssetPaths, new Set(), preservedAssetUrls))
        });
      } else if (scriptUrls.has(url) || extension === ".js" || extension === ".mjs") {
        const imports = parseJavaScriptImports(contents);
        for (const imported of imports ?? []) {
          if (!imported.n || !/^(?:\.{1,2}\/|\/|https?:\/\/|\/\/)/i.test(imported.n)) continue;
          let dependencyUrl: string | null = null;
          try {
            dependencyUrl = normalizedUrl(imported.n, sourceUrl);
          } catch {
            dependencyUrl = null;
          }
          if (dependencyUrl && !assetPaths.has(dependencyUrl)) {
            javascriptRewriteWarnings.push({
              url: sourceUrl,
              dependencyUrl,
              reason: "JAVASCRIPT_DEPENDENCY_UNAVAILABLE"
            });
          }
        }
        const rewritten = await rewriteJavaScriptModules(contents, sourceUrl, archivePath, referenceAssetPaths, preservedAssetUrls);
        if (rewritten === null) {
          files.set(archivePath, {
            data: strToU8(rewriteKnownAssetPaths(contents, sourceUrl, referenceAssetPaths, true, [], preservedAssetUrls))
          });
          javascriptRewriteWarnings.push({ url: sourceUrl, reason: "JAVASCRIPT_PARSE_FAILED" });
        } else {
          files.set(archivePath, { data: strToU8(rewritten) });
        }
      } else if (extension === ".m3u8") {
        files.set(archivePath, { data: strToU8(rewriteHlsManifest(contents, url, archivePath, referenceAssetPaths)) });
      } else {
        files.set(archivePath, { data: strToU8(rewriteDashManifest(contents, url, archivePath, referenceAssetPaths)) });
      }
    }
  }

  const nextChunkAliases = new Map<string, string>();
  const ambiguousNextChunkAliases = new Set<string>();
  for (const [url, archivePath] of assetPaths) {
    const parsed = new URL(url);
    if (!pageOrigins.has(parsed.origin) || !/^\/_next\/static\/chunks\/.+\.(?:m?js|cjs)$/i.test(parsed.pathname)) continue;
    const alias = parsed.pathname.slice(1);
    const existing = nextChunkAliases.get(alias);
    if (existing && existing !== archivePath) {
      nextChunkAliases.delete(alias);
      ambiguousNextChunkAliases.add(alias);
    } else if (!ambiguousNextChunkAliases.has(alias)) {
      nextChunkAliases.set(alias, archivePath);
    }
  }
  for (const [alias, archivePath] of nextChunkAliases) {
    const entry = files.get(archivePath);
    if (entry && !files.has(alias)) files.set(alias, entry);
  }

  for (const [url, aliasPath] of mappedRuntimeAssetAliasPathsByUrl) {
    const archivePath = assetPaths.get(url);
    const entry = archivePath ? files.get(archivePath) : undefined;
    if (entry) files.set(aliasPath, entry);
  }

  let subresourceIntegrityUpdates = 0;
  for (const page of archivedPages) {
    if (!page.path) continue;
    const entry = files.get(page.path);
    if (!entry || !("data" in entry)) continue;
    const rewritten = rewriteLocalSubresourceIntegrity(
      new TextDecoder().decode(entry.data),
      page.path,
      files
    );
    if (rewritten.updatedResources === 0) continue;
    subresourceIntegrityUpdates += rewritten.updatedResources;
    files.set(page.path, {
      data: strToU8(rewritten.html)
    });
  }

  const criticalResourcesByUrl = new Map<string, (typeof archivedPages)[number]["resources"][number]>();
  for (const resource of archivedPages.flatMap((page) => page.resources)) {
    const url = normalizedUrl(resource.url, resource.url);
    if (!url) continue;
    const asset = inventoryByUrl.get(url);
    const category = resource.category ?? identifyAsset(url, asset?.mimeType ?? "").category;
    const isCritical = ["stylesheet", "script", "image", "font", "media"].includes(category) ||
      isManifestAsset(url, asset?.mimeType ?? asset?.browserMimeType) ||
      path.posix.extname(new URL(url).pathname).toLowerCase() === ".wasm" ||
      asset?.mimeType?.split(";")[0]?.trim().toLowerCase() === "application/wasm";
    if (isCritical && !criticalResourcesByUrl.has(url)) criticalResourcesByUrl.set(url, resource);
  }
  for (const asset of archivedAssets) {
    const url = normalizedUrl(asset.url, asset.url);
    if (!url || criticalResourcesByUrl.has(url)) continue;
    const isCritical = ["stylesheet", "script", "image", "font", "media"].includes(asset.category) ||
      isManifestAsset(url, asset.mimeType ?? asset.browserMimeType) ||
      path.posix.extname(new URL(url).pathname).toLowerCase() === ".wasm" ||
      asset.mimeType?.split(";")[0]?.trim().toLowerCase() === "application/wasm";
    if (!isCritical) continue;
    criticalResourcesByUrl.set(url, {
      url: asset.url,
      path: assetPaths.get(url) ?? asset.path,
      category: asset.category,
      downloadStatus: asset.downloadStatus,
      sha256: asset.sha256,
      errorMessage: asset.errorMessage,
      fallback: asset.fallback
    });
  }
  const criticalResources = [...criticalResourcesByUrl.values()];
  const conflictingAliasPaths = new Set(runtimeAssetAliasConflicts.map((conflict) => conflict.path));
  const localAssetChecks = criticalResources.map((resource) => {
    const url = normalizedUrl(resource.url, resource.url) ?? resource.url;
    const asset = inventoryByUrl.get(url);
    const archivePath = resource.path;
    const aliasPath = runtimeAliasPathsByUrl.get(url);
    const sameOriginAsset = pageOrigins.has(new URL(url).origin);
    const observedAtRuntime = Boolean(asset && (
      asset.resourceType === "fetch" ||
      asset.resourceType === "xhr" ||
      asset.initiatorType === "script"
    ));
    const nextStaticChunk = new URL(url).pathname.startsWith("/_next/static/");
    const localArchivePath = (observedAtRuntime || nextStaticChunk) && aliasPath ? aliasPath : archivePath;
    const localPath = localArchivePath
      ? `/${encodeArchivePath(localArchivePath)}`
      : sameOriginAsset
        ? new URL(url).pathname
        : null;
    const category = resource.category ?? identifyAsset(url, asset?.mimeType ?? "").category;
    let expectedMimeType = asset?.mimeType ?? asset?.browserMimeType ?? null;
    if (category === "script") expectedMimeType = "text/javascript";
    else if (path.posix.extname(new URL(url).pathname).toLowerCase() === ".wasm") {
      expectedMimeType = "application/wasm";
    } else if (isManifestAsset(url, expectedMimeType)) {
      expectedMimeType = "application/manifest+json";
    }

    let reason: string | null = null;
    let servedMimeType: string | null = null;
    if (aliasPath && conflictingAliasPaths.has(aliasPath)) {
      reason = "ROOT_ALIAS_CONFLICT";
    } else if (!sameOriginAsset && !archivePath) {
      reason = "EXTERNAL_RESOURCE_NOT_ARCHIVED";
    } else if (!localArchivePath || !files.has(localArchivePath)) {
      reason = "ASSET_NOT_IN_ARCHIVE";
    } else {
      servedMimeType = archiveMimeType(localArchivePath);
      if (expectedMimeType && !mimeTypeMatches(expectedMimeType, servedMimeType)) {
        reason = "MIME_TYPE_MISMATCH";
      }
    }
    return {
      url: resource.url,
      localPath,
      expectedMimeType,
      servedMimeType,
      status: reason ? "unavailable" as const : "available" as const,
      reason
    };
  });
  const backendDependencies = archivedPages.flatMap((page) => {
    if (!page.path) return [];
    const entry = files.get(page.path);
    if (!entry || !("data" in entry)) return [];
    return findBackendDependentForms(
      new TextDecoder().decode(entry.data),
      page.url,
      page.path
    );
  });
  const unavailableCriticalUrls = new Set(localAssetChecks
    .filter((check) => check.status !== "available")
    .map((check) => normalizedUrl(check.url, check.url))
    .filter((url): url is string => Boolean(url)));
  const unlistedUnavailableDependencies = javascriptRewriteWarnings.filter((warning) =>
    warning.reason === "JAVASCRIPT_DEPENDENCY_UNAVAILABLE" &&
    warning.dependencyUrl !== undefined &&
    !unavailableCriticalUrls.has(warning.dependencyUrl)
  ).length;
  const pagesWithHtml = archivedPages.filter((page) => page.path !== null).length;
  const startPageIncluded = files.has("index.html");
  const runtimeBehaviorTested = false;
  const unavailableCriticalResourceCount = localAssetChecks.filter((check) => check.status !== "available").length +
    unlistedUnavailableDependencies;
  const structuralChecksPassed = javascriptRewriteWarnings.length === 0 &&
    startPageIncluded &&
    pagesWithHtml === archivedPages.length &&
    unavailableCriticalResourceCount === 0 &&
    runtimeAssetAliasConflicts.length === 0 &&
    runtimeNextImageMappingConflicts.length === 0 &&
    runtimePageRouteConflicts.length === 0;

  const assetRoot = path.resolve(artifactsPath, `${run.id}-assets`);
  const artifactsRoot = path.resolve(artifactsPath);
  let unmappedAssets = 0;
  if (assetRoot.startsWith(`${artifactsRoot}${path.sep}`) && fs.existsSync(assetRoot)) {
    const addUnmapped = (directory: string, relativeDirectory: string) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const absolute = path.join(directory, entry.name);
        const relative = path.join(relativeDirectory, entry.name).replaceAll("\\", "/");
        if (entry.isDirectory()) {
          addUnmapped(absolute, relative);
        } else if (entry.isFile() && !mappedAssetPaths.has(path.resolve(absolute))) {
          const archivePath = `assets/unmapped/${relative}`;
          if (!files.has(archivePath)) {
            files.set(archivePath, { filePath: absolute });
            unmappedAssets++;
          }
        }
      }
    };
    addUnmapped(assetRoot, "");
  }

  const manifest = {
    format: "scrawler-crawl-archive-v1",
    crawlRun: {
      id: run.id,
      projectId: run.projectId,
      status: run.status,
      startedAt: run.startedAt,
      completedAt: run.completedAt,
      maxPages: run.maxPages,
      maxDepth: run.maxDepth,
      pagesCrawled: run.pagesCrawled
    },
    offlineReadiness: {
      startPageIncluded,
      capturedPages: archivedPages.length,
      pagesWithHtml,
      criticalResources: criticalResources.length,
      availableCriticalResources: criticalResources.length - unavailableCriticalResourceCount,
      unavailableCriticalResources: unavailableCriticalResourceCount,
      structuralChecksPassed,
      unavailableRuntimeAssetPaths: runtimeAssetAliasConflicts.length + runtimeNextImageMappingConflicts.length,
      unavailableRuntimePageRoutes: runtimePageRouteConflicts.length,
      readyForLocalBrowsing: runtimeBehaviorTested && structuralChecksPassed,
      pageLimitReached: run.pagesCrawled >= run.maxPages,
      runtimeBehaviorTested
    },
    pages: archivedPages,
    assets: archivedAssets,
    localAssetChecks,
    backendDependencies,
    runtimeNextImageMappings,
    runtimeNextImageMappingConflicts,
    runtimeImageMappings,
    runtimePageRoutes,
    runtimePageRouteConflicts,
    staticServerLimitations: [
      {
        feature: "next-rsc-navigation",
        reason: "Captured routes use full-page navigation because a static HTTP server cannot provide Next.js Flight/RSC responses."
      },
      {
        feature: "post-requests",
        reason: "Static HTTP servers do not process POST requests; Server Actions and telemetry endpoints remain backend-dependent."
      }
    ],
    subresourceIntegrity: {
      updatedResources: subresourceIntegrityUpdates
    },
    javascriptRewriteWarnings,
    runtimeAssetAliases: {
      mapped: runtimeAssetAliasesMapped,
      conflicts: runtimeAssetAliasConflicts
    },
    assetReport,
    unmappedAssets,
    limitations: [
      "Serve the extracted directory over HTTP; index.html is the crawl's starting page, including when it redirected.",
      "Runtime JavaScript requests, authenticated content, browser storage, DRM-protected media, and uncaptured lazy resources may still require the original site.",
      "Captured same-origin static assets receive original-root aliases for runtime-composed URLs; alias collisions are listed in runtimeAssetAliases.",
      "Next.js image-optimizer URLs are stored by their full source URL and are not given a shared /_next/image alias because query variants are distinct images.",
      "Form submissions are not executed against a backend by this static archive; see backendDependencies. Runtime APIs may still require the original site.",
      "Structural checks do not execute the archive in a browser; runtimeBehaviorTested is false and readyForLocalBrowsing remains false.",
      "Text assets larger than 50 MiB are included, but are not recursively scanned or rewritten.",
      "Only pages discovered within the crawl's configured same-origin page and depth limits are included."
    ]
  };
  files.set("manifest.json", { data: strToU8(JSON.stringify(manifest, null, 2)) });
  files.set("README.txt", { data: strToU8(
    "Scrawler website archive\n\n" +
    "Serve this folder over HTTP (for example: python -m http.server 8000) and open http://localhost:8000. Opening over file:// can block JavaScript modules and other browser features. The crawl's starting page is at root index.html, including when it redirected; other pages keep their original URL paths.\n" +
    "Pages prefer the original server HTML to preserve the DOM structure expected by page scripts, except when it contains a zero-progress loading state cleared by the settled DOM or the settled DOM contains substantially more rendered content than the raw response. HTML is rewritten and serialized without pretty-printing because whitespace changes can cause React hydration mismatches. Known local references and captured same-origin static asset root paths (including runtime-composed paths) are mapped to archived files. Data/API assets and cross-origin assets do not receive root aliases; runtime scripts may still need original APIs, authentication, or uncaptured resources.\n" +
    "The offline runtime bridge maps captured image requests to local files, converts clicks on captured routes to full-page navigation, and aborts same-origin Next.js RSC prefetch requests instead of returning static-server 404s. POST requests, including Server Actions and telemetry, still require a backend and are not given fake success responses.\n" +
    "Next.js static chunks retain their same-origin /_next/static/... URL when a safe root alias exists, preserving runtime chunk resolution. Next.js image-optimizer variants are mapped by their full URL to distinct local files; they do not share the /_next/image alias. Forms are not submitted to a fabricated offline backend and are listed in manifest.json under backendDependencies; runtime APIs may still require the original backend.\n" +
    "See manifest.json for source URLs, capture status, JavaScript rewrite warnings, runtimeAssetAliases collisions, and limitations. Archive generation performs structural checks only and does not test browser runtime behavior.\n" +
    "Use this archive only for websites you own or are authorized to archive.\n"
  ) });
  return createZipStream(files);
}
