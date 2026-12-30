import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { planRelease } from "./plan.mjs";

const url = "https://github.com/amplitude/Amplitude-Flutter/compare";
const changelog = `# [1.0.0](${url}/v0.9.0...v1.0.0) (2026-01-01)\n\n* first\n`;
const files = ["CHANGELOG.md", "example/pubspec.lock", "lib/constants.dart", "pubspec.yaml"];
// The version files, each with a second version that a release must leave alone.
const versioned = (version) => ({
  "example/pubspec.lock":
    `packages:\n  amplitude_flutter:\n    dependency: "direct main"\n    source: path\n    version: "${version}"\n` +
    `  async:\n    dependency: transitive\n    source: hosted\n    version: "2.11.0"\n`,
  "lib/constants.dart":
    `class Constants {\n  static const packageName = 'amplitude-flutter';\n  static const packageVersion = '${version}';\n` +
    `  static const otherVersion = '3.2.1';\n}\n`,
  "pubspec.yaml": `name: amplitude_flutter\nversion: ${version}\n\nenvironment:\n  sdk: ">=3.3.0 <4.0.0"\n`,
});

async function write(repo, contents) {
  for (const [file, text] of Object.entries(contents)) {
    await mkdir(dirname(join(repo, file)), { recursive: true });
    await writeFile(join(repo, file), text);
  }
}

async function fixture(t, messages, extra = {}) {
  const root = await mkdtemp(join(tmpdir(), "plan-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  await mkdir(repo);
  await writeFile(join(root, "gitconfig"), "");
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (...args) => execFileSync("git", args, { cwd: repo, env }).toString().trim();
  git("init", "-q", "-b", "main");
  // example/pubspec.lock is tracked although .gitignore lists it, as in this repo.
  await write(repo, { ".gitignore": "pubspec.lock\n", "CHANGELOG.md": changelog, ...versioned("1.0.0"), ...extra });
  git("add", "--force", ".");
  git("commit", "-q", "-m", "chore(release): 1.0.0");
  git("tag", "v1.0.0");
  for (const message of messages) git("commit", "-q", "--allow-empty", "-m", message);
  return { repo, git, sourceSha: git("rev-parse", "HEAD") };
}

// Two releases in one process: the replace plugin edits the config it is given, which must not leak into the next plan.
for (const [message, version, releaseType] of [
  ["fix: drop empty events", "1.0.1", "patch"],
  ["feat: add a setting", "1.1.0", "minor"],
]) {
  test(`plans a ${releaseType} release and edits only the four release files`, async (t) => {
    const { repo, git, sourceSha } = await fixture(t, ["chore: tidy", message]);
    const plan = await planRelease({ cwd: repo, sourceSha });

    assert.match(plan.notes, new RegExp(`^##? \\[${version}\\]`));
    assert.ok(plan.notes.includes(`${url}/v1.0.0...v${version}`));
    assert.ok(plan.notes.includes(`* ${message.split(": ")[1]}`));
    assert.equal(await readFile(join(repo, "CHANGELOG.md"), "utf8"), `${plan.notes.trim()}\n\n${changelog}`);
    for (const [file, text] of Object.entries(versioned(version))) {
      assert.equal(await readFile(join(repo, file), "utf8"), text, file);
    }
    assert.deepEqual(git("diff", "--name-only").split("\n"), files);
    git("add", "--update");
    assert.equal(plan.notes, plan.notes.trim());
    assert.deepEqual(plan, {
      sourceSha,
      previousVersion: "1.0.0",
      version,
      releaseType,
      notes: plan.notes,
      treeSha: git("write-tree"),
    });
  });
}

test("reads commit-analyzer options from release.config.js", async (t) => {
  const { repo, sourceSha } = await fixture(t, ["fix: rename option\n\nBREAKING: the old option is gone"]);
  const plan = await planRelease({ cwd: repo, sourceSha });
  assert.equal(plan.version, "2.0.0");
  assert.equal(plan.releaseType, "major");
});

test("returns no plan and edits nothing without releasable commits", async (t) => {
  const { repo, git, sourceSha } = await fixture(t, ["chore: tidy", "test: cover more"]);
  assert.equal(await planRelease({ cwd: repo, sourceSha }), null);
  assert.equal(git("status", "--porcelain"), "");
});

test("refuses a checkout that is not at the source SHA", async (t) => {
  const { repo, git } = await fixture(t, ["fix: one"]);
  await assert.rejects(planRelease({ cwd: repo, sourceSha: git("rev-parse", "HEAD~1") }), /not at the source SHA/);
});

test("refuses a checkout with other edits", async (t) => {
  const { repo, sourceSha } = await fixture(t, ["fix: one"], { "README.md": "readme\n" });
  await writeFile(join(repo, "README.md"), "edited\n");
  await assert.rejects(planRelease({ cwd: repo, sourceSha }), /changes to tracked files/);
});

test("fails when a version is not where release.config.js expects it", async (t) => {
  const { repo, sourceSha } = await fixture(t, ["fix: one"], { "lib/constants.dart": "class Constants {}\n" });
  await assert.rejects(planRelease({ cwd: repo, sourceSha }), /Expected match not found/);
});

// The next version can be the unpublished one again, or a higher one when a feature landed after it.
for (const later of [[], ["feat: two"]]) {
  test(`stops when a merged release was never published (${later.length} later commits)`, async (t) => {
    const { repo, git } = await fixture(t, ["fix: one"]);
    await write(repo, {
      "CHANGELOG.md": `## [1.0.1](${url}/v1.0.0...v1.0.1) (2026-01-02)\n\n* one\n\n${changelog}`,
      ...versioned("1.0.1"),
    });
    git("commit", "-q", "-am", "chore(release): 1.0.1");
    for (const message of later) git("commit", "-q", "--allow-empty", "-m", message);
    await assert.rejects(
      planRelease({ cwd: repo, sourceSha: git("rev-parse", "HEAD") }),
      /CHANGELOG\.md starts with 1\.0\.1, but the last release tag is v1\.0\.0/,
    );
    assert.equal(git("status", "--porcelain"), "");
  });
}
