import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

// Runs the inline script of publisher-checks.yml itself, with `gh` and `sleep` replaced on PATH.
const workflow = readFileSync(new URL("../../.github/workflows/publisher-checks.yml", import.meta.url), "utf8");
const script = workflow.split("        run: |\n")[1].replace(/^ {10}/gm, "");

const source = "a".repeat(40);
const head = "b".repeat(40);
const merge = "c".repeat(40);
const bot = 4242;
const run = "777";
const branch = `sdk-publisher/stable/v1.1.0/${run}/${source}`;
const files = ["CHANGELOG.md", "example/pubspec.lock", "lib/constants.dart", "pubspec.yaml"];
const pubspec = (version) => ({
  type: "file", encoding: "base64",
  content: Buffer.from(`name: amplitude_flutter\nversion: ${version}\n\nenvironment:\n  sdk: ">=3.3.0 <4.0.0"\n`).toString("base64"),
});

// A release PR exactly as sdk-publisher prepares it. Each test changes one thing.
function prepared() {
  return {
    event: { pull_request: { number: 12, head: { ref: branch, sha: head, repo: { id: 259443397 } }, base: { sha: source } } },
    api: {
      [`commits/${head}`]: {
        sha: head,
        commit: { message: `chore(release): 1.1.0\n\nSDK-Publisher-Prepare: 259443397/${run}`, verification: { verified: true } },
        parents: [{ sha: source }],
        files: files.map((filename) => ({ filename, status: "modified" })),
      },
      [`contents/pubspec.yaml?ref=${head}`]: pubspec("1.1.0"),
      [`commits/${head}/statuses?per_page=100`]: [
        { context: "SDK Publisher / Prepared", state: "success", description: `Prepared PR #12 by run ${run}`, creator: { id: bot } },
      ],
      "branches/main": { name: "main", protected: true, commit: { sha: source } },
    },
  };
}

// A contributor's PR: no trailer, and the merge result keeps the base version.
function ordinary() {
  return {
    event: { pull_request: { number: 13, head: { ref: "fix/typo", sha: head, repo: { id: 99 } }, base: { sha: source } } },
    api: {
      [`commits/${head}`]: { sha: head, commit: { message: "fix: typo", verification: { verified: false } }, parents: [{ sha: source }], files: [] },
      [`contents/pubspec.yaml?ref=${merge}`]: pubspec("1.0.0"),
      [`contents/pubspec.yaml?ref=${source}`]: pubspec("1.0.0"),
    },
  };
}

function check(t, { event, api }, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "publisher-checks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "event.json"), JSON.stringify(event));
  writeFileSync(join(dir, "api.json"), JSON.stringify(api));
  writeFileSync(join(dir, "check.cjs"), script);
  const gh =
    "#!/usr/bin/env node\n" +
    "const [verb, url] = process.argv.slice(2);\n" +
    "const api = JSON.parse(require('node:fs').readFileSync(process.env.FAKE_API));\n" +
    "const path = url.replace('repos/amplitude/Amplitude-Flutter/', '');\n" +
    "if (verb !== 'api' || !(path in api)) { console.error('unexpected gh ' + verb + ' ' + url); process.exit(1); }\n" +
    "console.log(JSON.stringify(api[path]));\n";
  writeFileSync(join(dir, "gh"), gh);
  writeFileSync(join(dir, "sleep"), "#!/bin/sh\nexit 0\n");
  for (const tool of ["gh", "sleep"]) chmodSync(join(dir, tool), 0o755);
  return spawnSync(process.execPath, [join(dir, "check.cjs")], {
    encoding: "utf8",
    env: {
      PATH: `${dir}:${dirname(process.execPath)}:/usr/bin:/bin`,
      GITHUB_EVENT_PATH: join(dir, "event.json"), GITHUB_SHA: merge, PREPARE_BOT_ID: String(bot), FAKE_API: join(dir, "api.json"),
      ...env,
    },
  });
}

function rejects(t, pr, pattern, env) {
  const result = check(t, pr, env);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, pattern);
}

test("accepts the release PR that sdk-publisher prepared", (t) => {
  const result = check(t, prepared());
  assert.equal(result.status, 0, result.stderr);
});

test("accepts an ordinary PR that leaves the version alone", (t) => {
  const result = check(t, ordinary(), { PREPARE_BOT_ID: "" });
  assert.equal(result.status, 0, result.stderr);
});

test("rejects an ordinary PR that changes the version or carries the prepare trailer", (t) => {
  const bumped = ordinary();
  bumped.api[`contents/pubspec.yaml?ref=${merge}`] = pubspec("1.1.0");
  rejects(t, bumped, /Only prepared release PRs can change the package version/);

  const forged = ordinary();
  forged.api[`commits/${head}`].commit.message += "\n\nSDK-Publisher-Prepare: 259443397/1";
  rejects(t, forged, /Release commits require a prepared PR/);
});

test("rejects a release branch whose commit is not the prepared one", (t) => {
  const change = (edit) => {
    const pr = prepared();
    edit(pr);
    return pr;
  };
  const commit = (pr) => pr.api[`commits/${head}`];
  rejects(t, change((pr) => { pr.event.pull_request.head.ref = "sdk-publisher/v1.1.0"; }), /Invalid release branch/);
  rejects(t, change((pr) => { pr.event.pull_request.head.repo.id = 99; }), /AssertionError/);
  rejects(t, change((pr) => { commit(pr).commit.message = "chore(release): 1.1.0\n\nSDK-Publisher-Prepare: 259443397/1"; }), /AssertionError/);
  rejects(t, change((pr) => { commit(pr).commit.verification.verified = false; }), /AssertionError/);
  rejects(t, change((pr) => { commit(pr).parents = [{ sha: "d".repeat(40) }]; }), /AssertionError/);
  rejects(t, change((pr) => { commit(pr).files.push({ filename: "lib/amplitude.dart", status: "modified" }); }), /AssertionError/);
  rejects(t, change((pr) => { commit(pr).files[0].status = "removed"; }), /AssertionError/);
  rejects(t, change((pr) => { pr.api[`contents/pubspec.yaml?ref=${head}`] = pubspec("1.2.0"); }), /name different versions/);
});

test("rejects a release PR without the trusted bot's success status for this PR and run", (t) => {
  const statuses = (pr) => pr.api[`commits/${head}/statuses?per_page=100`];
  const change = (edit) => {
    const pr = prepared();
    edit(statuses(pr));
    return pr;
  };
  rejects(t, change((list) => { list.length = 0; }), /Missing trusted preparation status/);
  rejects(t, change((list) => { list[0].creator.id = 1; }), /Missing trusted preparation status/);
  rejects(t, change((list) => { list[0].state = "failure"; }), /AssertionError/);
  rejects(t, change((list) => { list[0].description = `Prepared PR #99 by run ${run}`; }), /AssertionError/);
  rejects(t, prepared(), /Configure SDK_PUBLISHER_PREPARE_BOT_ID/, { PREPARE_BOT_ID: "" });
});

test("rejects a release PR once main has moved past its source", (t) => {
  const pr = prepared();
  pr.api["branches/main"].commit.sha = "d".repeat(40);
  rejects(t, pr, /Stale release PR/);
});
