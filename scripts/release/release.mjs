import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The trusted steps of publisher-release.yml. `release` is the Universal Publisher v1 helper from the private
// sdk-publisher checkout (api/v1.mjs, bindRelease), which opens the release PR and verifies the approved merge.
export const target = { repository: "amplitude/Amplitude-Flutter", repositoryId: 259443397, branch: "main" };
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const id = /^[1-9]\d{0,14}$/;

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

async function main() {
  const env = process.env;
  const { bindRelease } = await import(env.SDK_PUBLISHER_API);
  const release = bindRelease(target);
  const save = (path, data) => writeFileSync(path, JSON.stringify(data), { flag: "wx" });

  switch (process.argv[2]) {
    case "request": {
      const receipt = await request({ release, env });
      if (receipt) save("release-receipt.json", receipt);
      break;
    }
    default:
      throw new Error("Usage: release.mjs request");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
