import assert from "node:assert/strict";
import test from "node:test";

import { publishRelease, pubDevVersion, startUpload } from "./github-release.mjs";

const tag = "v1.1.0";
const merge = "a".repeat(40);
const target = { tag, merge, record: { run: "123", prepare: "45", receiptHash: "h" }, notes: "## 1.1.0\n\n* add a setting" };

// A GitHub with only the endpoints publishRelease uses. `failOn` drops one write after GitHub applied it.
function github({ failOn } = {}) {
  const state = { writes: [], ref: null, annotation: null, releases: [] };
  const api = async (path, body, optional) => {
    if (body) state.writes.push(path);
    switch (path) {
      case "/releases?per_page=100&page=1":
        return state.releases;
      case "/git/tags":
        state.annotation = { tag: body.tag, message: body.message, object: { type: body.type, sha: body.object } };
        return { sha: "b".repeat(40) };
      case "/git/refs":
        state.ref = { ref: body.ref, object: { type: "tag", sha: body.sha } };
        return state.ref;
      case `/git/ref/tags/${tag}`:
        assert(state.ref || optional, "missing tag");
        return state.ref;
      case `/git/tags/${"b".repeat(40)}`:
        return state.annotation;
      case "/releases": {
        const release = { ...body, id: 7, published_at: "2026-01-01T00:00:00Z" };
        state.releases.push(release);
        if (failOn === path) {
          failOn = undefined;
          throw new Error("lost response");
        }
        return release;
      }
      case `/releases/tags/${tag}`:
        return state.releases.find((release) => release.tag_name === tag && !release.draft);
      default:
        assert.fail(path);
    }
  };
  return { api, state };
}

test("publish reserves an annotated tag on the merge, then publishes the release", async () => {
  const { api, state } = github();
  assert.deepEqual(await publishRelease(api, target), { releaseId: 7 });
  assert.deepEqual(state.writes, ["/git/tags", "/git/refs", "/releases"]);
  assert.deepEqual(state.annotation, { tag, message: JSON.stringify(target.record), object: { type: "commit", sha: merge } });
  assert.equal(state.ref.ref, `refs/tags/${tag}`);
  const [release] = state.releases;
  assert.deepEqual(
    { tag: release.tag_name, target: release.target_commitish, name: release.name, body: release.body, draft: release.draft },
    { tag, target: merge, name: tag, body: target.notes, draft: false },
  );
});

test("publish refuses a version that already has a release or draft, before tagging", async () => {
  const { api, state } = github();
  state.releases.push({ id: 3, tag_name: tag, draft: true });
  await assert.rejects(publishRelease(api, target), /already uses v1\.1\.0/);
  assert.deepEqual(state.writes, []);
});

test("recover completes a publish that stopped after the tag, without moving it", async () => {
  const { api, state } = github({ failOn: "/releases" });
  await assert.rejects(publishRelease(api, target), /lost response/);
  state.releases.length = 0; // The request never reached GitHub.
  state.writes.length = 0;
  assert.deepEqual(await publishRelease(api, { ...target, recovery: true }), { releaseId: 7 });
  assert.deepEqual(state.writes, ["/releases"]);
});

test("recover accepts a release whose creation response was lost", async () => {
  const { api, state } = github({ failOn: "/releases" });
  await assert.rejects(publishRelease(api, target), /lost response/);
  state.writes.length = 0;
  assert.deepEqual(await publishRelease(api, { ...target, recovery: true }), { releaseId: 7 });
  assert.deepEqual(state.writes, []);
});

test("recover verifies a finished release and writes nothing", async () => {
  const { api, state } = github();
  await publishRelease(api, target);
  state.writes.length = 0;
  assert.deepEqual(await publishRelease(api, { ...target, recovery: true }), { releaseId: 7 });
  assert.deepEqual(state.writes, []);
});

test("recover refuses a tag or release that differs from the receipt", async () => {
  const { api, state } = github();
  await publishRelease(api, target);
  state.writes.length = 0;
  const retry = { ...target, recovery: true };
  await assert.rejects(publishRelease(api, { ...retry, merge: "c".repeat(40) }), /does not match the original release receipt/);
  await assert.rejects(publishRelease(api, { ...retry, record: { run: "999" } }), /does not match the original release receipt/);
  await assert.rejects(publishRelease(api, { ...retry, notes: "other" }), /differs from the approved release/);
  state.ref.object.type = "commit"; // a lightweight tag someone pushed by hand
  await assert.rejects(publishRelease(api, retry), /not an annotated tag/);
  assert.deepEqual(state.writes, []);
});

test("recover without a tag fails instead of creating one", async () => {
  const { api, state } = github();
  await assert.rejects(publishRelease(api, { ...target, recovery: true }), /missing tag/);
  assert.deepEqual(state.writes, []);
});

// GitHub's answer to a dispatch has no body, so reading it as JSON fails.
const accepted = { ok: true, status: 204, json: async () => JSON.parse("") };

test("the upload starts as a dispatch of publish.yml on the tag, with the release token", async () => {
  const requests = [];
  const fetch = async (url, options) => {
    requests.push({ url, method: options.method, token: options.headers.Authorization, body: JSON.parse(options.body) });
    return accepted;
  };
  await startUpload({ repository: "amplitude/Amplitude-Flutter", tag, token: "sts", fetch });
  assert.deepEqual(requests, [{
    url: "https://api.github.com/repos/amplitude/Amplitude-Flutter/actions/workflows/publish.yml/dispatches",
    method: "POST", token: "Bearer sts", body: { ref: tag },
  }]);
});

test("a dispatch that GitHub refuses fails the run and says what to do", async () => {
  const fetch = async () => ({ ok: false, status: 403 });
  await assert.rejects(
    startUpload({ repository: "amplitude/Amplitude-Flutter", tag, token: "sts", fetch }),
    /v1\.1\.0 is released, but publish\.yml did not start \(HTTP 403\)\. Run it on the tag by hand/,
  );
});

const listed = {
  version: "1.1.0", pubspec: { name: "amplitude_flutter", version: "1.1.0" },
  archive_sha256: "d".repeat(64), published: "2026-01-02T00:00:00Z",
};
const respond = (status, body) => async (url) => {
  assert.equal(url, "https://pub.dev/api/packages/amplitude_flutter/versions/1.1.0");
  return { ok: status === 200, status, json: async () => body };
};

test("pub.dev lookup reports a listed version", async () => {
  assert.deepEqual(await pubDevVersion("1.1.0", respond(200, listed)), {
    version: "1.1.0", archiveSha256: "d".repeat(64), published: "2026-01-02T00:00:00Z",
  });
});

test("pub.dev lookup reports nothing while the upload waits for approval, or when pub.dev cannot be read", async () => {
  assert.equal(await pubDevVersion("1.1.0", respond(404, {})), null);
  assert.equal(await pubDevVersion("1.1.0", respond(503, {})), null);
  assert.equal(await pubDevVersion("1.1.0", async () => { throw new Error("offline"); }), null);
});

test("pub.dev lookup refuses an entry for another package or version", async () => {
  const other = { ...listed, pubspec: { name: "other", version: "1.1.0" } };
  await assert.rejects(pubDevVersion("1.1.0", respond(200, other)), /unexpected entry/);
  await assert.rejects(pubDevVersion("1.1.0", respond(200, { ...listed, version: "1.1.1" })), /unexpected entry/);
});
