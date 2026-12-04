// Shared zero-dependency GitHub API client, environment sanitizer, and
// rate-limit backoff helpers for watch-pr tools (`watch-pr.mjs`, `pr-threads.mjs`,
// and `watch-run.mjs`).
//
// For github.com reads, resolves the configured GitHub CLI's token once via
// `<cli> auth token --hostname github.com` (with ambient GH_TOKEN/GITHUB_TOKEN
// stripped) and talks to api.github.com over keep-alive `node:https`.
// Falls back cleanly to `<cli> api` for non-github.com hosts (`GH_HOST`),
// custom wrappers where token lookup fails, and all GraphQL mutations.
// Plain `gh` handles REST itself so a wrapper can route by repository.

import { spawn } from "node:child_process";
import http from "node:http";
import https from "node:https";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

/** Consecutive failed polls before a watcher gives up. */
export const MAX_QUERY_FAILURES = 5;
/** Default and mandatory minimum polling interval (seconds) for GitHub API watchers. */
export const DEFAULT_INTERVAL_SECONDS = 60;
export const MIN_INTERVAL_SECONDS = 30;
/**
 * Per-request timeout (30s), shared with `gh` and `depot` subprocesses because
 * both CLIs leave Go `http.Client.Timeout` unset (`cli/go-gh` `pkg/api/http_client.go:129`,
 * `depot/cli` `pkg/api/api.go:173` + `pkg/api/dialer.go:25-27,47` 30s `DefaultHTTPDialer`).
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const RULESETS_PLAN_LIMIT = /upgrade to github pro|make this repository public/i;
const HEARTBEAT_SECONDS = 300;
/** Bounded in-memory ETag cache size per client instance (protects long-running watchers). */
const MAX_ETAG_CACHE_ENTRIES = 128;
const DEFAULT_API_BASE_URL = "https://api.github.com";
const MAX_REDIRECTS = 5;
const USER_AGENT = "pi-pstack-watch-pr";
const GITHUB_API_VERSION = "2022-11-28";

/** Clamps any positive polling interval below the mandatory minimum up to `MIN_INTERVAL_SECONDS`. */
export const clampInterval = (seconds) => Math.max(MIN_INTERVAL_SECONDS, seconds);

export function createProgressLogger(log, elapsed) {
  let progress, lastProgressAt;
  return (line) => {
    const now = elapsed();
    if (line !== progress) log(line);
    else if (now - lastProgressAt >= HEARTBEAT_SECONDS) log(`${line} (${Math.floor(now)} s elapsed)`);
    else return;
    progress = line;
    lastProgressAt = now;
  };
}

/** A GitHub API or CLI request that failed. `retryable` is false when repeating it cannot help. */
export class QueryError extends Error {
  constructor(message, { retryable = true, rateLimit, status, sso, authError = false } = {}) {
    super(message);
    this.name = "QueryError";
    this.retryable = retryable;
    this.rateLimit = rateLimit;
    this.status = status;
    this.sso = sso;
    this.authError = authError;
  }
}

/** URL-encodes each slash-separated segment of a GitHub ref or path parameter. */
export const segment = (value) => value.split("/").map(encodeURIComponent).join("/");

/** Bot logins end in `[bot]` in REST and not in GraphQL; compare without it. */
export const login = (value) => (value ?? "").replace(/\[bot\]$/, "").toLowerCase();

/**
 * Builds the child environment for invoking a GitHub CLI executable.
 * Strips ambient `GH_TOKEN` and `GITHUB_TOKEN` so account-routing wrappers
 * (`gh-work`, `gh-personal`) always authenticate with their own selected account.
 */
export function sanitizedEnv(baseEnv = process.env) {
  const env = { ...baseEnv, NO_COLOR: "1" };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  return env;
}

/** Finish in-flight reads together before deciding whether and when to poll again. */
export async function readTogether(reads) {
  const results = await Promise.allSettled(reads);
  const errors = results.filter((result) => result.status === "rejected").map((result) => result.reason);
  if (errors.length) {
    const terminal = errors.find((error) => !(error instanceof QueryError) || !error.retryable);
    const limits = errors.filter((error) => error.rateLimit);
    // Preserve the longest reported pause when more than one request was limited.
    const latest = limits.reduce((last, error) => !last ||
      error.rateLimit.notBefore > last.rateLimit.notBefore ? error : last, null);
    const auth = errors.find((error) => error.authError);
    throw terminal ?? latest ?? auth ?? errors[0];
  }
  return results.map((result) => result.value);
}

function parseJSON(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function normalizeHeaders(rawHeaders) {
  const headers = new Map();
  for (const [key, value] of Object.entries(rawHeaders ?? {})) {
    if (value === undefined) continue;
    headers.set(key.toLowerCase(), Array.isArray(value) ? value.join(", ") : String(value));
  }
  return headers;
}

export function responsePages(stdout) {
  // `gh api --include --paginate --jq .` prints each response's status and
  // headers, then one JSON value and a newline for each successful page.
  const blocks = stdout.split(/^(?=HTTP\/[\d.]+ \d{3}\b)/m);
  return blocks.filter(Boolean).map((block) => {
    const [head, ...body] = block.split(/\r?\n\r?\n/);
    const [line, ...fields] = head.split(/\r?\n/);
    const headers = new Map(fields.map((field) => {
      const colon = field.indexOf(":");
      return [field.slice(0, colon).toLowerCase(), field.slice(colon + 1).trim()];
    }));
    return { status: Number(/^HTTP\/[\d.]+ (\d{3})\b/.exec(line)?.[1]), headers, body: parseJSON(body.join("\n\n")) };
  });
}

function headerTime(value, from = 0) {
  if (!/^\d+$/.test(value ?? "")) return;
  const time = from + Number(value) * 1000;
  if (Number.isFinite(new Date(time).getTime())) return time;
}

function retryAfterTime(value, now) {
  const delta = headerTime(value, now);
  if (delta !== undefined) return delta;
  if (!value) return undefined;
  const parsed = Date.parse(value);
  if (Number.isFinite(parsed)) return parsed;
}

/**
 * Detects GitHub SAML SSO enforcement responses (`X-GitHub-SSO` / SAML 403 /
 * GraphQL SAML `FORBIDDEN`), distinct from `401` auth expiration and rate limits.
 */
export function samlSsoOf({ status, headers, body }, graphqlErrors = []) {
  const ssoHeader = headers.get("x-github-sso") ?? "";
  const url = /\burl=([^\s;,]+)/i.exec(ssoHeader)?.[1] ?? null;
  const required = /\brequired\b/i.test(ssoHeader);
  const messages = [body?.message, ...graphqlErrors.map((error) => error.message)].filter(Boolean);
  const samlMessage = messages.find((message) => /\bsaml\b/i.test(message));
  const isSaml = (status === 403 && (required || Boolean(samlMessage))) ||
    (graphqlErrors.length > 0 && (Boolean(samlMessage) ||
      (required && graphqlErrors.some((error) => error.type === "FORBIDDEN"))));
  if (!isSaml) return undefined;
  return { url, header: ssoHeader || null, message: samlMessage ?? messages[0] ?? null };
}

export function rateLimitOf({ status, headers, body }, graphqlErrors = [], now = Date.now()) {
  if (status !== 403 && status !== 429 && !(status === 200 && graphqlErrors.length)) return;
  if (samlSsoOf({ status, headers, body }, graphqlErrors)) return;
  const reset = headers.get("x-ratelimit-remaining") === "0"
    ? headerTime(headers.get("x-ratelimit-reset")) : undefined;
  const after = retryAfterTime(headers.get("retry-after"), now);
  const messages = [body?.message, ...graphqlErrors.map((error) => error.message)];
  const primaryMessage = /^API rate limit exceeded\b/i.test(body?.message ?? "");
  const secondary = messages.some((message) => /\b(?:secondary rate limit|abuse detection)\b/i.test(message ?? "")) ||
    ((status === 403 || status === 429) && after !== undefined && reset === undefined && !primaryMessage);
  // A plain 403 can also mean insufficient permissions, even when quota is low.
  const quotaError = graphqlErrors.some((error) => error.type === "RATE_LIMITED") ||
    primaryMessage || status === 429;
  if (!secondary && !quotaError) return;
  if (!secondary && reset === undefined && after === undefined) return;
  const kind = secondary ? "secondary" : reset !== undefined ? "primary" : null;
  // GitHub asks for at least one minute when a secondary limit has no deadline.
  const notBefore = Math.max(reset ?? -Infinity, after ?? -Infinity);
  return { kind, notBefore: notBefore === -Infinity ? now + 60_000 : notBefore };
}

/** Human-readable description of a rate-limit deadline. */
export function formatRateLimit({ kind, notBefore }) {
  return `GitHub ${kind ? `${kind} ` : ""}rate limit; retry no earlier than ${new Date(notBefore).toISOString()}`;
}

/**
 * Sleeps until `elapsedDeadline` (in seconds from watcher start) or until
 * `remaining()` hits 0. Clamps each `setTimeout` call to Node's signed 32-bit
 * timer limit so long waits never collapse to 1 ms.
 */
export async function waitUntilElapsed(elapsedDeadline, { elapsed, remaining, sleep = delay }) {
  let seconds;
  while ((seconds = Math.min(elapsedDeadline - elapsed(), remaining())) > 0) {
    await sleep(Math.min(Math.ceil(1000 * seconds), 2 ** 31 - 1));
  }
}

/**
 * Shared retry and rate-limit backoff state machine for polling scripts.
 * Tracks ordinary consecutive failures, bounded single auth-recovery retries,
 * and repeated secondary rate-limit exponential backoff separately.
 */
export function createRateLimitBackoff({ interval, maxFailures = MAX_QUERY_FAILURES, now = () => Date.now() }) {
  let failures = 0;
  let authFailures = 0;
  let secondaryFailures = 0;
  let previousSecondaryWait = 0;

  return {
    reset() {
      failures = 0;
      authFailures = 0;
      secondaryFailures = 0;
      previousSecondaryWait = 0;
    },

    /**
     * Evaluates a rate-limited QueryError and returns either:
     * - `{ action: "abort", kind: "queryFailed" | "timeout", description, message }`
     * - `{ action: "wait", description, waitSeconds }`
     */
    onRateLimit(rateLimit, { once = false, timedOut = false, timeout = 0 } = {}) {
      const description = formatRateLimit(rateLimit);
      if (once) return { action: "abort", kind: "queryFailed", description, message: `GitHub query failed: ${description}` };
      if (timedOut) return { action: "abort", kind: "timeout", description, message: `timed out after ${timeout} s; ${description}` };
      const untilReset = (rateLimit.notBefore - now()) / 1000;
      let waitSeconds = untilReset > 0 ? untilReset : interval;
      if (rateLimit.kind === "secondary") {
        // GitHub asks for exponential backoff and a separate stop on repeated secondary limits.
        if (++secondaryFailures >= maxFailures) {
          return {
            action: "abort",
            kind: "queryFailed",
            description,
            message: `GitHub query failed: ${description}; hit ${secondaryFailures} secondary limits`,
          };
        }
        waitSeconds = previousSecondaryWait = Math.max(waitSeconds, previousSecondaryWait * 2);
      }
      return { action: "wait", description, waitSeconds };
    },

    /**
     * Evaluates a non-rate-limit QueryError and returns either:
     * - `{ action: "abort", kind: "queryFailed" | "timeout", message }`
     * - `{ action: "retry", failures, maxFailures, authRetry? }`
     */
    onFailure(error, { once = false, timedOut = false, timeout = 0 } = {}) {
      if (error.authError) {
        authFailures++;
        const gaveUp = !error.retryable || once || authFailures > 1;
        if (gaveUp || timedOut) {
          const reason = gaveUp
            ? "GitHub query failed"
            : `timed out after ${timeout} s; GitHub query failed`;
          return {
            action: "abort",
            kind: gaveUp ? "queryFailed" : "timeout",
            message: `${reason}: ${error.message}`,
          };
        }
        return { action: "retry", failures: authFailures, maxFailures: 1, authRetry: true };
      }
      failures++;
      const gaveUp = !error.retryable || once || failures >= maxFailures;
      if (gaveUp || timedOut) {
        const reason = gaveUp
          ? `GitHub query failed${failures > 1 ? ` ${failures} times in a row` : ""}`
          : `timed out after ${timeout} s; GitHub query failed`;
        return {
          action: "abort",
          kind: gaveUp ? "queryFailed" : "timeout",
          message: `${reason}: ${error.message}`,
        };
      }
      return { action: "retry", failures, maxFailures };
    },
  };
}

/** Extracts the `rel="next"` URL from an RFC 8288 `Link` header, or null if absent. */
function nextPageLink(headers) {
  const link = headers.get("link");
  if (!link) return null;
  for (const part of link.split(",")) {
    const match = /<([^>]+)>/.exec(part);
    if (!match) continue;
    if (/;\s*rel=(?:"next"|next)(?:\s*;|\s*$)/i.test(part.slice(match.index + match[0].length))) {
      return match[1];
    }
  }
  return null;
}

/** Returns true when a REST response's `Link` header advertises a next page. */
function hasNextPageLink(headers) {
  return nextPageLink(headers) !== null;
}

/** GitHub REST `per_page` size for a request path (defaults to GitHub's 30). */
function perPageOf(path) {
  try {
    const raw = new URL(path, "https://api.github.invalid/").searchParams.get("per_page");
    if (raw && /^\d+$/.test(raw)) return Number(raw);
  } catch {
    // Fall back to GitHub's default page size when the path cannot be parsed.
  }
  return 30;
}

/**
 * Returns true when a single-page REST response can safely be revalidated with
 * `If-None-Match` on subsequent polls without risking missed later pages.
 */
function isCacheableRestResponse(path, paginate, pages) {
  if (pages.length !== 1) return false;
  const page = pages[0];
  if (page.status !== 200 || page.body === undefined) return false;
  const etag = page.headers.get("etag")?.trim();
  if (!etag) return false;
  if (!paginate) return true;
  if (hasNextPageLink(page.headers)) return false;
  // A bare JSON array at exact page capacity has no `total_count` in page 1, so
  // an item appended onto page 2 could leave page 1's ETag unchanged.
  if (Array.isArray(page.body) && page.body.length >= perPageOf(path)) return false;
  return true;
}

/** Returns true when a GraphQL document is a mutation (must stay on CLI and never retry). */
function isGraphqlMutation(query) {
  const stripped = String(query ?? "").replace(/^(?:\s|#[^\r\n]*(?:\r?\n|$))*/g, "");
  return /^mutation\b/.test(stripped);
}

/** Returns true when `token` is a single-line non-empty token safe for an Authorization header. */
function isValidToken(token) {
  return typeof token === "string" && token.length > 0 && !/[\s\x00-\x1f\x7f]/.test(token);
}

/**
 * Finds the next forward-pagination cursor in a GraphQL `data` payload,
 * matching `gh api graphql --paginate` while skipping `pageInfo` blocks that
 * only select backward pagination (`hasPreviousPage` without `hasNextPage`).
 */
function findGraphqlNextCursor(node) {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const cursor = findGraphqlNextCursor(item);
      if (cursor !== null) return cursor;
    }
    return null;
  }
  const pageInfo = node.pageInfo;
  if (pageInfo && typeof pageInfo === "object" && typeof pageInfo.hasNextPage === "boolean") {
    if (pageInfo.hasNextPage && typeof pageInfo.endCursor === "string" && pageInfo.endCursor.length > 0) {
      return pageInfo.endCursor;
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "pageInfo") continue;
    const cursor = findGraphqlNextCursor(value);
    if (cursor !== null) return cursor;
  }
  return null;
}

function firstLine(text, maxLength = 240) {
  return String(text ?? "").trim().split(/\r?\n/, 1)[0].slice(0, maxLength);
}

function formatSamlMessage(sso, fallback) {
  const detail = firstLine(sso.message || fallback);
  const urlPart = sso.url ? ` (${sso.url})` : "";
  return `GitHub SAML SSO authorization required${urlPart}${detail ? `: ${detail}` : ""}`;
}

/**
 * Low-level GitHub client sharing `GH_TOKEN`/`GITHUB_TOKEN` stripping,
 * keep-alive `node:https` reads for `github.com` (with one-time token lookup
 * via `<executable> auth token --hostname github.com`), clean CLI fallback for
 * enterprise hosts/custom wrappers/mutations, in-memory ETag (`If-None-Match`)
 * revalidation for single-page REST reads, single bounded `401` token-refresh
 * recovery on reads, SAML SSO diagnostics, and rate-limit error classification.
 *
 * @param {string} executable GitHub CLI name on PATH, or a path to it.
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   apiBaseUrl?: string,
 *   agent?: import("node:https").Agent | import("node:http").Agent,
 *   timeoutMs?: number,
 *   cliTimeoutMs?: number,
 * }} [options]
 */
export function createGhClient(executable, {
  env = process.env,
  apiBaseUrl,
  agent: providedAgent,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  cliTimeoutMs = timeoutMs,
} = {}) {
  const baseUrl = new URL(apiBaseUrl ?? DEFAULT_API_BASE_URL);
  const baseHref = baseUrl.href.endsWith("/") ? baseUrl.href : `${baseUrl.href}/`;
  const ghHost = env.GH_HOST?.trim().toLowerCase();
  const httpsEligible = Boolean(apiBaseUrl) || !ghHost || ghHost === "github.com";
  const plainGh = basename(executable) === "gh";

  const etagCache = new Map();
  let transport = httpsEligible ? null : "cli";
  let activeToken = null;
  let pendingTokenRefresh = false;
  let initPromise = null;
  let refreshPromise = null;
  let ownedAgent = null;

  function getAgent() {
    if (providedAgent) return providedAgent;
    if (!ownedAgent) {
      ownedAgent = baseUrl.protocol === "http:"
        ? new http.Agent({ keepAlive: true })
        : new https.Agent({ keepAlive: true });
    }
    return ownedAgent;
  }

  function rememberEtag(key, entry) {
    etagCache.delete(key);
    if (etagCache.size >= MAX_ETAG_CACHE_ENTRIES) {
      etagCache.delete(etagCache.keys().next().value);
    }
    etagCache.set(key, entry);
  }

  function run(args, { input, retryable = true } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(executable, args, {
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        env: sanitizedEnv(env),
        signal: AbortSignal.timeout(cliTimeoutMs),
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
      child.on("error", (error) => reject(error.name === "AbortError"
        ? new QueryError(`GitHub CLI "${executable}" timed out after ${cliTimeoutMs} ms`, { retryable })
        : new QueryError(`cannot run GitHub CLI "${executable}": ${error.message}`, { retryable: false })));
      if (child.stdin) {
        // If the CLI exits early, report its exit status and error output.
        child.stdin.on("error", (error) => {
          if (error.code !== "EPIPE") reject(new QueryError(`cannot write to "${executable}": ${error.message}`, { retryable }));
        });
        child.stdin.end(input);
      }
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  }

  async function fetchToken() {
    const { code, stdout, stderr } = await run(["auth", "token", "--hostname", "github.com"]);
    const token = stdout.trim();
    if (code === 0 && isValidToken(token)) {
      return { ok: true, token };
    }
    return { ok: false, code, detail: firstLine(stderr) };
  }

  function ensureTransport() {
    if (transport !== null) return Promise.resolve(transport);
    if (initPromise) return initPromise;
    initPromise = (async () => {
      const result = await fetchToken();
      if (result.ok) {
        activeToken = result.token;
        transport = "https";
      } else {
        transport = "cli";
      }
      return transport;
    })().finally(() => {
      initPromise = null;
    });
    return initPromise;
  }

  function refreshToken(failedToken, { retryPoll = false } = {}) {
    if (activeToken && activeToken !== failedToken) {
      return Promise.resolve({ ok: true, changed: true, token: activeToken });
    }
    if (refreshPromise && refreshPromise.forToken === failedToken) {
      return refreshPromise.promise;
    }
    const promise = (async () => {
      const result = await fetchToken();
      if (!result.ok) {
        return { ok: false, changed: false, code: result.code, detail: result.detail };
      }
      const changed = result.token !== failedToken;
      if (changed) {
        activeToken = result.token;
        etagCache.clear();
      }
      return { ok: true, changed, token: activeToken };
    })().finally(() => {
      if (refreshPromise?.promise === promise) refreshPromise = null;
    });
    refreshPromise = { forToken: failedToken, promise, retryPoll };
    return promise;
  }

  function requestOnce(url, { method = "GET", token, headers: extraHeaders = {}, body } = {}, redirectCount = 0) {
    return new Promise((resolve, reject) => {
      const mod = url.protocol === "http:" ? http : https;
      const headers = {
        "User-Agent": USER_AGENT,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": GITHUB_API_VERSION,
        "Accept-Encoding": "gzip, deflate, br",
        ...extraHeaders,
      };
      if (token && url.origin === baseUrl.origin) {
        headers.Authorization = `Bearer ${token}`;
      }
      const payload = body === undefined ? null : Buffer.from(body, "utf8");
      if (payload !== null) {
        headers["Content-Type"] = "application/json; charset=utf-8";
        headers["Content-Length"] = String(payload.length);
      }

      let settled = false;
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        fn(value);
      };

      const req = mod.request(url, {
        method,
        agent: getAgent(),
        headers,
      }, (res) => {
        const status = res.statusCode ?? 0;
        const responseHeaders = normalizeHeaders(res.headers);

        const isRedirect = status === 301 || status === 302 || status === 307 || status === 308;
        const location = responseHeaders.get("location");
        if (isRedirect && location && (method === "GET" || status === 307 || status === 308)) {
          res.resume();
          if (redirectCount >= MAX_REDIRECTS) {
            done(reject, new QueryError(`GitHub API ${method} ${url.pathname} exceeded ${MAX_REDIRECTS} redirects`));
            return;
          }
          let nextUrl;
          try {
            nextUrl = new URL(location, url);
          } catch {
            done(reject, new QueryError(`GitHub API ${method} ${url.pathname} returned invalid redirect location`));
            return;
          }
          if ((nextUrl.protocol !== "https:" && nextUrl.protocol !== "http:") ||
              (url.protocol === "https:" && nextUrl.protocol !== "https:")) {
            done(reject, new QueryError(`GitHub API ${method} ${url.pathname} redirected to disallowed protocol ${nextUrl.protocol}`,
              { retryable: false }));
            return;
          }
          const nextHeaders = nextUrl.origin === baseUrl.origin ? extraHeaders : {};
          done(resolve, requestOnce(nextUrl, { method, token, headers: nextHeaders, body }, redirectCount + 1));
          return;
        }

        if (status === 304 || status === 204) {
          res.resume();
          res.on("end", () => done(resolve, { status, headers: responseHeaders, body: undefined, rawBody: "" }));
          res.on("error", (error) => done(reject, new QueryError(`GitHub API ${method} ${url.pathname} stream error: ${error.message}`)));
          return;
        }

        const encoding = responseHeaders.get("content-encoding")?.toLowerCase().trim();
        let stream = res;
        if (encoding === "gzip" || encoding === "x-gzip") {
          stream = res.pipe(createGunzip());
        } else if (encoding === "deflate") {
          stream = res.pipe(createInflate());
        } else if (encoding === "br") {
          stream = res.pipe(createBrotliDecompress());
        }

        const chunks = [];
        stream.on("data", (chunk) => chunks.push(chunk));
        stream.on("end", () => {
          const rawBody = Buffer.concat(chunks).toString("utf8");
          done(resolve, { status, headers: responseHeaders, body: parseJSON(rawBody), rawBody });
        });
        const onStreamError = (error) => done(reject, new QueryError(
          `GitHub API ${method} ${url.pathname} failed: ${error.message}`,
        ));
        res.on("error", onStreamError);
        if (stream !== res) stream.on("error", onStreamError);
      });

      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`request timed out after ${timeoutMs} ms`));
      });
      req.on("error", (error) => done(reject, new QueryError(
        `GitHub API ${method} ${url.pathname} failed: ${error.message}`,
      )));
      if (payload !== null) req.write(payload);
      req.end();
    });
  }

  function classifyHttpsFailure(response, { label, graphqlErrors = [] }) {
    const sso = samlSsoOf(response, graphqlErrors);
    if (sso) {
      return new QueryError(formatSamlMessage(sso, response.rawBody), {
        retryable: false,
        status: response.status,
        sso,
      });
    }
    if (response.status === 401) {
      const detail = firstLine(response.body?.message || graphqlErrors[0]?.message || response.rawBody);
      return new QueryError(
        `GitHub API ${label} returned HTTP 401${detail ? `: ${detail}` : ""}`,
        { retryable: true, status: 401, authError: true },
      );
    }
    const rateLimit = rateLimitOf(response, graphqlErrors);
    const detail = firstLine(
      graphqlErrors[0]?.message || response.body?.message || response.rawBody,
    );
    const planLimit = response.status === 403 && RULESETS_PLAN_LIMIT.test(detail);
    const retryable = !planLimit &&
      !graphqlErrors.some((error) => ["NOT_FOUND", "FORBIDDEN", "UNAUTHORIZED"].includes(error.type));
    return new QueryError(
      `GitHub API ${label} returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
      { retryable, rateLimit: retryable || planLimit ? rateLimit : undefined, status: response.status },
    );
  }

  async function withHttpsAuth(executeWithToken) {
    let refreshedBeforeRequest = false;
    if (pendingTokenRefresh || refreshPromise) {
      const retryPoll = pendingTokenRefresh || refreshPromise.retryPoll;
      pendingTokenRefresh = false;
      const outcome = await (refreshPromise?.promise ?? refreshToken(activeToken, { retryPoll }));
      if (!outcome.ok) {
        throw new QueryError(
          `GitHub authentication failed: ${executable} auth token --hostname github.com failed (${outcome.detail || `exit ${outcome.code}`})`,
          { retryable: !retryPoll, status: 401, authError: true },
        );
      }
      // Joining the first refresh only uses up the retry if it found a new token.
      refreshedBeforeRequest = retryPoll || outcome.changed;
    }

    const usedToken = activeToken;
    try {
      return await executeWithToken(usedToken);
    } catch (error) {
      if (!(error instanceof QueryError) || error.status !== 401 || !error.authError) {
        throw error;
      }
      if (refreshedBeforeRequest) {
        throw new QueryError(
          `${error.message} (after refreshing token via ${executable})`,
          { retryable: false, status: 401, authError: true },
        );
      }
      if (pendingTokenRefresh && usedToken === activeToken) {
        throw new QueryError(
          `${error.message} (${executable} auth token already checked for this poll)`,
          { retryable: true, status: 401, authError: true },
        );
      }
      const outcome = await refreshToken(usedToken);
      if (outcome.ok && outcome.changed) {
        try {
          return await executeWithToken(outcome.token);
        } catch (retryError) {
          if (retryError instanceof QueryError && retryError.status === 401 && retryError.authError) {
            throw new QueryError(
              `${retryError.message} (after refreshing token via ${executable})`,
              { retryable: false, status: 401, authError: true },
            );
          }
          throw retryError;
        }
      }
      pendingTokenRefresh = true;
      const suffix = outcome.ok
        ? ` (${executable} auth token returned the same token)`
        : ` (${executable} auth token failed${outcome.detail ? `: ${outcome.detail}` : ""})`;
      throw new QueryError(`${error.message}${suffix}`, {
        retryable: true,
        status: 401,
        authError: true,
      });
    }
  }

  function restHttps(path, { paginate = true } = {}) {
    const cacheKey = `${paginate ? "P" : "S"}:${path}`;
    const firstUrl = new URL(path.replace(/^\/+/, ""), baseHref);
    return withHttpsAuth(async (token) => {
      const cached = etagCache.get(cacheKey);
      const firstHeaders = cached ? { "If-None-Match": cached.etag } : {};
      const firstPage = await requestOnce(firstUrl, { method: "GET", token, headers: firstHeaders });
      if (cached && firstPage.status === 304) {
        const refreshedEtag = firstPage.headers.get("etag")?.trim();
        rememberEtag(cacheKey, {
          etag: refreshedEtag || cached.etag,
          value: cached.value,
        });
        return structuredClone(cached.value);
      }
      if (firstPage.status < 200 || firstPage.status >= 300) {
        throw classifyHttpsFailure(firstPage, { label: path });
      }
      if (firstPage.body === undefined) {
        throw new QueryError(`GitHub API ${path} did not return JSON`);
      }

      const pages = [firstPage];
      if (paginate) {
        const seenUrls = new Set([firstUrl.href]);
        let nextHref = nextPageLink(firstPage.headers);
        while (nextHref) {
          let nextUrl;
          try {
            nextUrl = new URL(nextHref, baseHref);
          } catch {
            throw new QueryError(`GitHub API ${path} returned invalid pagination Link`, { retryable: false });
          }
          if (nextUrl.origin !== baseUrl.origin) {
            throw new QueryError(`GitHub API ${path} returned off-origin pagination Link (${nextUrl.origin})`,
              { retryable: false });
          }
          if (seenUrls.has(nextUrl.href)) break;
          seenUrls.add(nextUrl.href);
          const page = await requestOnce(nextUrl, { method: "GET", token });
          if (page.status < 200 || page.status >= 300) {
            throw classifyHttpsFailure(page, { label: path });
          }
          if (page.body === undefined) {
            throw new QueryError(`GitHub API ${path} did not return JSON`);
          }
          pages.push(page);
          nextHref = nextPageLink(page.headers);
        }
      }

      const value = paginate ? pages.map((page) => page.body) : pages[0].body;
      if (isCacheableRestResponse(path, paginate, pages)) {
        rememberEtag(cacheKey, {
          etag: pages[0].headers.get("etag").trim(),
          value: structuredClone(value),
        });
      } else {
        etagCache.delete(cacheKey);
      }
      return value;
    });
  }

  function graphqlHttps(query, variables = {}, { paginate = false } = {}) {
    const graphqlUrl = new URL("graphql", baseHref);
    const baseVariables = {};
    for (const [name, value] of Object.entries(variables)) {
      if (value !== undefined) baseVariables[name] = value;
    }
    return withHttpsAuth(async (token) => {
      const pages = [];
      const seenCursors = new Set();
      let cursor = baseVariables.endCursor;
      for (;;) {
        const pageVariables = cursor === undefined
          ? baseVariables
          : { ...baseVariables, endCursor: cursor };
        const response = await requestOnce(graphqlUrl, {
          method: "POST",
          token,
          body: JSON.stringify({ query, variables: pageVariables }),
        });
        const errors = response.body?.errors;
        const graphqlErrors = Array.isArray(errors) ? errors : [];
        if (response.status < 200 || response.status >= 300 || graphqlErrors.length > 0) {
          throw classifyHttpsFailure(response, { label: "graphql", graphqlErrors });
        }
        if (response.body === undefined) {
          throw new QueryError("GitHub API graphql did not return JSON");
        }
        pages.push(response.body);
        if (!paginate) return response.body;
        const nextCursor = findGraphqlNextCursor(response.body.data);
        if (!nextCursor || seenCursors.has(nextCursor)) break;
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
      return pages;
    });
  }

  async function json(args, { cacheKey, allowAuthRetry = true, input } = {}) {
    const cached = cacheKey ? etagCache.get(cacheKey) : undefined;
    const requestArgs = cached
      ? [...args, "-H", `If-None-Match: ${cached.etag}`, "--include", "--jq", "."]
      : [...args, "--include", "--jq", "."];
    const { code, stdout, stderr } = await run(requestArgs, { input, retryable: allowAuthRetry });
    const pages = responsePages(stdout);
    // `gh api --include --jq .` exits 0 or 1 with an empty body on HTTP 304.
    if (cached && pages.length === 1 && pages[0].status === 304) {
      const refreshedEtag = pages[0].headers.get("etag")?.trim();
      rememberEtag(cacheKey, {
        etag: refreshedEtag || cached.etag,
        value: cached.value,
      });
      return structuredClone(cached.value);
    }
    const response = pages.at(-1);
    const errors = response?.body?.errors;
    const graphqlErrors = args[1] === "graphql" && Array.isArray(errors) ? errors : [];
    if (code !== 0 || graphqlErrors.length) {
      const sso = response && samlSsoOf(response, graphqlErrors);
      if (sso) {
        throw new QueryError(formatSamlMessage(sso, stderr), {
          retryable: false,
          status: response.status,
          sso,
        });
      }
      const detail = firstLine(stderr) || firstLine(response?.body?.message);
      const isAuthError = code === 4 || response?.status === 401;
      if (isAuthError) {
        if (allowAuthRetry) etagCache.clear();
        throw new QueryError(
          `${executable} ${args.slice(0, 2).join(" ")} exited ${code}${detail ? `: ${detail}` : ""}`,
          { retryable: allowAuthRetry, status: response?.status ?? 401, authError: true },
        );
      }
      const rateLimit = allowAuthRetry && response ? rateLimitOf(response, graphqlErrors) : undefined;
      const planLimit = response?.status === 403 && RULESETS_PLAN_LIMIT.test(response.body?.message ?? detail);
      const retryable = allowAuthRetry && !planLimit &&
        !graphqlErrors.some((error) => ["NOT_FOUND", "FORBIDDEN", "UNAUTHORIZED"].includes(error.type));
      const message = planLimit ? firstLine(response.body?.message) || detail : detail;
      throw new QueryError(`${executable} ${args.slice(0, 2).join(" ")} exited ${code}${message ? `: ${message}` : ""}`,
        { retryable, rateLimit: retryable || planLimit ? rateLimit : undefined, status: response?.status });
    }
    if (!pages.length || pages.some((page) => page.body === undefined)) {
      throw new QueryError(`${executable} ${args.slice(0, 2).join(" ")} did not return JSON`, { retryable: allowAuthRetry });
    }
    const paginate = args.includes("--paginate");
    const value = paginate ? pages.map((page) => page.body) : pages[0].body;
    if (cacheKey) {
      if (isCacheableRestResponse(args[1], paginate, pages)) {
        rememberEtag(cacheKey, {
          etag: pages[0].headers.get("etag").trim(),
          value: structuredClone(value),
        });
      } else {
        etagCache.delete(cacheKey);
      }
    }
    return value;
  }

  /** REST API read. With `paginate: true` (default), returns an array of page bodies. */
  async function rest(path, { paginate = true, cliOnly = false } = {}) {
    if (!cliOnly && !plainGh && (await ensureTransport()) === "https") {
      return restHttps(path, { paginate });
    }
    const args = ["api", path];
    if (paginate) args.push("--paginate");
    return json(args, { cacheKey: `${paginate ? "P" : "S"}:${path}` });
  }

  /** REST read of a plain-text response, such as a workflow job or step log. */
  async function text(path) {
    if (!plainGh && (await ensureTransport()) === "https") {
      const url = new URL(path.replace(/^\/+/, ""), baseHref);
      return withHttpsAuth(async (token) => {
        const response = await requestOnce(url, { token });
        if (response.status !== 200) throw classifyHttpsFailure(response, { label: path });
        return response.rawBody;
      });
    }
    const { code, stdout, stderr } = await run(["api", "--allow-escape-sequences", path]);
    if (code !== 0) {
      const message = `${executable} api ${path}: ${firstLine(stderr) || `exit ${code}`}`;
      if (code === 4) throw new QueryError(message, { retryable: true, status: 401, authError: true });
      const httpStatus = /\(HTTP (\d{3})\)/.exec(stderr)?.[1];
      const status = httpStatus === undefined ? undefined : Number(httpStatus);
      throw new QueryError(message, { status, retryable: ![401, 403, 404, 410, 422].includes(status) });
    }
    return stdout;
  }

  /** GraphQL query or mutation. Mutations always use the CLI path and never retry. */
  async function graphql(query, variables = {}, { paginate = false, cliOnly = false } = {}) {
    const mutation = cliOnly || isGraphqlMutation(query);
    if (!mutation && (await ensureTransport()) === "https") {
      return graphqlHttps(query, variables, { paginate });
    }
    const args = ["api", "graphql", "-f", `query=${query}`];
    for (const [name, value] of Object.entries(variables)) {
      if (value === undefined) continue;
      args.push(typeof value === "number" || typeof value === "boolean" ? "-F" : "-f", `${name}=${value}`);
    }
    if (paginate) args.push("--paginate");
    return json(args, { allowAuthRetry: !mutation });
  }

  /** Tears down any keep-alive sockets created by this client. */
  function close() {
    ownedAgent?.destroy();
    ownedAgent = null;
  }

  return { executable, run, json, rest, text, graphql, close };
}
