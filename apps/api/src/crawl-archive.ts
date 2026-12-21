import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { strToU8, Zip, ZipPassThrough } from "fflate";
import { init as initializeModuleLexer, parse as parseModule } from "es-module-lexer";
import { parse, serialize, type DefaultTreeAdapterMap } from "parse5";
import { format } from "prettier";
import type { CrawlAsset, CrawlAssetReport, CrawledPage, CrawlRun } from "@extractor/shared";
import { findUniqueAssetFallbacks, identifyAsset } from "./asset-intelligence.js";

const MAX_TEXT_REWRITE_BYTES = 50 * 1024 * 1024;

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
  return [root, segments.join("/")].filter(Boolean).join("/");
}

function pageArchivePath(url: string): string {
  return urlArchivePath(url, "", true);
}

function assetArchivePath(url: string): string {
  const parsed = new URL(url);
  return urlArchivePath(url, `assets/${safeSegment(parsed.host)}`, false);
}

function runtimeAssetAliasPath(input: string): string {
  const url = new URL(input);
  const segments = url.pathname.split("/").filter(Boolean).map(safeSegment);
  if (segments.length === 0 || url.pathname.endsWith("/")) segments.push("index.asset");
  return segments.join("/");
}

export function crawlPageArchivePath(url: string): string {
  return pageArchivePath(url);
}

export function crawlAssetArchivePath(url: string): string {
  return assetArchivePath(url);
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
  const runtimeAssetAliasConflicts: Array<{
    path: string;
    urls: string[];
    reason: "PAGE_PATH_CONFLICT" | "ASSET_PATH_CONFLICT" | "RESERVED_PATH_CONFLICT";
  }> = [];
  let runtimeAssetAliasesMapped = 0;
  const pageKeys = pages.map((page) => crawlPageKey(page.url));

  for (const asset of assets) {
    const aliases = [asset.url, asset.canonicalUrl, asset.finalUrl]
      .filter((url): url is string => Boolean(url))
      .map((url) => normalizedUrl(url, asset.url))
      .filter((url): url is string => Boolean(url));
    for (const alias of aliases) inventoryByUrl.set(alias, asset);
    if (asset.category === "data") aliases.forEach((alias) => preservedAssetUrls.add(alias));

    let archivePath: string | null = null;
    const storagePath = asset.storagePath
      ? safeArtifactPath(artifactsPath, path.resolve(artifactsPath, asset.storagePath))
      : null;
    const archiveUrl = normalizedUrl(asset.canonicalUrl || asset.url, asset.url);
    if (asset.downloadStatus === "downloaded" && storagePath && archiveUrl) {
      try {
        const candidatePath = assetArchivePath(archiveUrl);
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

  const pageOrigins = new Set(pages.map((page) => new URL(page.url).origin));
  const runtimeAliasCandidates = new Map<string, { archivePath: string; urls: Set<string>; conflict: boolean }>();
  const runtimeAliasCategories = new Set(["stylesheet", "script", "image", "font", "media", "model"]);
  for (const [url, archivePath] of assetPaths) {
    const asset = inventoryByUrl.get(url);
    if (!asset || !runtimeAliasCategories.has(asset.category)) continue;
    const parsedUrl = new URL(url);
    if (!pageOrigins.has(parsedUrl.origin)) continue;
    const aliasPath = runtimeAssetAliasPath(url);
    const existing = runtimeAliasCandidates.get(aliasPath);
    if (existing) {
      existing.urls.add(url);
      if (existing.archivePath !== archivePath) existing.conflict = true;
    } else {
      runtimeAliasCandidates.set(aliasPath, { archivePath, urls: new Set([url]), conflict: false });
    }
  }

  const reservedPaths = new Set([
    ...pagePaths.values(),
    "README.txt",
    "manifest.json",
    ...pages.map((_page, index) => `screenshots/page-${String(index + 1).padStart(3, "0")}.png`)
  ]);
  for (const [aliasPath, candidate] of runtimeAliasCandidates) {
    if (reservedPaths.has(aliasPath)) {
      runtimeAssetAliasConflicts.push({
        path: aliasPath,
        urls: [...candidate.urls],
        reason: [...pagePaths.values()].includes(aliasPath) ? "PAGE_PATH_CONFLICT" : "RESERVED_PATH_CONFLICT"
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
    if (!entry || files.has(aliasPath)) {
      runtimeAssetAliasConflicts.push({
        path: aliasPath,
        urls: [...candidate.urls],
        reason: "ASSET_PATH_CONFLICT"
      });
      continue;
    }
    files.set(aliasPath, entry);
    runtimeAssetAliasesMapped++;
  }

  pages.forEach((page, index) => {
    const pageKey = pageKeys[index];
    for (const resourceUrl of page.assetUrls) {
      const normalized = normalizedUrl(resourceUrl, page.url);
      if (!normalized || assetPaths.has(normalized) || inventoryByUrl.has(normalized)) continue;
      try {
        const source = crawlAssetPath(artifactsPath, run.id, pageKey, normalized);
        const archivePath = assetArchivePath(normalized);
        if (addFile(files, archivePath, source)) {
          assetPaths.set(normalized, archivePath);
          mappedAssetPaths.add(path.resolve(source));
        }
      } catch {
        // Invalid resource URLs remain listed in the page manifest without a local file.
      }
    }
  });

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
        assetPaths,
        unavailableAssetUrls,
        preservedAssetUrls
      );
      files.set(pagePath, {
        data: strToU8(await format(rewrittenHtml, { parser: "html", embeddedLanguageFormatting: "off" }))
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
          data: strToU8(rewriteCss(contents, sourceUrl, archivePath, pagePaths, assetPaths, new Set(), preservedAssetUrls))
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
        const rewritten = await rewriteJavaScriptModules(contents, sourceUrl, archivePath, assetPaths, preservedAssetUrls);
        if (rewritten === null) {
          files.set(archivePath, {
            data: strToU8(rewriteKnownAssetPaths(contents, sourceUrl, assetPaths, true, [], preservedAssetUrls))
          });
          javascriptRewriteWarnings.push({ url: sourceUrl, reason: "JAVASCRIPT_PARSE_FAILED" });
        } else {
          files.set(archivePath, { data: strToU8(rewritten) });
        }
      } else if (extension === ".m3u8") {
        files.set(archivePath, { data: strToU8(rewriteHlsManifest(contents, url, archivePath, assetPaths)) });
      } else {
        files.set(archivePath, { data: strToU8(rewriteDashManifest(contents, url, archivePath, assetPaths)) });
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

  const criticalAssetCategories = new Set(["stylesheet", "script", "image", "font", "media"]);
  const criticalResources = archivedPages.flatMap((page) => page.resources)
    .filter((resource) => {
      const url = normalizedUrl(resource.url, resource.url);
      const category = resource.category ?? (url ? identifyAsset(url).category : "unknown");
      return criticalAssetCategories.has(category);
    });
  const unavailableCriticalUrls = new Set(criticalResources
    .filter((resource) => resource.path === null)
    .map((resource) => normalizedUrl(resource.url, resource.url))
    .filter((url): url is string => Boolean(url)));
  const unlistedUnavailableDependencies = javascriptRewriteWarnings.filter((warning) =>
    warning.reason === "JAVASCRIPT_DEPENDENCY_UNAVAILABLE" &&
    warning.dependencyUrl !== undefined &&
    !unavailableCriticalUrls.has(warning.dependencyUrl)
  ).length;
  const pagesWithHtml = archivedPages.filter((page) => page.path !== null).length;
  const startPageIncluded = files.has("index.html");
  const runtimeBehaviorTested = false;
  const structuralChecksPassed = javascriptRewriteWarnings.length === 0 &&
    startPageIncluded &&
    pagesWithHtml === archivedPages.length &&
    criticalResources.every((resource) => resource.path !== null) &&
    runtimeAssetAliasConflicts.length === 0;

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
      availableCriticalResources: criticalResources.filter((resource) => resource.path !== null).length,
      unavailableCriticalResources: criticalResources.filter((resource) => resource.path === null).length +
        unlistedUnavailableDependencies,
      structuralChecksPassed,
      unavailableRuntimeAssetPaths: runtimeAssetAliasConflicts.length,
      readyForLocalBrowsing: runtimeBehaviorTested && structuralChecksPassed,
      pageLimitReached: run.pagesCrawled >= run.maxPages,
      runtimeBehaviorTested
    },
    pages: archivedPages,
    assets: archivedAssets,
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
      "Structural checks do not execute the archive in a browser; runtimeBehaviorTested is false and readyForLocalBrowsing remains false.",
      "Text assets larger than 50 MiB are included, but are not recursively scanned or rewritten.",
      "Only pages discovered within the crawl's configured same-origin page and depth limits are included."
    ]
  };
  files.set("manifest.json", { data: strToU8(JSON.stringify(manifest, null, 2)) });
  files.set("README.txt", { data: strToU8(
    "Scrawler website archive\n\n" +
    "Serve this folder over HTTP (for example: python -m http.server 8000) and open http://localhost:8000. Opening over file:// can block JavaScript modules and other browser features. The crawl's starting page is at root index.html, including when it redirected; other pages keep their original URL paths.\n" +
    "Pages prefer the original server HTML to preserve the DOM structure expected by page scripts, except when it contains a zero-progress loading state cleared by the settled DOM or the settled DOM contains substantially more rendered content than the raw response. HTML is formatted without reformatting inline scripts, and known local references plus captured same-origin static asset root paths (including runtime-composed paths) are mapped to archived files. Data/API assets and cross-origin assets do not receive root aliases; runtime scripts may still need original APIs, authentication, or uncaptured resources.\n" +
    "See manifest.json for source URLs, capture status, JavaScript rewrite warnings, runtimeAssetAliases collisions, and limitations. Archive generation performs structural checks only and does not test browser runtime behavior.\n" +
    "Use this archive only for websites you own or are authorized to archive.\n"
  ) });
  return createZipStream(files);
}
