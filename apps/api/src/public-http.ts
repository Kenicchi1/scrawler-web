import http from "node:http";
import https from "node:https";
import { resolvePublicHttpUrl, type PublicHttpUrlResolution } from "./url-safety.js";

export interface PublicHttpRequestOptions {
  method?: string;
  headers?: HeadersInit;
  body?: string | Uint8Array;
  signal?: AbortSignal;
}

type PublicUrlResolver = (input: string) => Promise<PublicHttpUrlResolution>;
type PinnedRequest = (
  resolution: PublicHttpUrlResolution,
  options?: PublicHttpRequestOptions
) => Promise<Response>;

class ResolvedPublicResponse extends Response {
  constructor(response: Response, resolvedUrl: string) {
    super(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers
    });
    this.resolvedUrl = resolvedUrl;
  }

  private readonly resolvedUrl: string;

  override get url(): string {
    return this.resolvedUrl;
  }
}

const retryableStatus = (status: number) =>
  status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
const retryableErrorCodes = new Set(["ECONNRESET", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ECONNREFUSED"]);
export const PUBLIC_HTTP_MAX_RETRY_DELAY_MS = 30_000;

function isRetryableRequestError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  return typeof error.code === "string" && retryableErrorCodes.has(error.code);
}

export function getPublicHttpRetryDelay(response: Response | null, attempt: number): number {
  if (!response) {
    const exponential = 250 * 2 ** Math.max(0, attempt);
    return Math.min(PUBLIC_HTTP_MAX_RETRY_DELAY_MS, exponential * (0.75 + Math.random() * 0.5));
  }
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter) {
    const trimmed = retryAfter.trim();
    const seconds = Number(trimmed);
    const delay = /^\d+(?:\.\d+)?$/.test(trimmed)
      ? seconds * 1000
      : Date.parse(trimmed) - Date.now();
    if (Number.isFinite(delay)) {
      return Math.min(PUBLIC_HTTP_MAX_RETRY_DELAY_MS, Math.max(0, delay));
    }
  }
  const exponential = 250 * 2 ** Math.max(0, attempt);
  return Math.min(PUBLIC_HTTP_MAX_RETRY_DELAY_MS, exponential * (0.75 + Math.random() * 0.5));
}

function waitForRetry(delay: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("REQUEST_ABORTED"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delay);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("REQUEST_ABORTED"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function fetchPublicHttp(
  input: string | URL,
  options: PublicHttpRequestOptions = {}
): Promise<Response> {
  const resolution = await resolvePublicHttpUrl(input.toString());
  return requestPinnedPublicHttp(resolution, options);
}

export async function fetchPublicHttpWithRetries(
  input: string | URL,
  options: PublicHttpRequestOptions = {},
  maxRetries = 2,
  resolve: PublicUrlResolver = (url) => resolvePublicHttpUrl(url),
  request: PinnedRequest = requestPinnedPublicHttp
): Promise<Response> {
  const method = (options.method ?? "GET").toUpperCase();
  const configuredRetries = Number.isFinite(maxRetries) ? Math.floor(maxRetries) : 0;
  const retries = ["GET", "HEAD", "OPTIONS"].includes(method)
    ? Math.max(0, Math.min(5, configuredRetries))
    : 0;

  for (let attempt = 0; ; attempt++) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error("REQUEST_ABORTED");
    }

    let response: Response;
    try {
      const resolution = await resolve(input.toString());
      response = await request(resolution, options);
    } catch (error) {
      if (attempt >= retries || !isRetryableRequestError(error)) throw error;
      await waitForRetry(getPublicHttpRetryDelay(null, attempt), options.signal);
      continue;
    }

    if (!retryableStatus(response.status) || attempt >= retries) return response;
    const delay = getPublicHttpRetryDelay(response, attempt);
    await response.body?.cancel();
    await waitForRetry(delay, options.signal);
  }
}

export async function fetchPublicHttpWithRedirects(
  input: string | URL,
  options: PublicHttpRequestOptions = {},
  maxRedirects = 5,
  resolve: PublicUrlResolver = (url) => resolvePublicHttpUrl(url),
  request: PinnedRequest = requestPinnedPublicHttp
): Promise<Response> {
  let target = new URL(input.toString());
  for (let redirects = 0; redirects <= maxRedirects; redirects++) {
    const resolution = await resolve(target.toString());
    const response = await request(resolution, options);
    if (response.status < 300 || response.status >= 400) {
      return new ResolvedPublicResponse(response, target.toString());
    }
    const location = response.headers.get("location");
    if (!location) return new ResolvedPublicResponse(response, target.toString());
    await response.body?.cancel();
    if (redirects === maxRedirects) throw new Error("TOO_MANY_RESOURCE_REDIRECTS");
    target = new URL(location, target);
  }
  throw new Error("TOO_MANY_RESOURCE_REDIRECTS");
}

export function requestPinnedPublicHttp(
  resolution: PublicHttpUrlResolution,
  options: PublicHttpRequestOptions = {}
): Promise<Response> {
  const candidates = resolution.addresses?.length
    ? resolution.addresses
    : [{ address: resolution.address, family: resolution.family }];

  const attempt = (candidate: { address: string; family: 4 | 6 }): Promise<Response> => {
    const { url } = resolution;
    const { address, family } = candidate;
    const method = options.method ?? "GET";
    const headers: Record<string, string> = {};
    new Headers(options.headers).forEach((value, name) => {
      headers[name] = value;
    });

    return new Promise((resolve, reject) => {
      const requestOptions: http.RequestOptions = {
        method,
        headers,
        signal: options.signal,
        lookup: (_hostname, lookupOptions, callback) => {
          if (lookupOptions.all) {
            callback(null, [{ address, family }]);
          } else {
            callback(null, address, family);
          }
        }
      };
      const handleResponse = (incoming: http.IncomingMessage) => {
        const status = incoming.statusCode;
        if (status === undefined || !Number.isInteger(status) || status < 200 || status > 599) {
          incoming.destroy();
          reject(new Error(`INVALID_UPSTREAM_HTTP_STATUS:${status ?? "missing"}`));
          return;
        }

        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) {
            for (const item of value) responseHeaders.append(name, item);
          } else {
            responseHeaders.append(name, value);
          }
        }
        const hasBody = method.toUpperCase() !== "HEAD" && status !== 204 && status !== 205 && status !== 304;
        const body = hasBody
          ? new ReadableStream<Uint8Array>({
            start(controller) {
              incoming.on("data", (chunk: Buffer | string) => {
                controller.enqueue(typeof chunk === "string" ? new TextEncoder().encode(chunk) : new Uint8Array(chunk));
              });
              incoming.on("end", () => controller.close());
              incoming.on("error", (error) => controller.error(error));
            },
            cancel() {
              incoming.destroy();
            }
          })
          : null;
        for (const [name, value] of responseHeaders.entries()) {
          if (["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"].includes(name)) {
            responseHeaders.delete(name);
          }
        }
        if (!hasBody) incoming.resume();
        resolve(new Response(body, {
          status,
          statusText: incoming.statusMessage,
          headers: responseHeaders
        }));
      };

      const request = url.protocol === "https:"
        ? https.request(url, requestOptions, handleResponse)
        : http.request(url, requestOptions, handleResponse);
      request.on("error", reject);
      if (options.body !== undefined) request.write(options.body);
      request.end();
    });
  };

  return (async () => {
    let lastError: unknown = null;
    for (const candidate of candidates) {
      if (options.signal?.aborted) throw options.signal.reason ?? new Error("REQUEST_ABORTED");
      try {
        return await attempt(candidate);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error("PUBLIC_HTTP_CONNECTION_FAILED");
  })();
}
