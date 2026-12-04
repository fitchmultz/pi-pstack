import assert from "node:assert/strict";
import test from "node:test";
import piPstackExtension from "../extensions/index.js";

test("pstack defers images when restoring mode and tool state", (t) => {
  const handlers = new Map();
  piPstackExtension({
    on(name, handler) {
      const listeners = handlers.get(name) ?? [];
      listeners.push(handler);
      handlers.set(name, listeners);
    },
    registerCommand() {},
    registerMessageRenderer() {},
    registerTool() {},
    getActiveTools: () => [],
    getAllTools: () => [{ name: "tool_search", reachesTools: true }],
    setActiveTools() {},
  });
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
