/**
 * The Dockerfile and .dockerignore have to agree.
 *
 * They are two files that nothing else connects, and getting them out of step
 * fails in the least helpful way available: the build stops at a COPY saying
 * the file is "not found", which is true — the context excluded it — while the
 * file sits in the repository in plain sight. It cost a failed deploy once.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

/* Enough of .dockerignore's rules for this check: a later pattern wins, and a
   leading ! re-includes. Directory patterns exclude everything beneath them. */
function excludedByContext(path) {
  const lines = readFileSync(join(root, ".dockerignore"), "utf8")
    .split("\n").map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  let excluded = false;
  for (const line of lines) {
    const negate = line.startsWith("!");
    const pattern = negate ? line.slice(1) : line;
    if (path === pattern || path.startsWith(pattern.replace(/\/$/, "") + "/")) {
      excluded = !negate;
    }
  }
  return excluded;
}

test("every file the Dockerfile copies is in the build context, and exists", () => {
  const dockerfile = readFileSync(join(root, "server/Dockerfile"), "utf8");
  const sources = [];
  for (const line of dockerfile.split("\n")) {
    const m = /^COPY\s+(.+)$/.exec(line.trim());
    if (!m) continue;
    /* The last word is the destination; everything before it is a source. */
    const words = m[1].split(/\s+/);
    sources.push(...words.slice(0, -1));
  }
  assert.ok(sources.length >= 4, "expected the Dockerfile to copy several things");

  for (const src of sources) {
    if (src.includes("*")) continue;            // optional globs, e.g. the lockfile
    assert.ok(existsSync(join(root, src)), `Dockerfile copies ${src}, which does not exist`);
    assert.equal(
      excludedByContext(src), false,
      `Dockerfile copies ${src}, but .dockerignore keeps it out of the build context — ` +
      `the build will fail with "${src}: not found". Add "!${src}" to .dockerignore.`
    );
  }
});
