import assert from "node:assert/strict";
import { hash } from "node:crypto";
import test from "node:test";

import { paths, prepare, publish, request } from "./release.mjs";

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

const files = Object.fromEntries(paths.map((path) => [path, Buffer.from(path).toString("base64")]));
const candidate = { sourceSha: source, previousVersion: "1.0.0", version: "1.1.0", releaseType: "minor", notes, treeSha: tree, files };
const prepareEnv = { MODE: "prepare", REVISION: source, CANDIDATE_ID: "900", GITHUB_RUN_ID: "45" };
const previous = { "v1.0.0": { published_at: "2026-01-01T00:00:00Z", draft: false, prerelease: false } };

test("prepare opens the release PR with exactly the four planned files", async () => {
  const { release, calls } = helper({ releases: previous });
  const artifacts = [];
  const plan = await prepare({ release, requireArtifact: async (...args) => artifacts.push(args), env: prepareEnv, candidate });
  assert.deepEqual(artifacts, [["900", "flutter-candidate"]]);
  assert.equal(plan.releasePr, 12);
  assert.deepEqual(calls.at(-1), ["openRelease", {
    sourceSha: source, version: "1.1.0", notes, files, paths,
    head: `sdk-publisher/stable/v1.1.0/45/${source}`,
    title: "chore(release): 1.1.0",
  }]);
});

test("prepare refuses a candidate it cannot trust, before opening anything", async () => {
  const requireArtifact = async () => {};
  const attempt = (changes, options) => {
    const { release, names } = helper({ releases: previous, ...options });
    const result = prepare({ release, requireArtifact, env: prepareEnv, candidate: { ...candidate, ...changes } });
    return result.finally(() => assert(!names().includes("openRelease")));
  };
  await assert.rejects(attempt({ sourceSha: "b".repeat(40) }), /Unexpected release candidate/);
  await assert.rejects(attempt({ files: { ...files, "README.md": "" } }), /exactly the four release files/);
  await assert.rejects(attempt({ files: { "pubspec.yaml": "" } }), /exactly the four release files/);
  await assert.rejects(attempt({ notes: "" }), /Unexpected Amplitude-Flutter release plan/);
  await assert.rejects(attempt({}, { releases: { "v1.0.0": { draft: true } } }), /Finish the v1\.0\.0 release first/);
  await assert.rejects(
    prepare({ release: helper({ releases: previous }).release, requireArtifact: async () => { throw new Error("not from this run"); },
      env: prepareEnv, candidate }),
    /not from this run/,
  );
});

test("prepare fails when GitHub's commit has another tree than the one checked", async () => {
  const { release } = helper({ releases: previous });
  await assert.rejects(
    prepare({ release, requireArtifact: async () => {}, env: prepareEnv, candidate: { ...candidate, treeSha: "f".repeat(40) } }),
    /different tree than the one planned\. Close pull request #12/,
  );
});

// The GitHub endpoints behind publishRelease, enough for one release.
function github() {
  const state = { writes: [], ref: null, annotation: null, release: null };
  const api = async (path, body) => {
    if (body) state.writes.push(path);
    if (path === "/releases?per_page=100&page=1") return state.release ? [state.release] : [];
    if (path === "/git/tags") {
      state.annotation = { tag: body.tag, message: body.message, object: { type: body.type, sha: body.object } };
      return { sha: "b".repeat(40) };
    }
    if (path === "/git/refs") return (state.ref = { ref: body.ref, object: { type: "tag", sha: body.sha } });
    if (path === "/git/ref/tags/v1.1.0") return state.ref;
    if (path === `/git/tags/${"b".repeat(40)}`) return state.annotation;
    if (path === "/releases") return (state.release = { ...body, id: 7, published_at: "2026-01-01T00:00:00Z" });
    if (path === "/releases/tags/v1.1.0") return state.release;
    assert.fail(path);
  };
  return { api, state };
}
// pub.dev answering `status` for the version, and GitHub accepting dispatches of publish.yml, which it records.
function network(status) {
  const dispatches = [];
  const fetch = async (url, options) => {
    if (url === "https://api.github.com/repos/amplitude/Amplitude-Flutter/actions/workflows/publish.yml/dispatches") {
      dispatches.push({ token: options.headers.Authorization, ...JSON.parse(options.body) });
      return { ok: true, status: 204 };
    }
    assert.equal(url, "https://pub.dev/api/packages/amplitude_flutter/versions/1.1.0");
    const listed = { version: "1.1.0", pubspec: { name: "amplitude_flutter", version: "1.1.0" }, archive_sha256: "d".repeat(64), published: "p" };
    return { ok: status === 200, status, json: async () => listed };
  };
  return { fetch, dispatches };
}
const receipt = { plan: approved, merge };
const receiptHash = hash("sha256", JSON.stringify(receipt));

test("publish tags the merge from this run's receipt, starts the upload and reports staged until pub.dev has the version", async () => {
  const { api, state } = github();
  const { release, calls } = helper({ receipt });
  release.api = api;
  const artifacts = [];
  const { fetch, dispatches } = network(404);
  const env = { MODE: "publish", PREPARE_RUN_ID: "45", GITHUB_RUN_ID: "77", RECEIPT_ID: "901", SDK_TOKEN: "sts" };
  const result = await publish({ release, requireArtifact: async (...args) => artifacts.push(args), env, fetch });
  assert.deepEqual(artifacts, [["901", "release-receipt-259443397"]]);
  assert.deepEqual(calls, [["receipt", "77"]]);
  assert.deepEqual(result, {
    outcome: "staged",
    verified: { tag: "v1.1.0", merge, run: "77", prepare: "45", receiptHash, releaseId: 7, pubDev: null },
  });
  assert.deepEqual(JSON.parse(state.annotation.message), { run: "77", prepare: "45", receiptHash });
  assert.deepEqual(state.writes, ["/git/tags", "/git/refs", "/releases"]);
  assert.deepEqual(dispatches, [{ token: "Bearer sts", ref: "v1.1.0" }]);
});

test("publish fails when the upload does not start, after the tag and the release exist", async () => {
  const { api, state } = github();
  const { release } = helper({ receipt });
  release.api = api;
  const env = { MODE: "publish", PREPARE_RUN_ID: "45", GITHUB_RUN_ID: "77", RECEIPT_ID: "901", SDK_TOKEN: "sts" };
  const fetch = async () => ({ ok: false, status: 500 });
  await assert.rejects(publish({ release, requireArtifact: async () => {}, env, fetch }), /publish\.yml did not start/);
  assert.deepEqual(state.writes, ["/git/tags", "/git/refs", "/releases"]);
});

test("recover checks the original run's release, writes nothing, starts no upload and reports published once pub.dev has the version", async () => {
  const { api, state } = github();
  const { release, calls } = helper({ receipt });
  release.api = api;
  const first = { MODE: "publish", PREPARE_RUN_ID: "45", GITHUB_RUN_ID: "77", RECEIPT_ID: "901", SDK_TOKEN: "sts" };
  await publish({ release, requireArtifact: async () => {}, env: first, fetch: network(404).fetch });
  state.writes.length = 0;
  calls.length = 0;

  const env = { MODE: "recover", PREPARE_RUN_ID: "45", GITHUB_RUN_ID: "88", RECEIPT_RUN_ID: "77", SDK_TOKEN: "sts" };
  const requireArtifact = async () => assert.fail("recover has no receipt of its own");
  const { fetch, dispatches } = network(200);
  const result = await publish({ release, requireArtifact, env, fetch });
  assert.deepEqual(calls, [["receipt", "77"]]);
  assert.equal(result.outcome, "published");
  assert.deepEqual(result.verified.pubDev, { version: "1.1.0", archiveSha256: "d".repeat(64), published: "p" });
  assert.equal(result.verified.run, "77");
  assert.deepEqual(state.writes, []);
  assert.deepEqual(dispatches, []);
});

test("publish refuses a request that mixes publish and recover", async () => {
  const { release } = helper({ receipt });
  const requireArtifact = async () => {};
  await assert.rejects(publish({ release, requireArtifact, env: { MODE: "publish", RECEIPT_RUN_ID: "77" } }), /Unexpected publish request/);
  await assert.rejects(publish({ release, requireArtifact, env: { MODE: "recover" } }), /Unexpected publish request/);
  await assert.rejects(publish({ release, requireArtifact, env: { MODE: "prepare" } }), /Unexpected publish request/);
});
