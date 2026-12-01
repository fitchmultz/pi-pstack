// Preloaded via `node --import` in offline HTTPS end-to-end tests so unmodified
// production scripts (`watch-pr.mjs`, `watch-run.mjs`, `pr-threads.mjs`) talk to
// a local loopback `node:https` server instead of the live internet.
import https from "node:https";

const targetBase = process.env.WATCH_PR_TEST_API_BASE;
if (targetBase) {
  const originalRequest = https.request.bind(https);
  https.request = function redirectedHttpsRequest(input, options, callback) {
    if (input instanceof URL && input.hostname === "api.github.com") {
      const redirected = new URL(`${input.pathname}${input.search}`, targetBase);
      return originalRequest(redirected, options, callback);
    }
    return originalRequest(input, options, callback);
  };
}
