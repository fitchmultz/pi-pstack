import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import piPstackExtension from "../extensions/index.js";

const TINY_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

async function loadSessionManager() {
  const spec = process.env.PI_HOST_INDEX
    ? pathToFileURL(process.env.PI_HOST_INDEX).href
    : "@earendil-works/pi-coding-agent";
  const { SessionManager } = await import(spec);
  return SessionManager;
}

function registerExtension(options = {}) {
  const handlers = new Map();
  const activeTools = options.activeTools ?? [];
  const setActiveToolsCalls = [];
  piPstackExtension({
    on(name, handler) {
      const listeners = handlers.get(name) ?? [];
      listeners.push(handler);
      handlers.set(name, listeners);
    },
    registerCommand() {},
    registerMessageRenderer() {},
    registerTool() {},
    getCommands: () => options.commands ?? [],
    getActiveTools: () => activeTools,
    getAllTools: () => options.allTools ?? [{ name: "tool_search", reachesTools: true }],
    setActiveTools(next) {
      setActiveToolsCalls.push(next);
    },
  });
  return { handlers, setActiveToolsCalls };
}

test("pstack defers images when restoring mode and tool state", (t) => {
  const { handlers } = registerExtension();
  for (const name of ["session_start", "session_tree"]) {
    const getBranch = t.mock.fn(() => []);
    for (const handler of handlers.get(name)) {
      handler({ reason: "resume" }, { sessionManager: { getBranch } });
    }
    assert.deepEqual(
      getBranch.mock.calls.map(({ arguments: args }) => args),
      [
        [undefined, { images: "defer" }],
        [undefined, { images: "defer" }],
      ],
      name,
    );
  }
});

test("pstack restores mode on a real SessionManager with archived images without hydrating them", async (t) => {
  const SessionManager = await loadSessionManager();
  const dir = mkdtempSync(join(tmpdir(), "pi-pstack-ext-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const created = SessionManager.create(dir, dir);
  created.appendMessage({
    role: "user",
    content: [{ type: "image", mimeType: "image/png", data: TINY_PNG }],
    timestamp: 1,
  });
  created.appendCustomEntry("pstack-mode", { enabled: true });
  created.appendMessage({ role: "user", content: "follow-up", timestamp: 2 });
  const sessionFile = created.getSessionFile();
  assert.ok(sessionFile);

  const reopened = SessionManager.open(sessionFile, dir);
  const returnedBranches = [];
  const origGetBranch = reopened.getBranch.bind(reopened);
  reopened.getBranch = (...args) => {
    const branch = origGetBranch(...args);
    returnedBranches.push(branch);
    return branch;
  };

  const statuses = [];
  const { handlers, setActiveToolsCalls } = registerExtension({
    commands: [
      {
        name: "skill:poteto-mode",
        source: "skill",
        sourceInfo: { path: join(import.meta.dirname, "../skills/poteto-mode/SKILL.md") },
      },
    ],
  });
  for (const handler of handlers.get("session_start")) {
    handler(
      { reason: "resume" },
      {
        hasUI: true,
        ui: {
          setStatus(key, value) {
            statuses.push([key, value]);
          },
        },
        sessionManager: reopened,
      },
    );
  }

  assert.deepEqual(statuses, [["pstack-mode", "pstack: on"]]);
  assert.deepEqual(setActiveToolsCalls, [["tool_search"]]);
  assert.equal(returnedBranches.length, 2);
  const firstDeferred = origGetBranch(undefined, { images: "defer" });
  const firstImg = firstDeferred.find((e) => e.type === "message")?.message?.content?.[0];
  if (firstImg?.data === "") {
    // On fork hosts with deferred journal images, both startup branch scans kept the image deferred.
    for (const branch of returnedBranches) {
      const img = branch.find((e) => e.type === "message")?.message?.content?.[0];
      assert.equal(img?.data, "");
    }
  }
});
