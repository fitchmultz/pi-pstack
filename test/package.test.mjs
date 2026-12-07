import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { requiredSkills } from "./required-skills.mjs";

const root = path.resolve(import.meta.dirname, "..");
const skillsDir = path.join(root, "skills");
const agentsDir = path.join(root, "agents");

function filesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(file) : [file];
  });
}

function stripFencedCode(text) {
  return text.replace(/^(?:```|~~~)[^\n]*\n[\s\S]*?^(?:```|~~~)\s*$/gm, "");
}

function collectMarkdownAnchors(markdown) {
  const anchors = new Set();
  const counts = new Map();
  for (const [, heading] of stripFencedCode(markdown).matchAll(/^#{1,6}[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/gm)) {
    const base = heading
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N} _-]/gu, "")
      .replaceAll(" ", "-");
    if (!base) continue;
    let count = counts.get(base) ?? 0;
    let slug = count === 0 ? base : `${base}-${count}`;
    while (anchors.has(slug)) {
      count += 1;
      slug = `${base}-${count}`;
    }
    counts.set(base, count + 1);
    anchors.add(slug);
  }
  return anchors;
}

function assertMarkdownLinksAndAnchors(filePath) {
  const rel = path.relative(root, filePath).replaceAll("\\", "/");
  const text = stripFencedCode(readFileSync(filePath, "utf8"));
  for (const [, href] of text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    if (!href || /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("/")) continue;
    const [target, anchor] = href.split("#");
    const resolved = target ? path.resolve(path.dirname(filePath), target) : filePath;
    assert.ok(existsSync(resolved), `${rel} links to missing local path: ${href}`);
    if (anchor && resolved.endsWith(".md")) {
      const anchors = collectMarkdownAnchors(readFileSync(resolved, "utf8"));
      assert.ok(anchors.has(anchor), `${rel} links to missing heading anchor: ${href}`);
    }
  }
}

test("package manifest exposes skills, extension, and subagent profiles", () => {
  assert.equal(existsSync(path.join(root, "AGENTS.md")), true);
  assert.equal(existsSync(path.join(root, "CLAUDE.md")), false, "CLAUDE.md must not shadow AGENTS.md");
  const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const upstream = JSON.parse(readFileSync(path.join(root, "upstream.json"), "utf8"));
  assert.deepEqual(manifest.pi.skills, ["./skills"]);
  assert.deepEqual(manifest.pi.extensions, ["./extensions/index.js"]);
  assert.deepEqual(manifest.pi.subagents.agents, ["./agents"]);
  assert.deepEqual(manifest.subagents, manifest.pi.subagents);
  assert.equal(manifest.version, upstream.version);
  assert.match(upstream.pstackCommitSha, /^[0-9a-f]{40}$/);
  assert.match(upstream.pstackTreeSha, /^[0-9a-f]{40}$/);
  const skills = readdirSync(skillsDir);
  for (const name of requiredSkills) {
    assert.ok(skills.includes(name), `Missing shipped skill: ${name}`);
  }
  assert.deepEqual(readdirSync(agentsDir).sort(), ["comment-sicko.md", "poteto-agent.md"]);
});

test("sync-pstack --check passes, skills meet line budgets, and local markdown links/anchors resolve", () => {
  execFileSync(process.execPath, [path.join(root, "scripts", "sync-pstack.mjs"), "--check"], {
    cwd: root,
    encoding: "utf8",
  });

  const skills = readdirSync(skillsDir).sort();
  for (const skill of skills) {
    const skillFile = path.join(skillsDir, skill, "SKILL.md");
    const source = readFileSync(skillFile, "utf8");
    const lineCount = source.trimEnd().split("\n").length;
    assert.ok(lineCount < 500, `skills/${skill}/SKILL.md exceeds 500 lines (${lineCount})`);
    assert.match(source, new RegExp(`^---\\n[\\s\\S]*?^name: ${skill}$[\\s\\S]*?\\n---\\n`, "m"));
    assert.match(source, /^[a-z0-9-]+$/m.test(skill) ? /.*/ : /never/);
    for (const file of filesUnder(path.join(skillsDir, skill))) {
      assert.notEqual(path.basename(file), ".DS_Store");
      if (file.endsWith(".sh")) {
        assert.notEqual(statSync(file).mode & 0o111, 0, `${file} must be executable`);
      }
      if (file.endsWith(".md")) {
        assertMarkdownLinksAndAnchors(file);
      }
    }
  }

  for (const docFile of [
    path.join(root, "README.md"),
    path.join(root, "AGENTS.md"),
    ...filesUnder(path.join(root, "docs")).filter((file) => file.endsWith(".md")),
    ...filesUnder(agentsDir).filter((file) => file.endsWith(".md")),
  ]) {
    assertMarkdownLinksAndAnchors(docFile);
  }
});

test("markdown anchor checks support GitHub-numbered duplicate headings per document", (t) => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "pi-pstack-anchors-"));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));

  assert.deepEqual(
    [...collectMarkdownAnchors("# Title\n\n## Example\n\n## Example\n\n## Example\n")],
    ["title", "example", "example-1", "example-2"],
  );

  const validDoc = path.join(tempRoot, "valid.md");
  writeFileSync(
    validDoc,
    "# Guide\n\n[First](#example) and [Second](#example-1)\n\n## Example\n\n## Example\n",
  );
  assert.doesNotThrow(() => assertMarkdownLinksAndAnchors(validDoc));

  const outOfRangeDoc = path.join(tempRoot, "out-of-range.md");
  writeFileSync(
    outOfRangeDoc,
    "# Guide\n\n[Missing third](#example-2)\n\n## Example\n\n## Example\n",
  );
  assert.throws(
    () => assertMarkdownLinksAndAnchors(outOfRangeDoc),
    /missing heading anchor: #example-2/,
  );

  const singleHeadingDoc = path.join(tempRoot, "single.md");
  writeFileSync(singleHeadingDoc, "# Guide\n\n[Stale count](#example-1)\n\n## Example\n");
  assert.throws(
    () => assertMarkdownLinksAndAnchors(singleHeadingDoc),
    /missing heading anchor: #example-1/,
  );
});

test("adapted agents include valid pi-subagents frontmatter and ponytail protection", () => {
  const potetoAgent = readFileSync(path.join(agentsDir, "poteto-agent.md"), "utf8");
  assert.match(potetoAgent, /^name: poteto-agent$/m);
  assert.doesNotMatch(potetoAgent, /^(?:model|fallbackModels):/m);
  assert.match(potetoAgent, /docs\/harness\/pi\.md/);

  const commentSicko = readFileSync(path.join(agentsDir, "comment-sicko.md"), "utf8");
  assert.match(commentSicko, /^name: comment-sicko$/m);
  assert.doesNotMatch(commentSicko, /^(?:model|fallbackModels):/m);
  assert.match(commentSicko, /docs\/harness\/pi\.md/);
  assert.match(commentSicko, /ponytail:/);
});

test("qualify-hosts --check-cache rejects partial caches and build refuses unowned non-empty directories", (t) => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "pi-pstack-cache-test-"));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));

  const script = path.join(root, "scripts", "qualify-hosts.mjs");
  const missingDir = path.join(tempRoot, "missing");
  assert.equal(
    spawnSync(process.execPath, [script, "--check-cache"], {
      cwd: root,
      env: { ...process.env, PI_PSTACK_HOSTS_CACHE_DIR: missingDir },
    }).status,
    1,
  );

  const partialDir = path.join(tempRoot, "partial");
  mkdirSync(partialDir, { recursive: true });
  writeFileSync(path.join(partialDir, ".pi-pstack-hosts-owner"), "pi-pstack qualify-hosts cache\n");
  assert.equal(
    spawnSync(process.execPath, [script, "--check-cache"], {
      cwd: root,
      env: { ...process.env, PI_PSTACK_HOSTS_CACHE_DIR: partialDir },
    }).status,
    1,
  );

  const unownedDir = path.join(tempRoot, "unowned");
  mkdirSync(unownedDir, { recursive: true });
  writeFileSync(path.join(unownedDir, "keep.txt"), "user file\n");
  const refused = spawnSync(process.execPath, [script], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PI_PSTACK_HOSTS_CACHE_DIR: unownedDir },
  });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /Refusing to replace non-empty unowned directory/);
  assert.equal(readFileSync(path.join(unownedDir, "keep.txt"), "utf8"), "user file\n");
});
