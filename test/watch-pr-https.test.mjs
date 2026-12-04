// Tests for direct `node:https` GitHub reads (PPS-208) and single bounded `401`
// token-refresh recovery (PPS-207), using a real loopback `node:https` server
// with an ephemeral self-signed TLS certificate.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  QueryError,
  createGhClient,
  createRateLimitBackoff,
  rateLimitOf,
  readTogether,
  samlSsoOf,
} from "../skills/watch-pr/scripts/gh-client.mjs";
import { createGitHub } from "../skills/watch-pr/scripts/github.mjs";

const watchPrScript = fileURLToPath(new URL("../skills/watch-pr/scripts/watch-pr.mjs", import.meta.url));
const watchRunScript = fileURLToPath(new URL("../skills/watch-pr/scripts/watch-run.mjs", import.meta.url));
const prThreadsScript = fileURLToPath(new URL("../skills/watch-pr/scripts/pr-threads.mjs", import.meta.url));
const fastClock = new URL("./fixtures/fast-clock.mjs", import.meta.url).href;
const httpsRedirect = new URL("./fixtures/https-api-redirect.mjs", import.meta.url).href;

const HEAD = "abe04d463cbda8f7f34b2237de00fcea57cb4c45";
const RUN_ID = "42858443183";

function createTestCert(dir) {
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", keyPath, "-out", certPath,
    "-days", "1", "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
  ], { stdio: "ignore" });
  return {
    key: readFileSync(keyPath, "utf8"),
    cert: readFileSync(certPath, "utf8"),
    certPath,
  };
}

async function startHttpsServer(certBundle, handler) {
  const requests = [];
  let connections = 0;
  const server = https.createServer({ key: certBundle.key, cert: certBundle.cert }, (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let jsonBody;
      try {
        jsonBody = rawBody ? JSON.parse(rawBody) : undefined;
      } catch {
        jsonBody = undefined;
      }
      const record = {
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        rawBody,
        jsonBody,
      };
      requests.push(record);
      handler(record, res, requests);
    });
  });
  server.on("connection", () => { connections++; });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `https://127.0.0.1:${port}`,
    requests,
    getConnections: () => connections,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    }),
  };
}

function writeFakeGh(dir, name, { stateFile, logFile }) {
  const path = join(dir, name);
  writeFileSync(path, `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  program: process.argv[1],
  argv,
  env: {
    hasGhToken: "GH_TOKEN" in process.env,
    hasGithubToken: "GITHUB_TOKEN" in process.env,
    ghHost: process.env.GH_HOST ?? null,
  },
}) + "\\n");
const state = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"));
if (argv[0] === "auth" && argv[1] === "token") {
  const next = state.tokens?.length > 1 ? state.tokens.shift() : state.tokens?.[0];
  writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
  if (next?.waitFor) await (await fetch(next.waitFor)).text();
  if (!next || next.code) {
    if (next?.stderr) process.stderr.write(next.stderr);
    process.exit(next?.code ?? 1);
  }
  process.stdout.write(next.stdout ?? (next.token + "\\n"));
  process.exit(0);
}
const apiNext = state.cliResponses?.length > 1 ? state.cliResponses.shift() : state.cliResponses?.[0];
writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
if (!apiNext) {
  process.stderr.write("unexpected CLI api call: " + JSON.stringify(argv) + "\\n");
  process.exit(1);
}
for (const page of apiNext.pages ?? []) {
  process.stdout.write("HTTP/2.0 " + page.status + " " + (page.status === 200 ? "OK" : "Error") + "\\r\\n");
  for (const [k, v] of Object.entries(page.headers ?? {})) {
    process.stdout.write(k + ": " + v + "\\r\\n");
  }
  process.stdout.write("\\r\\n");
  if (page.body !== undefined) process.stdout.write(JSON.stringify(page.body) + "\\n");
}
if (apiNext.stderr) process.stderr.write(apiNext.stderr);
process.exit(apiNext.code ?? 0);
`, { mode: 0o755 });
  return path;
}

function readLog(logFile) {
  return readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
}

function sendJson(res, status, body, headers = {}, { gzip = false } = {}) {
  const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), "utf8");
  const wire = gzip ? gzipSync(payload) : payload;
  const outHeaders = { "Content-Type": "application/json", ...headers };
  if (gzip) outHeaders["Content-Encoding"] = "gzip";
  res.writeHead(status, outHeaders);
  res.end(wire);
}

test("direct node:https resolves token once with sanitized env, sends GitHub headers, decompresses gzip, and reuses keep-alive sockets", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-https-basic-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cert = createTestCert(temp);
  const stateFile = join(temp, "state.json");
  const logFile = join(temp, "calls.ndjson");
  writeFileSync(stateFile, JSON.stringify({ tokens: [{ token: "tok_resolved_once" }] }));
  writeFileSync(logFile, "");
  const fakeGh = writeFakeGh(temp, "gh-personal", { stateFile, logFile });

  const server = await startHttpsServer(cert, (req, res) => {
    if (req.url === "/graphql") {
      sendJson(res, 200, { data: { viewer: { login: "fitchmultz" } } }, {}, { gzip: true });
      return;
    }
    if (req.url.includes("/check-runs")) {
      sendJson(res, 200, { total_count: 1, check_runs: [{ id: 1 }] }, { ETag: '"cr-1"' }, { gzip: true });
      return;
    }
    sendJson(res, 200, { statuses: [] }, { ETag: '"st-1"' });
  });
  t.after(() => server.close());

  const agent = new https.Agent({ keepAlive: true, ca: cert.cert });
  const client = createGhClient(fakeGh, {
    env: { ...process.env, GH_TOKEN: "ambient_must_not_be_used", GITHUB_TOKEN: "ambient_2" },
    apiBaseUrl: server.baseUrl,
    agent,
  });
  t.after(() => {
    client.close();
    agent.destroy();
  });

  const [checks, statuses, gql] = await readTogether([
    client.rest("repos/fitchmultz/pi/commits/abc/check-runs?per_page=100"),
    client.rest("repos/fitchmultz/pi/commits/abc/status?per_page=100"),
    client.graphql("query($n:Int!){ viewer { login } }", { n: 1 }),
  ]);
  assert.deepEqual(checks, [{ total_count: 1, check_runs: [{ id: 1 }] }]);
  assert.deepEqual(statuses, [{ statuses: [] }]);
  assert.deepEqual(gql, { data: { viewer: { login: "fitchmultz" } } });

  // Sequential requests reuse the keep-alive socket and never re-run `auth token`.
  await client.graphql("query{ viewer { login } }");
  await client.graphql("query{ viewer { login } }");

  const cliCalls = readLog(logFile);
  assert.equal(cliCalls.length, 1);
  assert.deepEqual(cliCalls[0].argv, ["auth", "token", "--hostname", "github.com"]);
  assert.equal(cliCalls[0].env.hasGhToken, false);
  assert.equal(cliCalls[0].env.hasGithubToken, false);

  assert.equal(server.requests.length, 5);
  assert.ok(server.getConnections() < server.requests.length,
    `expected keep-alive socket reuse (${server.getConnections()} connections for ${server.requests.length} requests)`);
  for (const req of server.requests) {
    assert.equal(req.headers.authorization, "Bearer tok_resolved_once");
    assert.equal(req.headers.accept, "application/vnd.github+json");
    assert.equal(req.headers["x-github-api-version"], "2022-11-28");
    assert.ok(req.headers["user-agent"]?.length > 0);
  }
});

test("text logs follow GitHub's signed redirect without forwarding the token", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "github-text-log-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cert = createTestCert(dir);
  const stateFile = join(dir, "state.json");
  const logFile = join(dir, "cli.ndjson");
  writeFileSync(stateFile, JSON.stringify({ tokens: [{ token: "test-token" }] }));
  const executable = writeFakeGh(dir, "gh-logs", { stateFile, logFile });
  const plainText = "first line\n\u001b[31mfailed log line\u001b[0m\n";
  const storage = await startHttpsServer(cert, (req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(plainText);
  });
  t.after(() => storage.close());
  const api = await startHttpsServer(cert, (req, res) => {
    res.writeHead(302, { Location: `${storage.baseUrl}/log.txt?sig=signed` });
    res.end();
  });
  t.after(() => api.close());
  const agent = new https.Agent({ ca: cert.cert });
  const client = createGhClient(executable, { apiBaseUrl: api.baseUrl, agent });
  t.after(() => { client.close(); agent.destroy(); });

  const path = "repos/acme/app/actions/jobs/42/steps/2/logs";
  assert.equal(await client.text(path), plainText);
  assert.equal(api.requests[0].url, `/${path}`);
  assert.equal(api.requests[0].headers.accept, "application/vnd.github+json");
  assert.equal(api.requests[0].headers.authorization, "Bearer test-token");
  assert.equal(storage.requests[0].url, "/log.txt?sig=signed");
  assert.equal(storage.requests[0].headers.authorization, undefined);
  assert.deepEqual(readLog(logFile).map(({ argv }) => argv), [["auth", "token", "--hostname", "github.com"]]);
});

test("HTTPS classifies the private-repo rulesets plan limit without swallowing SSO or rate limits", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "github-rulesets-plan-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cert = createTestCert(dir);
  const stateFile = join(dir, "state.json");
  writeFileSync(stateFile, JSON.stringify({ tokens: [{ token: "plan-token" }] }));
  const executable = writeFakeGh(dir, "gh-plan", { stateFile, logFile: join(dir, "cli.ndjson") });
  const message = "Upgrade to GitHub Pro or make this repository public to enable this feature.";
  const server = await startHttpsServer(cert, (req, res) => {
    if (!req.url.includes("/rules/branches/")) {
      sendJson(res, 200, { protection: { required_status_checks: { contexts: ["classic CI"] } } });
    } else if (req.url.includes("/sso?")) {
      sendJson(res, 403, { message }, { "X-GitHub-SSO": "required; url=https://github.example/sso" });
    } else if (req.url.includes("/limit?")) {
      sendJson(res, 403, { message }, { "Retry-After": "60" });
    } else {
      sendJson(res, 403, { message });
    }
  });
  t.after(() => server.close());
  const agent = new https.Agent({ ca: cert.cert });
  const client = createGhClient(executable, { apiBaseUrl: server.baseUrl, agent });
  t.after(() => { client.close(); agent.destroy(); });
  await assert.rejects(client.rest("repos/acme/app/rules/branches/main?per_page=100"), {
    name: "QueryError", status: 403, retryable: false, message: /Upgrade to GitHub Pro/,
  });
  const github = createGitHub(client);
  const pr = { owner: "acme", repo: "app" };
  assert.deepEqual(await github.requiredChecks(pr, "main"), ["classic CI"]);
  await assert.rejects(github.requiredChecks(pr, "sso"), (error) => error.status === 403 && Boolean(error.sso));
  await assert.rejects(github.requiredChecks(pr, "limit"), (error) => error.status === 403 && error.rateLimit?.kind === "secondary");
});

test("HTTPS REST ETag 304 caching, Link pagination, off-origin guard, GraphQL cursor pagination, and GraphQL 200 errors", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-https-fidelity-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cert = createTestCert(temp);
  const stateFile = join(temp, "state.json");
  const logFile = join(temp, "calls.ndjson");
  writeFileSync(stateFile, JSON.stringify({ tokens: [{ token: "tok_fidelity" }] }));
  writeFileSync(logFile, "");
  const fakeGh = writeFakeGh(temp, "gh-personal", { stateFile, logFile });

  let etagPoll = 0;
  let bareArrayPoll = 0;
  const server = await startHttpsServer(cert, (req, res) => {
    if (req.url === "/repos/o/r/commits/abc/check-runs?per_page=100") {
      etagPoll++;
      if (etagPoll === 1) {
        sendJson(res, 200, { check_runs: [{ id: 1, status: "in_progress" }] }, { ETag: 'W/"e1"' });
      } else if (etagPoll === 2) {
        assert.equal(req.headers["if-none-match"], 'W/"e1"');
        res.writeHead(304, { ETag: '"e1-rotated"' });
        res.end();
      } else {
        assert.equal(req.headers["if-none-match"], '"e1-rotated"');
        sendJson(res, 200, { check_runs: [{ id: 1, status: "completed" }] }, { ETag: 'W/"e2"' });
      }
      return;
    }
    if (req.url === "/repos/o/r/issues/1/comments?per_page=2") {
      bareArrayPoll++;
      if (bareArrayPoll === 1) {
        sendJson(res, 200, [{ id: 1 }], { ETag: '"a1"' });
      } else if (bareArrayPoll === 2) {
        // Full-capacity bare array (2 === per_page=2): must evict ETag cache.
        sendJson(res, 200, [{ id: 1 }, { id: 2 }], { ETag: '"a2-full"' });
      } else {
        // Must NOT send If-None-Match after full-capacity eviction.
        assert.equal(req.headers["if-none-match"], undefined);
        sendJson(res, 200, [{ id: 1 }, { id: 2 }], {
          Link: `<${server.baseUrl}/repos/o/r/issues/1/comments?per_page=2&page=2>; rel="next", <${server.baseUrl}/repos/o/r/issues/1/comments?per_page=2&page=3>; rel="last"`,
        });
      }
      return;
    }
    if (req.url === "/repos/o/r/issues/1/comments?per_page=2&page=2") {
      assert.equal(req.headers["if-none-match"], undefined);
      sendJson(res, 200, [{ id: 3 }, { id: 4 }], {
        Link: `<${server.baseUrl}/repos/o/r/issues/1/comments?per_page=2&page=3>; rel="next"`,
      });
      return;
    }
    if (req.url === "/repos/o/r/issues/1/comments?per_page=2&page=3") {
      sendJson(res, 200, [{ id: 5 }]);
      return;
    }
    if (req.url === "/repos/o/r/evil-link") {
      sendJson(res, 200, [{ id: 1 }], {
        Link: '<https://evil.example.invalid/steal-token>; rel="next"',
      });
      return;
    }
    if (req.url === "/graphql") {
      assert.equal(req.headers["if-none-match"], undefined, "GraphQL must never send If-None-Match");
      const { query, variables } = req.jsonBody;
      if (query.includes("partialWithErrors")) {
        sendJson(res, 200, {
          data: { repository: { pullRequest: { headRefOid: HEAD } } },
          errors: [{ type: "INTERNAL", message: "backend hiccup despite data" }],
        });
        return;
      }
      if (query.includes("emptyErrors")) {
        sendJson(res, 200, { data: { ok: true }, errors: [] });
        return;
      }
      if (query.includes("reviewThreads")) {
        if (!variables.endCursor) {
          sendJson(res, 200, {
            data: {
              repository: {
                pullRequest: {
                  url: "https://github.com/o/r/pull/1",
                  state: "OPEN",
                  isDraft: false,
                  mergedAt: null,
                  mergeable: "MERGEABLE",
                  mergeStateStatus: "CLEAN",
                  reviewDecision: null,
                  headRefOid: HEAD,
                  baseRefName: "main",
                  author: { __typename: "User", login: "alice" },
                  mergeCommit: null,
                  // Note: comments.pageInfo has only hasPreviousPage — must NOT stop reviewThreads pagination!
                  comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
                  reviewThreads: {
                    pageInfo: { hasNextPage: true, endCursor: "CUR_PAGE_2" },
                    nodes: [{
                      id: "PRRT_1", isResolved: false, isOutdated: false, path: "a.ts", line: 1, originalLine: 1,
                      rootComment: { nodes: [{ id: "PRRC_1", author: { login: "bob" }, body: "page 1" }] },
                      comments: { totalCount: 1, nodes: [{ id: "PRRC_1", author: { login: "bob" }, body: "page 1" }] },
                    }],
                  },
                },
              },
            },
          });
        } else {
          assert.equal(variables.endCursor, "CUR_PAGE_2");
          sendJson(res, 200, {
            data: {
              repository: {
                pullRequest: {
                  url: "https://github.com/o/r/pull/1",
                  state: "OPEN",
                  isDraft: false,
                  mergedAt: null,
                  mergeable: "MERGEABLE",
                  mergeStateStatus: "CLEAN",
                  reviewDecision: null,
                  headRefOid: HEAD,
                  baseRefName: "main",
                  author: { __typename: "User", login: "alice" },
                  mergeCommit: null,
                  comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [{
                      id: "PRRT_2", isResolved: false, isOutdated: false, path: "b.ts", line: 2, originalLine: 2,
                      rootComment: { nodes: [{ id: "PRRC_2", author: { login: "carol" }, body: "page 2" }] },
                      comments: { totalCount: 1, nodes: [{ id: "PRRC_2", author: { login: "carol" }, body: "page 2" }] },
                    }],
                  },
                },
              },
            },
          });
        }
        return;
      }
    }
    sendJson(res, 404, { message: "Not Found" });
  });
  t.after(() => server.close());

  const agent = new https.Agent({ keepAlive: true, ca: cert.cert });
  const client = createGhClient(fakeGh, { apiBaseUrl: server.baseUrl, agent });
  const github = createGitHub(client);
  t.after(() => {
    client.close();
    agent.destroy();
  });

  // 1. ETag 304 + rotated ETag + mutation isolation
  const p1 = await client.rest("repos/o/r/commits/abc/check-runs?per_page=100");
  assert.deepEqual(p1, [{ check_runs: [{ id: 1, status: "in_progress" }] }]);
  p1[0].check_runs.push({ id: 999 });
  const p2 = await client.rest("repos/o/r/commits/abc/check-runs?per_page=100");
  assert.deepEqual(p2, [{ check_runs: [{ id: 1, status: "in_progress" }] }]);
  const p3 = await client.rest("repos/o/r/commits/abc/check-runs?per_page=100");
  assert.deepEqual(p3, [{ check_runs: [{ id: 1, status: "completed" }] }]);

  // 2. Full-capacity bare array eviction + 3-page Link pagination
  assert.deepEqual(await client.rest("repos/o/r/issues/1/comments?per_page=2"), [[{ id: 1 }]]);
  assert.deepEqual(await client.rest("repos/o/r/issues/1/comments?per_page=2"), [[{ id: 1 }, { id: 2 }]]);
  assert.deepEqual(await client.rest("repos/o/r/issues/1/comments?per_page=2"), [
    [{ id: 1 }, { id: 2 }],
    [{ id: 3 }, { id: 4 }],
    [{ id: 5 }],
  ]);

  // 3. Off-origin Link header rejected without leaking auth
  await assert.rejects(
    () => client.rest("repos/o/r/evil-link"),
    (error) => error instanceof QueryError && !error.retryable && /off-origin pagination Link/.test(error.message),
  );

  // 4. GraphQL cursor pagination across reviewThreads (skipping comments.pageInfo.hasPreviousPage)
  const pr = await github.pullRequest({ owner: "o", repo: "r", number: 1 });
  assert.deepEqual(pr.threads.map((item) => item.id), ["PRRT_1", "PRRT_2"]);

  // 5. GraphQL HTTP 200 with non-empty errors is rejected even when data is present
  await assert.rejects(
    () => client.graphql("query partialWithErrors { viewer { login } }"),
    (error) => error instanceof QueryError && error.retryable && /backend hiccup despite data/.test(error.message),
  );
  // Empty errors: [] succeeds
  assert.deepEqual(await client.graphql("query emptyErrors { viewer { login } }"), { data: { ok: true }, errors: [] });
});

test("HTTPS rate limits keep REST vs GraphQL quotas distinct and SAML 403 / X-GitHub-SSO is distinct from 401 and rate limits", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-https-errors-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cert = createTestCert(temp);
  const stateFile = join(temp, "state.json");
  const logFile = join(temp, "calls.ndjson");
  writeFileSync(stateFile, JSON.stringify({ tokens: [{ token: "tok_err" }] }));
  writeFileSync(logFile, "");
  const fakeGh = writeFakeGh(temp, "gh-work", { stateFile, logFile });

  const restReset = 1_800_000_100;
  const gqlReset = 1_800_000_900;
  const retryDate = "Wed, 21 Oct 2037 07:28:00 GMT";
  const ssoUrl = "https://github.com/orgs/workos/sso?authorization_request=REQ123";

  const server = await startHttpsServer(cert, (req, res) => {
    if (req.url === "/repos/workos/app/rest-limit") {
      sendJson(res, 403, { message: "API rate limit exceeded for user ID 1." }, {
        "X-RateLimit-Resource": "core",
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset": String(restReset),
      });
      return;
    }
    if (req.url === "/repos/workos/app/retry-after-date") {
      sendJson(res, 429, { message: "Too Many Requests" }, { "Retry-After": retryDate });
      return;
    }
    if (req.url === "/repos/workos/app/abuse-403") {
      sendJson(res, 403, {
        message: "You have triggered an abuse detection mechanism and have been temporarily blocked from content creation.",
      }, { "Retry-After": "60" });
      return;
    }
    if (req.url === "/repos/workos/app/unrecognized-403") {
      sendJson(res, 403, { message: "Resource not accessible by personal access token" });
      return;
    }
    if (req.url === "/repos/workos/app/saml") {
      sendJson(res, 403, {
        message: "Resource protected by organization SAML enforcement. You must grant your Personal Access token access to this organization.",
      }, {
        "X-GitHub-SSO": `required; url=${ssoUrl}`,
        // Even if remaining were 0, SAML must NEVER be misclassified as a rate limit.
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset": String(restReset),
      });
      return;
    }
    if (req.url === "/graphql") {
      if (req.jsonBody.query.includes("gqlRateLimit")) {
        sendJson(res, 200, {
          data: null,
          errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded for user ID 1." }],
        }, {
          "X-RateLimit-Resource": "graphql",
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset": String(gqlReset),
        });
        return;
      }
      if (req.jsonBody.query.includes("gqlSaml")) {
        sendJson(res, 200, {
          data: { repository: null },
          errors: [{ type: "FORBIDDEN", message: "Resource protected by organization SAML enforcement." }],
        }, {
          "X-GitHub-SSO": `required; url=${ssoUrl}`,
        });
        return;
      }
    }
    sendJson(res, 404, { message: "Not Found" });
  });
  t.after(() => server.close());

  const agent = new https.Agent({ keepAlive: true, ca: cert.cert });
  const client = createGhClient(fakeGh, { apiBaseUrl: server.baseUrl, agent });
  t.after(() => {
    client.close();
    agent.destroy();
  });

  // REST primary rate limit uses REST reset timestamp.
  await assert.rejects(
    () => client.rest("repos/workos/app/rest-limit", { paginate: false }),
    (error) => error instanceof QueryError && error.retryable &&
      error.rateLimit?.kind === "primary" && error.rateLimit?.notBefore === restReset * 1000,
  );

  // GraphQL primary rate limit uses its own separate GraphQL reset timestamp.
  await assert.rejects(
    () => client.graphql("query gqlRateLimit { viewer { login } }"),
    (error) => error instanceof QueryError && error.retryable &&
      error.rateLimit?.kind === "primary" && error.rateLimit?.notBefore === gqlReset * 1000,
  );

  // HTTP 429 with HTTP-date Retry-After parses the date cleanly.
  await assert.rejects(
    () => client.rest("repos/workos/app/retry-after-date", { paginate: false }),
    (error) => error instanceof QueryError && error.retryable &&
      error.rateLimit?.kind === "secondary" &&
      error.rateLimit?.notBefore === Date.parse(retryDate),
  );

  // GitHub abuse-detection 403 with Retry-After is classified as secondary rate limit and retries with backoff.
  const beforeAbuse = Date.now();
  let abuseError;
  await assert.rejects(
    () => client.rest("repos/workos/app/abuse-403", { paginate: false }),
    (error) => {
      abuseError = error;
      return error instanceof QueryError &&
        error.retryable &&
        error.status === 403 &&
        error.rateLimit?.kind === "secondary" &&
        error.rateLimit?.notBefore >= beforeAbuse + 59_000 &&
        error.rateLimit?.notBefore <= beforeAbuse + 65_000;
    },
  );
  const backoff = createRateLimitBackoff({ interval: 30, now: () => beforeAbuse });
  const wait = backoff.onRateLimit(abuseError.rateLimit);
  assert.equal(wait.action, "wait");
  assert.ok(wait.waitSeconds >= 59 && wait.waitSeconds <= 65);

  // Any non-SAML 403 carrying Retry-After is also classified as a secondary rate limit.
  assert.deepEqual(
    rateLimitOf({ status: 403, headers: new Map([["retry-after", "45"]]), body: { message: "Forbidden" } }, [], beforeAbuse),
    { kind: "secondary", notBefore: beforeAbuse + 45_000 },
  );

  // Unrecognized non-SAML 403 without Retry-After or rate-limit text stays retryable (CLI parity).
  await assert.rejects(
    () => client.rest("repos/workos/app/unrecognized-403", { paginate: false }),
    (error) => error instanceof QueryError &&
      error.retryable &&
      error.status === 403 &&
      error.rateLimit === undefined &&
      error.sso === undefined &&
      !error.authError,
  );

  // SAML 403 on REST: non-retryable, distinct from 401 and rateLimit, carries SSO URL.
  await assert.rejects(
    () => client.rest("repos/workos/app/saml", { paginate: false }),
    (error) => error instanceof QueryError &&
      !error.retryable &&
      !error.authError &&
      error.rateLimit === undefined &&
      error.status === 403 &&
      error.sso?.url === ssoUrl &&
      error.message.includes("SAML SSO") &&
      error.message.includes(ssoUrl),
  );

  // SAML on GraphQL HTTP 200: same distinct diagnostic.
  await assert.rejects(
    () => client.graphql("query gqlSaml { viewer { login } }"),
    (error) => error instanceof QueryError &&
      !error.retryable &&
      !error.authError &&
      error.rateLimit === undefined &&
      error.sso?.url === ssoUrl &&
      error.message.includes("SAML SSO"),
  );

  // SAML never triggers a 401 token refresh (`auth token` was only called once at startup).
  assert.equal(readLog(logFile).length, 1);

  // Direct unit check on samlSsoOf / rateLimitOf helpers.
  const samlRes = {
    status: 403,
    headers: new Map([["x-github-sso", `required; url=${ssoUrl}`], ["x-ratelimit-remaining", "0"], ["x-ratelimit-reset", String(restReset)]]),
    body: { message: "Resource protected by organization SAML enforcement." },
  };
  assert.equal(samlSsoOf(samlRes)?.url, ssoUrl);
  assert.equal(rateLimitOf(samlRes), undefined);
});

test("PPS-207: single 401 refreshes token once (deduplicated across readTogether), discards stale ETags, and fails on persistent 401", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-https-401-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cert = createTestCert(temp);
  const stateFile = join(temp, "state.json");
  const logFile = join(temp, "calls.ndjson");
  writeFileSync(stateFile, JSON.stringify({
    tokens: [
      { token: "tok_v1" },
      { token: "tok_v2" },
      { token: "tok_v3_still_bad" },
    ],
  }));
  writeFileSync(logFile, "");
  const fakeGh = writeFakeGh(temp, "gh-work", { stateFile, logFile });

  let validToken = "tok_v1";
  const seenIfNoneMatchUnderV2 = [];
  const server = await startHttpsServer(cert, (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${validToken}`) {
      sendJson(res, 401, { message: "Bad credentials" });
      return;
    }
    if (auth === "Bearer tok_v2" && req.headers["if-none-match"]) {
      seenIfNoneMatchUnderV2.push(req.headers["if-none-match"]);
    }
    if (req.url === "/graphql") {
      sendJson(res, 200, { data: { ok: auth } });
      return;
    }
    sendJson(res, 200, { path: req.url, auth }, { ETag: `"etag-${auth}"` });
  });
  t.after(() => server.close());

  const agent = new https.Agent({ keepAlive: true, ca: cert.cert });
  const client = createGhClient(fakeGh, { apiBaseUrl: server.baseUrl, agent });
  t.after(() => {
    client.close();
    agent.destroy();
  });

  // 1. Populate ETag cache under tok_v1.
  const seeded = await client.rest("repos/workos/tars/a", { paginate: false });
  assert.equal(seeded.auth, "Bearer tok_v1");

  // 2. Rotate server to accept tok_v2 only. Fire 3 concurrent reads with stale tok_v1:
  //    all 3 must share ONE `auth token` refresh, discard tok_v1's ETag cache, and succeed!
  validToken = "tok_v2";
  const [rA, rB, rGql] = await readTogether([
    client.rest("repos/workos/tars/a", { paginate: false }),
    client.rest("repos/workos/tars/b", { paginate: false }),
    client.graphql("query { ok }"),
  ]);
  assert.equal(rA.auth, "Bearer tok_v2");
  assert.equal(rB.auth, "Bearer tok_v2");
  assert.equal(rGql.data.ok, "Bearer tok_v2");
  assert.deepEqual(seenIfNoneMatchUnderV2, [], "ETag cache must be discarded when token changes");
  // Startup + 1 deduplicated refresh = 2 total `auth token` calls.
  assert.equal(readLog(logFile).length, 2);

  // 3. Persistent 401: server rejects both tok_v2 and refreshed tok_v3_still_bad.
  //    Must refresh ONCE, retry ONCE with tok_v3_still_bad, then fail non-retryably!
  validToken = "tok_never_matches";
  await assert.rejects(
    () => client.rest("repos/workos/tars/a", { paginate: false }),
    (error) => error instanceof QueryError &&
      !error.retryable &&
      error.status === 401 &&
      error.authError &&
      /HTTP 401/.test(error.message) &&
      /after refreshing token via/.test(error.message),
  );
  assert.equal(readLog(logFile).length, 3);
});

test("reads arriving during the first 401 refresh can still retry on the next poll", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-https-overlapping-401-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cert = createTestCert(temp);
  const stateFile = join(temp, "state.json");
  const logFile = join(temp, "calls.ndjson");
  writeFileSync(logFile, "");
  const fakeGh = writeFakeGh(temp, "gh-work", { stateFile, logFile });

  const path = "repos/workos/tars/status";
  const lateRead = Promise.withResolvers();
  const server = await startHttpsServer(cert, (req, res) => {
    if (req.url === "/refresh-started") {
      lateRead.resolve(client.rest(path, { paginate: false }));
      // Let the second read start while the CLI refresh command is still waiting.
      setImmediate(() => sendJson(res, 200, {}));
      return;
    }
    if (req.headers.authorization === "Bearer tok_fresh") sendJson(res, 200, { ok: true });
    else sendJson(res, 401, { message: "Bad credentials" });
  });
  t.after(() => server.close());
  writeFileSync(stateFile, JSON.stringify({ tokens: [
    { token: "tok_stale" },
    { token: "tok_stale", waitFor: `${server.baseUrl}/refresh-started` },
    { token: "tok_fresh" },
  ] }));

  const agent = new https.Agent({ keepAlive: true, ca: cert.cert });
  t.after(() => agent.destroy());
  const client = createGhClient(fakeGh, {
    env: { ...process.env, NODE_EXTRA_CA_CERTS: cert.certPath },
    apiBaseUrl: server.baseUrl,
    agent,
  });
  t.after(() => client.close());

  const poll = readTogether([client.rest(path, { paginate: false }), lateRead.promise]);
  await assert.rejects(poll, { name: "QueryError", status: 401, authError: true, retryable: true });
  assert.equal(readLog(logFile).length, 2, "startup and one shared refresh on the first poll");
  assert.deepEqual(await client.rest(path, { paginate: false }), { ok: true });
  assert.equal(readLog(logFile).length, 3, "one more refresh on the next poll");
});

test("CLI fallback for non-github.com GH_HOST and failing/malformed auth token never substitutes ambient GH_TOKEN/GITHUB_TOKEN", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-https-fallback-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cert = createTestCert(temp);

  const server = await startHttpsServer(cert, (_req, res) => {
    sendJson(res, 200, { unexpected: "https-should-not-be-called" });
  });
  t.after(() => server.close());

  // 1. Failing `auth token` falls back cleanly to CLI and NEVER uses ambient GH_TOKEN/GITHUB_TOKEN.
  const state1 = join(temp, "state1.json");
  const log1 = join(temp, "log1.ndjson");
  writeFileSync(state1, JSON.stringify({
    tokens: [{ code: 1, stderr: "unknown subcommand auth\n" }],
    cliResponses: [{ pages: [{ status: 200, body: { from: "cli-fallback" } }] }],
  }));
  writeFileSync(log1, "");
  const fakeCustom = writeFakeGh(temp, "gh-custom", { stateFile: state1, logFile: log1 });

  const agent = new https.Agent({ keepAlive: true, ca: cert.cert });
  t.after(() => agent.destroy());

  const client1 = createGhClient(fakeCustom, {
    env: { ...process.env, GH_TOKEN: "ghp_ambient_leak", GITHUB_TOKEN: "ghp_ambient_leak_2" },
    apiBaseUrl: server.baseUrl,
    agent,
  });
  t.after(() => client1.close());
  assert.deepEqual(await client1.rest("repos/o/r/status", { paginate: false }), { from: "cli-fallback" });
  assert.deepEqual(await client1.rest("repos/o/r/status", { paginate: false }), { from: "cli-fallback" });
  assert.equal(server.requests.length, 0, "must never substitute ambient GH_TOKEN into HTTPS");
  const calls1 = readLog(log1);
  // 1 startup `auth token` probe + 2 CLI `api` calls (never re-probing `auth token`).
  assert.equal(calls1.length, 3);
  assert.deepEqual(calls1[0].argv, ["auth", "token", "--hostname", "github.com"]);
  assert.equal(calls1[1].argv[0], "api");
  assert.equal(calls1[2].argv[0], "api");
  assert.ok(calls1.every((call) => !call.env.hasGhToken && !call.env.hasGithubToken));

  // 2. Malformed/multi-line stdout from `auth token` also falls back cleanly to CLI.
  const state2 = join(temp, "state2.json");
  const log2 = join(temp, "log2.ndjson");
  writeFileSync(state2, JSON.stringify({
    tokens: [{ stdout: "warning line\nnot a token\n" }],
    cliResponses: [{ pages: [{ status: 200, body: { from: "cli-malformed" } }] }],
  }));
  writeFileSync(log2, "");
  const fakeMalformed = writeFakeGh(temp, "gh-weird", { stateFile: state2, logFile: log2 });
  const client2 = createGhClient(fakeMalformed, { apiBaseUrl: server.baseUrl, agent });
  t.after(() => client2.close());
  assert.deepEqual(await client2.rest("repos/o/r/status", { paginate: false }), { from: "cli-malformed" });
  assert.equal(server.requests.length, 0);

  // 3. Non-github.com GH_HOST skips `auth token --hostname github.com` entirely and uses CLI.
  const state3 = join(temp, "state3.json");
  const log3 = join(temp, "log3.ndjson");
  writeFileSync(state3, JSON.stringify({
    tokens: [{ token: "should_never_be_called" }],
    cliResponses: [{ pages: [{ status: 200, body: { from: "ghe-cli" } }] }],
  }));
  writeFileSync(log3, "");
  const fakeGhe = writeFakeGh(temp, "gh-ghe", { stateFile: state3, logFile: log3 });
  const client3 = createGhClient(fakeGhe, {
    env: { ...process.env, GH_HOST: "github.enterprise.internal" },
  });
  t.after(() => client3.close());
  assert.deepEqual(await client3.rest("repos/o/r/status", { paginate: false }), { from: "ghe-cli" });
  const calls3 = readLog(log3);
  assert.equal(calls3.length, 1);
  assert.equal(calls3[0].argv[0], "api");
  assert.equal(calls3[0].env.ghHost, "github.enterprise.internal");
});

test("end-to-end watch-pr.mjs, watch-run.mjs, and pr-threads.mjs over real node:https (zero per-poll gh spawns, PPS-207 recovery, CLI mutations)", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "watch-pr-https-e2e-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cert = createTestCert(temp);

  const configFile = join(temp, "watch-pr.json");
  writeFileSync(configFile, JSON.stringify({
    "*": { gh: "gh-personal" },
    workos: { gh: "gh-work" },
  }));

  let prPoll = 0;
  let runPoll = 0;
  let expectedToken = "tok_e2e_1";
  let samlOnPendingDeployments = false;
  let checkRunsError;

  const server = await startHttpsServer(cert, (req, res) => {
    if (req.headers.authorization === "Bearer tok_personal") {
      sendJson(res, 404, { message: "Not Found" });
      return;
    }
    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      sendJson(res, 401, { message: "Bad credentials" });
      return;
    }
    if (req.url === "/graphql") {
      const { query } = req.jsonBody;
      if (query.includes("reviewThreads")) {
        prPoll++;
        sendJson(res, 200, {
          data: {
            repository: {
              pullRequest: {
                url: "https://github.com/fitchmultz/pi/pull/418",
                state: "OPEN",
                isDraft: false,
                mergedAt: null,
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                reviewDecision: null,
                headRefOid: HEAD,
                baseRefName: "main",
                author: { __typename: "User", login: "fitchmultz" },
                mergeCommit: null,
                comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
                reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              },
            },
          },
        });
        return;
      }
      if (query.includes("headRefOid")) {
        sendJson(res, 200, { data: { repository: { pullRequest: { headRefOid: HEAD } } } });
        return;
      }
      if (query.includes("object(expression")) {
        sendJson(res, 200, { data: { repository: { object: { entries: [] } } } });
        return;
      }
    }
    if (req.url.includes(`/commits/${HEAD}/check-runs`)) {
      if (checkRunsError) {
        sendJson(res, 422, { message: checkRunsError });
        checkRunsError = undefined;
        return;
      }
      if (prPoll === 1) {
        sendJson(res, 200, {
          check_runs: [{ id: 1, name: "test", status: "in_progress", conclusion: null, html_url: "https://example.test/1", check_suite: { id: 1 } }],
        }, { ETag: '"cr-pending"' });
      } else {
        sendJson(res, 200, {
          check_runs: [{ id: 1, name: "test", status: "completed", conclusion: "success", html_url: "https://example.test/1", check_suite: { id: 1 } }],
        }, { ETag: '"cr-passed"' });
      }
      return;
    }
    if (req.url.includes(`/commits/${HEAD}/status`)) {
      if (req.headers["if-none-match"] === '"status-empty"') {
        res.writeHead(304, { ETag: '"status-empty"' });
        res.end();
        return;
      }
      sendJson(res, 200, { statuses: [] }, { ETag: '"status-empty"' });
      return;
    }
    if (req.url.includes(`/actions/runs?head_sha=${HEAD}`)) {
      sendJson(res, 200, { workflow_runs: [] }, { ETag: '"runs-empty"' });
      return;
    }
    if (req.url.includes("/rules/branches/")) {
      sendJson(res, 200, [], { ETag: '"rules-empty"' });
      return;
    }
    if (req.url.includes("/branches/")) {
      sendJson(res, 200, { protection: { enabled: false } }, { ETag: '"branch-1"' });
      return;
    }
    if (req.url === `/repos/workos/tars/actions/runs/${RUN_ID}`) {
      runPoll++;
      if (samlOnPendingDeployments) {
        sendJson(res, 200, {
          id: Number(RUN_ID),
          name: "Deploy",
          status: "waiting",
          conclusion: null,
          head_sha: HEAD,
          html_url: `https://github.com/workos/tars/actions/runs/${RUN_ID}`,
        });
        return;
      }
      sendJson(res, 200, {
        id: Number(RUN_ID),
        name: "CI",
        status: runPoll === 1 ? "in_progress" : "completed",
        conclusion: runPoll === 1 ? null : "success",
        head_sha: HEAD,
        html_url: `https://github.com/workos/tars/actions/runs/${RUN_ID}`,
      });
      return;
    }
    if (req.url === `/repos/workos/tars/actions/runs/${RUN_ID}/jobs?per_page=100`) {
      if (samlOnPendingDeployments) {
        sendJson(res, 200, {
          total_count: 1,
          jobs: [{ id: 10, name: "Deploy Prod", status: "waiting", conclusion: null, html_url: "https://example.test/job/10" }],
        });
        return;
      }
      sendJson(res, 200, {
        total_count: 1,
        jobs: [{
          id: 10,
          name: "Test",
          status: runPoll === 1 ? "in_progress" : "completed",
          conclusion: runPoll === 1 ? null : "success",
          html_url: "https://example.test/job/10",
        }],
      });
      return;
    }
    if (req.url === `/repos/workos/tars/actions/runs/${RUN_ID}/pending_deployments` && samlOnPendingDeployments) {
      sendJson(res, 403, { message: "Resource protected by organization SAML enforcement." }, {
        "X-GitHub-SSO": "required; url=https://github.com/orgs/workos/sso?authorization_request=RUNSSO",
      });
      return;
    }
    sendJson(res, 404, { message: `Unhandled ${req.url}` });
  });
  t.after(() => server.close());

  const stateFile = join(temp, "gh-state.json");
  const logFile = join(temp, "gh-log.ndjson");
  for (const name of ["gh", "gh-personal", "gh-work"]) {
    writeFakeGh(temp, name, { stateFile, logFile });
  }

  const runScript = async (scriptPath, args, { tokens, cliResponses = [], env = {} }) => {
    writeFileSync(stateFile, JSON.stringify({ tokens, cliResponses }));
    writeFileSync(logFile, "");
    const beforeReqs = server.requests.length;
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        "--import", fastClock,
        "--import", httpsRedirect,
        scriptPath,
        ...args,
      ], {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          PATH: `${temp}:${process.env.PATH}`,
          WATCH_PR_CONFIG: configFile,
          WATCH_PR_TEST_API_BASE: server.baseUrl,
          NODE_EXTRA_CA_CERTS: cert.certPath,
          GH_TOKEN: "ambient_ignored",
          GITHUB_TOKEN: "ambient_ignored_2",
          ...env,
        },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
    return {
      code: result.status,
      out: result.stdout,
      err: result.stderr,
      cliCalls: readLog(logFile),
      httpsRequests: server.requests.slice(beforeReqs),
    };
  };

  // 1. Multi-poll watch-pr.mjs over real node:https: 1 `auth token` call total, 0 `gh api` calls,
  //    status endpoint gets 304 on Poll 2 while GraphQL runs fresh on both polls.
  prPoll = 0;
  expectedToken = "tok_e2e_1";
  const prWatch = await runScript(watchPrScript, ["418", "--repo", "fitchmultz/pi"], {
    tokens: [{ token: "tok_e2e_1" }],
  });
  assert.equal(prWatch.code, 0, prWatch.out + prWatch.err);
  assert.match(prWatch.out, /\nREADY\n/);
  assert.equal(prWatch.cliCalls.length, 1);
  assert.equal(basename(prWatch.cliCalls[0].program), "gh-personal");
  assert.deepEqual(prWatch.cliCalls[0].argv, ["auth", "token", "--hostname", "github.com"]);
  assert.ok(prWatch.httpsRequests.some((r) => r.url.includes("/status") && r.headers["if-none-match"] === '"status-empty"'),
    "second poll should revalidate unchanged REST endpoint via If-None-Match");

  // 2. Poll-cadence 401 recovery on watch-pr.mjs:
  //    Poll 1 fails with 401 while `auth token` still returns old token;
  //    Poll 2 re-resolves fresh token and reaches READY (exit 0)!
  prPoll = 1;
  expectedToken = "tok_rotated";
  const prRecovered = await runScript(watchPrScript, ["418", "--repo", "fitchmultz/pi"], {
    tokens: [
      { token: "tok_stale" }, // startup
      { token: "tok_stale" }, // immediate refresh on Poll 1 401 (unchanged)
      { token: "tok_rotated" }, // Poll 2 pre-request refresh (rotated!)
    ],
  });
  assert.equal(prRecovered.code, 0, prRecovered.out + prRecovered.err);
  assert.match(prRecovered.out, /retry 1\/1:.*HTTP 401/);
  assert.match(prRecovered.out, /\nREADY\n/);
  assert.equal(prRecovered.cliCalls.length, 3);

  // 3. Persistent 401 with unchanged token aborts after 1 bounded retry (polling) and 0 retries (--once).
  expectedToken = "tok_never";
  const prPersistent = await runScript(watchPrScript, ["418", "--repo", "fitchmultz/pi"], {
    tokens: [{ token: "tok_bad" }],
  });
  assert.equal(prPersistent.code, 7, prPersistent.out + prPersistent.err);
  assert.match(prPersistent.out, /BLOCKED: GitHub query failed:.*HTTP 401/);
  // Startup + Poll 1 refresh + Poll 2 pre-request refresh = 3 auth token calls (NOT 5 polls!).
  assert.equal(prPersistent.cliCalls.length, 3);

  const prOnce401 = await runScript(watchPrScript, ["418", "--repo", "fitchmultz/pi", "--once"], {
    tokens: [{ token: "tok_bad" }],
  });
  assert.equal(prOnce401.code, 7, prOnce401.out + prOnce401.err);
  assert.match(prOnce401.out, /BLOCKED: GitHub query failed:.*HTTP 401/);
  assert.equal(prOnce401.cliCalls.length, 2); // startup + 1 refresh attempt, no sleep/retry

  // 4. Multi-poll watch-run.mjs over real node:https: 1 `auth token` call (gh-work), 0 `gh api` calls.
  runPoll = 0;
  expectedToken = "tok_work_1";
  const runWatch = await runScript(watchRunScript, [`https://github.com/workos/tars/actions/runs/${RUN_ID}`], {
    tokens: [{ token: "tok_work_1" }],
  });
  assert.equal(runWatch.code, 0, runWatch.out + runWatch.err);
  assert.match(runWatch.out, /\nPASSED\n/);
  assert.equal(runWatch.cliCalls.length, 1);
  assert.equal(basename(runWatch.cliCalls[0].program), "gh-work");

  // 5. watch-run.mjs must NOT swallow SAML 403 on optional pending_deployments read.
  samlOnPendingDeployments = true;
  const runSaml = await runScript(watchRunScript, [`https://github.com/workos/tars/actions/runs/${RUN_ID}`, "--once"], {
    tokens: [{ token: "tok_work_1" }],
  });
  samlOnPendingDeployments = false;
  assert.equal(runSaml.code, 7, runSaml.out + runSaml.err);
  assert.match(runSaml.out, /SAML SSO authorization required/);
  assert.match(runSaml.out, /authorization_request=RUNSSO/);

  // 6. pr-threads.mjs: --reply and --resolve stay strictly on `gh` CLI (0 HTTPS requests, 0 `auth token` calls)
  //    and NEVER replay on 401; --list uses direct HTTPS!
  const bodyFile = join(temp, "reply.md");
  writeFileSync(bodyFile, "Addressed in latest commit.\n");
  const mutated = await runScript(prThreadsScript, [
    "--repo", "workos/tars", "--reply", "PRRT_1", "--body-file", bodyFile, "--resolve", "PRRT_1",
  ], {
    tokens: [{ token: "tok_work_1" }],
    cliResponses: [
      { pages: [{ status: 200, body: { data: { addPullRequestReviewThreadReply: { comment: { id: "C1", url: "https://example.test/c1" } } } } }] },
      { pages: [{ status: 200, body: { data: { resolveReviewThread: { thread: { id: "PRRT_1", isResolved: true } } } } }] },
    ],
  });
  assert.equal(mutated.code, 0, mutated.out + mutated.err);
  assert.equal(mutated.httpsRequests.length, 0, "pr-threads mutations must stay on gh CLI");
  assert.equal(mutated.cliCalls.length, 2);
  assert.ok(mutated.cliCalls.every((call) => call.argv[0] === "api" && basename(call.program) === "gh-work"));

  // Mutation hitting 401 / exit 4 is NEVER replayed.
  const mutated401 = await runScript(prThreadsScript, ["--repo", "workos/tars", "--resolve", "IC_1"], {
    tokens: [{ token: "tok_work_1" }],
    cliResponses: [{ code: 4, stderr: "gh: Bad credentials (HTTP 401)\n", pages: [{ status: 401, body: { message: "Bad credentials" } }] }],
  });
  assert.equal(mutated401.code, 7);
  assert.equal(mutated401.cliCalls.length, 1, "mutations must never be replayed on 401");
  assert.equal(mutated401.httpsRequests.length, 0);

  // pr-threads.mjs --list uses direct HTTPS (1 `auth token`, 0 `gh api`).
  prPoll = 0;
  expectedToken = "tok_e2e_1";
  const listed = await runScript(prThreadsScript, ["418", "--repo", "fitchmultz/pi", "--list"], {
    tokens: [{ token: "tok_e2e_1" }],
  });
  assert.equal(listed.code, 0, listed.out + listed.err);
  assert.equal(listed.cliCalls.length, 1);
  assert.deepEqual(listed.cliCalls[0].argv, ["auth", "token", "--hostname", "github.com"]);
  assert.equal(listed.httpsRequests.length, 1);

  // 7. CLI fallback exit-4 recovery on watch-pr.mjs: Poll 1 exits 4, Poll 2 recovers cleanly;
  //    persistent CLI exit 4 aborts after 1 bounded retry (polling) and immediately under --once.
  const cliExit4 = { code: 4, stderr: "To get started with GitHub CLI, please run: gh auth login\n" };
  const cliPrMerged = {
    pages: [{
      status: 200,
      body: {
        data: {
          repository: {
            pullRequest: {
              url: "https://github.com/fitchmultz/pi/pull/418",
              state: "MERGED",
              isDraft: false,
              mergedAt: "2026-11-10T17:16:21Z",
              mergeCommit: { oid: "96ab2f855" },
              mergeable: "UNKNOWN",
              mergeStateStatus: "UNKNOWN",
              reviewDecision: null,
              headRefOid: HEAD,
              baseRefName: "main",
              author: { __typename: "User", login: "fitchmultz" },
              comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
              reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            },
          },
        },
      },
    }],
  };
  const cliRecovered = await runScript(watchPrScript, ["418", "--repo", "fitchmultz/pi"], {
    tokens: [{ code: 1 }],
    cliResponses: [cliExit4, cliPrMerged],
  });
  assert.equal(cliRecovered.code, 0, cliRecovered.out + cliRecovered.err);
  assert.match(cliRecovered.out, /retry 1\/1:.*exited 4/);
  assert.match(cliRecovered.out, /\nMERGED\n/);
  assert.equal(cliRecovered.cliCalls.filter((c) => c.argv[0] === "api").length, 2);

  const cliPersistent = await runScript(watchPrScript, ["418", "--repo", "fitchmultz/pi"], {
    tokens: [{ code: 1 }],
    cliResponses: [cliExit4],
  });
  assert.equal(cliPersistent.code, 7, cliPersistent.out + cliPersistent.err);
  assert.match(cliPersistent.out, /BLOCKED: GitHub query failed:.*exited 4/);
  assert.equal(cliPersistent.cliCalls.filter((c) => c.argv[0] === "api").length, 2);

  const cliOnceExit4 = await runScript(watchPrScript, ["418", "--repo", "fitchmultz/pi", "--once"], {
    tokens: [{ code: 1 }],
    cliResponses: [cliExit4],
  });
  assert.equal(cliOnceExit4.code, 7, cliOnceExit4.out + cliOnceExit4.err);
  assert.equal(cliOnceExit4.cliCalls.filter((c) => c.argv[0] === "api").length, 1);

  await t.test("default gh keeps repository-aware workflow run routing", async () => {
    const watchedRun = await runScript(watchRunScript, [`https://github.com/workos/tars/actions/runs/${RUN_ID}`, "--once"], {
      env: { WATCH_PR_CONFIG: join(temp, "absent.json"), WATCH_PR_GH: "" },
      tokens: [{ token: "tok_personal" }],
      cliResponses: [
        { pages: [{ status: 200, body: { status: "completed", conclusion: "success", head_sha: HEAD } }] },
        { pages: [{ status: 200, body: { total_count: 0, jobs: [] } }] },
      ],
    });
    assert.equal(watchedRun.code, 0, watchedRun.out + watchedRun.err);
    assert.match(watchedRun.out, /^PASSED\n/);
    assert.equal(watchedRun.httpsRequests.length, 0);
    assert.deepEqual(watchedRun.cliCalls.map(({ program, argv }) => [basename(program), ...argv.slice(0, 2)]), [
      ["gh", "api", `repos/workos/tars/actions/runs/${RUN_ID}`],
      ["gh", "api", `repos/workos/tars/actions/runs/${RUN_ID}/jobs?per_page=100`],
    ]);
  });

  await t.test("a transient 422 fetching check runs retries the PR poll", async () => {
    prPoll = 0;
    expectedToken = "tok_e2e_1";
    checkRunsError = "No commit found for SHA";
    const watchedPr = await runScript(watchPrScript, ["418", "--repo", "fitchmultz/pi"], {
      tokens: [{ token: expectedToken }],
    });
    assert.equal(watchedPr.code, 0, watchedPr.out + watchedPr.err);
    assert.match(watchedPr.out, /retry 1\/5:.*HTTP 422: No commit found for SHA/);
    assert.match(watchedPr.out, /\nREADY\n/);
    assert.equal(prPoll, 2);
  });
});
