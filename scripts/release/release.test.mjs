import assert from "node:assert/strict";
import test from "node:test";

import { request } from "./release.mjs";

const source = "a".repeat(40);
const merge = "c".repeat(40);
const tree = "e".repeat(40);
const notes = "## 1.1.0\n\n* add a setting";
const approved = { version: "1.1.0", notes, sourceSha: source, preparedTreeSha: tree, releasePr: 12, prepareRunId: "45" };

// Stands in for the publisher's bindRelease helper and records what the steps ask of it.
function helper({ tags = {}, releases = {}, plan = approved, receipt = { plan: approved, merge } } = {}) {
  const calls = [];
  const note = (name, value) => (...args) => {
    calls.push([name, ...args]);
    return typeof value === "function" ? value(...args) : value;
  };
  const release = {
    validateRequest: note("validateRequest"),
    plan: note("plan", plan),
    verifyMerge: note("verifyMerge", merge),
    receipt: note("receipt", receipt),
    openRelease: note("openRelease", (fields) => ({ ...fields, files: undefined, paths: undefined, releasePr: 12, preparedTreeSha: tree })),
    api: note("api", (path, body, optional) => {
      if (path.startsWith("/git/ref/tags/")) return tags[path.slice(14)] ?? (optional ? null : assert.fail(path));
      if (path.startsWith("/releases/tags/")) return releases[path.slice(15)] ?? assert.fail(path);
      assert.fail(path);
    }),
  };
  return { release, calls, names: () => calls.map(([name]) => name) };
}

test("request for dry-run and prepare only validates the dispatch", async () => {
  for (const MODE of ["dry-run", "prepare"]) {
    const { release, names } = helper();
    assert.equal(await request({ release, env: { MODE, REVISION: source } }), null);
    assert.deepEqual(names(), ["validateRequest"]);
    await assert.rejects(request({ release, env: { MODE, REVISION: source, RELEASE_PR: "12" } }), /takes only a source revision/);
  }
});

test("request for publish verifies the approved merge and returns the receipt to save", async () => {
  const { release, calls } = helper();
  const env = { MODE: "publish", REVISION: merge, RELEASE_PR: "12", PREPARE_RUN_ID: "45" };
  assert.deepEqual(await request({ release, env }), { plan: approved, merge });
  assert.deepEqual(calls, [
    ["validateRequest"], ["plan"], ["verifyMerge", approved], ["api", "/git/ref/tags/v1.1.0", null, true],
  ]);
});

test("request for publish refuses a reserved version, a bad plan and recovery inputs", async () => {
  const env = { MODE: "publish", REVISION: merge, RELEASE_PR: "12", PREPARE_RUN_ID: "45" };
  await assert.rejects(request({ release: helper({ tags: { "v1.1.0": {} } }).release, env }), /already reserved\. Use recover/);
  await assert.rejects(request({ release: helper({ plan: { ...approved, version: "1.1.0-beta.1" } }).release, env }), /Unexpected/);
  await assert.rejects(request({ release: helper().release, env: { ...env, RECEIPT_RUN_ID: "77" } }), /Only recover/);
  await assert.rejects(request({ release: helper().release, env: { ...env, PREPARE_RUN_ID: "" } }), /prepare run ID/);
});

test("request for recover reads the original receipt and saves no new one", async () => {
  const { release, calls } = helper();
  const env = { MODE: "recover", REVISION: merge, RELEASE_PR: "12", PREPARE_RUN_ID: "45", RECEIPT_RUN_ID: "77" };
  assert.equal(await request({ release, env }), null);
  assert.deepEqual(calls, [["validateRequest"], ["receipt", "77"]]);
});
