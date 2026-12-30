import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";

import * as changelog from "@semantic-release/changelog";
import semanticRelease from "semantic-release";
import * as replace from "semantic-release-replace-plugin";

const exec = promisify(execFile);
const { plugins } = createRequire(import.meta.url)("../../release.config.js");
const repositoryUrl = "https://github.com/amplitude/Amplitude-Flutter.git";
const files = ["CHANGELOG.md", "example/pubspec.lock", "lib/constants.dart", "pubspec.yaml"];
const shaPattern = /^[0-9a-f]{40}$/;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function pluginEntry(name) {
  const matches = plugins.filter((plugin) => Array.isArray(plugin) && plugin[0] === name);
  assert(matches.length === 1, `release.config.js must configure ${name} exactly once.`);
  return matches[0];
}

// Applies the version replacements in release.config.js. The plugin edits its config and resolves paths against the
// process directory, so give it a fresh copy with absolute paths.
function updateVersions(context) {
  const inSource = (path) => join(context.cwd, path);
  const replacements = pluginEntry("semantic-release-replace-plugin")[1].replacements.map((replacement) => ({
    ...replacement,
    files: replacement.files.map(inSource),
    results: replacement.results.map((result) => ({ ...result, file: inSource(result.file) })),
  }));
  return replace.prepare({ replacements }, context);
}

async function git(cwd, args, env) {
  const { stdout } = await exec("git", args, { cwd, env, maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

// semantic-release checks push access even in dry-run, and reads the CI branch from the
// environment. Point it at a local mirror whose main is the source SHA, with no CI variables.
async function analyze(cwd, sourceSha, scratch, env) {
  const mirror = join(scratch, "mirror.git");
  const clone = join(scratch, "clone");
  await git(scratch, ["clone", "--quiet", "--mirror", "--no-hardlinks", "--", cwd, mirror], env);
  await git(mirror, ["update-ref", "refs/heads/main", sourceSha], env);
  await git(scratch, ["clone", "--quiet", "--no-checkout", "--branch", "main", "--", mirror, clone], env);
  await git(clone, ["config", `url.${pathToFileURL(mirror).href}.insteadOf`, repositoryUrl], env);
  await writeFile(join(clone, ".releaserc.json"), "{}\n");
  return semanticRelease(
    {
      dryRun: true,
      ci: false,
      branches: ["main"],
      repositoryUrl,
      plugins: [pluginEntry("@semantic-release/commit-analyzer"), pluginEntry("@semantic-release/release-notes-generator")],
    },
    { cwd: clone, env },
  );
}

// Plans the next release from the commits since the last tag and applies its edits to the checkout.
// Returns null when no commit calls for a release.
export async function planRelease({ cwd, sourceSha }) {
  assert(shaPattern.test(sourceSha ?? ""), "Expected the full source SHA.");
  const scratch = await mkdtemp(join(tmpdir(), "amplitude-flutter-plan-"));
  try {
    const gitconfig = join(scratch, "gitconfig");
    await writeFile(gitconfig, "");
    const env = {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: gitconfig,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: "file",
    };
    assert((await git(cwd, ["rev-parse", "--show-prefix"], env)) === "", "Run from the source checkout root.");
    assert((await git(cwd, ["rev-parse", "HEAD"], env)) === sourceSha, "The checkout is not at the source SHA.");
    assert((await git(cwd, ["rev-parse", "--is-shallow-repository"], env)) === "false", "Planning needs full history and tags.");
    assert(
      (await git(cwd, ["status", "--porcelain", "--untracked-files=no"], env)) === "",
      "The checkout has changes to tracked files.",
    );

    const result = await analyze(cwd, sourceSha, scratch, env);
    if (!result?.nextRelease) return null;
    const { lastRelease, nextRelease } = result;
    assert(nextRelease.gitTag === `v${nextRelease.version}`, `Unexpected tag ${nextRelease.gitTag}.`);
    // A merged release PR that was never published leaves its version at the top of the changelog without a tag.
    const newest = /^#{1,2} \[?(\d+\.\d+\.\d+)\b/m.exec(await readFile(join(cwd, files[0]), "utf8"))?.[1];
    assert(
      newest === lastRelease.version,
      `${files[0]} starts with ${newest}, but the last release tag is ${lastRelease.gitTag}. Publish the release PR that was ` +
        "merged without a tag, or revert its release commit, then plan again.",
    );

    // Dry-run skips prepare steps, so apply the same ones the old release flow ran.
    const context = { cwd, nextRelease, logger: console };
    await changelog.prepare(pluginEntry("@semantic-release/changelog")[1], context);
    await updateVersions(context);

    const index = { ...env, GIT_INDEX_FILE: join(scratch, "index") };
    await git(cwd, ["read-tree", sourceSha], index);
    await git(cwd, ["add", "--update"], index);
    const changed = await git(cwd, ["diff-index", "--cached", "--name-only", sourceSha], index);
    assert(changed === files.join("\n"), `Expected edits to exactly ${files.join(", ")}, got: ${changed.replaceAll("\n", ", ")}.`);
    return {
      sourceSha,
      previousVersion: lastRelease.version,
      version: nextRelease.version,
      releaseType: nextRelease.type,
      notes: nextRelease.notes.trim(),
      treeSha: await git(cwd, ["write-tree"], index),
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({ options: { "source-sha": { type: "string" }, out: { type: "string" } } });
  assert(values.out, "Usage: plan.mjs --source-sha SHA --out DIR");
  const cwd = process.cwd();
  const plan = await planRelease({ cwd, sourceSha: values["source-sha"] });
  let summary = "No release: no relevant commits since the last release.\n";
  if (plan) {
    // The release PR is committed from these bytes, so the candidate carries the four edited files.
    const contents = {};
    for (const file of files) contents[file] = (await readFile(join(cwd, file))).toString("base64");
    await mkdir(resolve(values.out), { recursive: true });
    await writeFile(join(resolve(values.out), "candidate.json"), JSON.stringify({ ...plan, files: contents }), { flag: "wx" });
    summary = `Release v${plan.version} (${plan.releaseType}) from ${plan.sourceSha}, tree ${plan.treeSha}\n\n${plan.notes}\n`;
  }
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `release=${Boolean(plan)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
