import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { publishRelease, pubDevVersion, startUpload } from "./github-release.mjs";

// The trusted steps of publisher-release.yml. `release` is the Universal Publisher v1 helper from the private
// sdk-publisher checkout (api/v1.mjs, bindRelease), which opens the release PR and verifies the approved merge.
export const target = { repository: "amplitude/Amplitude-Flutter", repositoryId: 259443397, branch: "main" };
export const paths = ["CHANGELOG.md", "example/pubspec.lock", "lib/constants.dart", "pubspec.yaml"];
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const id = /^[1-9]\d{0,14}$/;
const sha = /^[a-f0-9]{40}$/;

function checkPlan(plan) {
  assert(
    stable.test(plan?.version) && typeof plan.notes === "string" && plan.notes !== "" && plan.notes === plan.notes.trim(),
    "Unexpected Amplitude-Flutter release plan.",
  );
  return plan;
}

// First step of every run. For publish, returns the receipt to save before the version is reserved.
export async function request({ release, env }) {
  const { MODE, REVISION, RELEASE_PR, PREPARE_RUN_ID, RECEIPT_RUN_ID } = env;
  await release.validateRequest();
  if (MODE === "dry-run" || MODE === "prepare") {
    assert(!RELEASE_PR && !PREPARE_RUN_ID && !RECEIPT_RUN_ID, `${MODE} takes only a source revision.`);
    return null;
  }
  assert(id.test(RELEASE_PR) && id.test(PREPARE_RUN_ID), "Expected the release PR number and its prepare run ID.");
  if (MODE === "recover") {
    checkPlan((await release.receipt(RECEIPT_RUN_ID)).plan);
    return null;
  }
  assert(MODE === "publish" && !RECEIPT_RUN_ID, "Only recover takes a receipt run ID.");
  const plan = checkPlan(await release.plan());
  await release.verifyMerge(plan);
  assert(!(await release.api(`/git/ref/tags/v${plan.version}`, null, true)), `v${plan.version} is already reserved. Use recover.`);
  return { plan, merge: REVISION };
}

// Opens the draft release PR from the candidate that the unprivileged jobs planned and checked.
export async function prepare({ release, requireArtifact, env, candidate }) {
  assert.equal(env.MODE, "prepare");
  await requireArtifact(env.CANDIDATE_ID, "flutter-candidate");
  const { sourceSha, previousVersion, version, notes, treeSha, files } = candidate;
  assert(sourceSha === env.REVISION && stable.test(previousVersion) && sha.test(treeSha), "Unexpected release candidate.");
  checkPlan({ version, notes });
  assert.deepEqual(Object.keys(files).sort(), paths, "The candidate must carry exactly the four release files.");
  const previous = await release.api(`/releases/tags/v${previousVersion}`);
  assert(previous.published_at && !previous.draft && !previous.prerelease, `Finish the v${previousVersion} release first.`);
  const plan = await release.openRelease({
    sourceSha, version, notes, files, paths,
    head: `sdk-publisher/stable/v${version}/${env.GITHUB_RUN_ID}/${sourceSha}`,
    title: `chore(release): ${version}`,
  });
  // The package was checked on the planned tree. Without a saved plan the PR stays a draft and cannot be published.
  assert.equal(
    plan.preparedTreeSha, treeSha,
    `GitHub built a different tree than the one planned. Close pull request #${plan.releasePr} and prepare again.`,
  );
  return plan;
}

// Tags the verified merge, publishes the GitHub Release and starts the pub.dev upload, or checks an interrupted
// publish and completes its GitHub Release. Recovery never starts an upload: that is done by hand, on the tag.
export async function publish({ release, requireArtifact, env, fetch }) {
  const { MODE, PREPARE_RUN_ID, RECEIPT_RUN_ID, GITHUB_RUN_ID } = env;
  const recovery = MODE === "recover";
  assert(recovery ? id.test(RECEIPT_RUN_ID) : MODE === "publish" && !RECEIPT_RUN_ID, "Unexpected publish request.");
  if (!recovery) await requireArtifact(env.RECEIPT_ID, `release-receipt-${target.repositoryId}`);
  const run = RECEIPT_RUN_ID || GITHUB_RUN_ID;
  const saved = await release.receipt(run);
  const { plan, merge } = saved;
  checkPlan(plan);
  const record = { run, prepare: PREPARE_RUN_ID, receiptHash: hash("sha256", JSON.stringify(saved)) };
  const tag = `v${plan.version}`;
  const result = await publishRelease(release.api, { tag, merge, record, notes: plan.notes, recovery });
  if (!recovery) await startUpload({ repository: target.repository, tag, token: env.SDK_TOKEN, fetch });
  // pub.dev gets the package from publish.yml after an approval, so a first publish is staged, not published.
  const pubDev = await pubDevVersion(plan.version, fetch);
  return { outcome: pubDev ? "published" : "staged", verified: { tag, merge, ...record, ...result, pubDev } };
}

async function main() {
  const env = process.env;
  const { bindRelease, requireArtifact } = await import(env.SDK_PUBLISHER_API);
  const release = bindRelease(target);
  const read = (path) => JSON.parse(readFileSync(path, "utf8"));
  const save = (path, data) => writeFileSync(path, JSON.stringify(data), { flag: "wx" });
  const output = (key, value) => appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`);
  const url = `https://github.com/${target.repository}`;

  switch (process.argv[2]) {
    case "request": {
      const receipt = await request({ release, env });
      if (receipt) save("release-receipt.json", receipt);
      break;
    }
    case "prepare": {
      const plan = await prepare({ release, requireArtifact, env, candidate: read("candidate/candidate.json") });
      save("release-plan.json", plan);
      output("pr", plan.releasePr);
      appendFileSync(env.GITHUB_STEP_SUMMARY, `${url}/pull/${plan.releasePr}\n`);
      break;
    }
    case "ready":
      await release.markPrepared(read("release-plan.json"), env.PLAN_ID);
      break;
    case "publish": {
      const { outcome, verified } = await publish({ release, requireArtifact, env });
      save("verified.json", verified);
      output("outcome", outcome);
      const uploads = `${url}/actions/workflows/publish.yml`;
      const next = outcome === "staged" ? `Approve the pub.dev upload at ${uploads}. If no run is waiting there, run that workflow on the tag.` : "";
      appendFileSync(env.GITHUB_STEP_SUMMARY, `${url}/releases/tag/${verified.tag} is ${outcome}. ${next}\n`);
      break;
    }
    default:
      throw new Error("Usage: release.mjs request|prepare|ready|publish");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
