import assert from "node:assert/strict";

const packageName = "amplitude_flutter";

// The by-tag endpoint hides drafts, so look the release up in the list.
async function findRelease(api, tag) {
  const matches = [];
  for (let page = 1; ; page++) {
    const releases = await api(`/releases?per_page=100&page=${page}`);
    matches.push(...releases.filter((release) => release.tag_name === tag));
    if (releases.length < 100) break;
  }
  assert(matches.length <= 1, `Multiple GitHub releases use ${tag}.`);
  return matches[0];
}

// Tags the approved merge and publishes the GitHub Release. `api(path, body?, optional?)` is the publisher's SDK client.
// The annotated tag carries `record`, which binds it to the publish run and its receipt.
export async function publishRelease(api, { tag, merge, record, notes, recovery }) {
  const message = JSON.stringify(record);
  async function checkTag() {
    const ref = await api(`/git/ref/tags/${tag}`);
    assert(ref.ref === `refs/tags/${tag}` && ref.object.type === "tag", `${tag} is not an annotated tag from this workflow.`);
    const object = await api(`/git/tags/${ref.object.sha}`);
    assert(
      object.tag === tag && object.object.type === "commit" && object.object.sha === merge && object.message.trim() === message,
      `${tag} does not match the original release receipt.`,
    );
  }

  let release = await findRelease(api, tag);
  if (!recovery) {
    assert(!release, `A GitHub release or draft already uses ${tag}.`);
    const object = await api("/git/tags", { tag, message, object: merge, type: "commit" });
    // Creating the ref reserves the version. Never move or recreate it: recovery only reads it.
    await api("/git/refs", { ref: `refs/tags/${tag}`, sha: object.sha });
  }
  await checkTag();
  release ??= await api("/releases", {
    tag_name: tag, target_commitish: merge, name: tag, body: notes, draft: false, prerelease: false, make_latest: "true",
  });
  const published = await api(`/releases/tags/${tag}`);
  assert(
    Number.isSafeInteger(release.id) && published.id === release.id && published.tag_name === tag && published.name === tag &&
      !published.draft && !published.prerelease && published.published_at &&
      published.body.replaceAll("\r\n", "\n").trim() === notes,
    `The GitHub release for ${tag} is a draft or differs from the approved release.`,
  );
  await checkTag();
  return { releaseId: release.id };
}

// Starts publish.yml on the release tag. The tag itself publishes nothing: pub.dev takes the upload from this run.
// GitHub can answer with an empty body, which the publisher's client cannot read, so this is a plain request.
// A branch with the tag's name could take the run instead. publish.yml stops unless it runs on a tag.
export async function startUpload({ repository, tag, token, fetch = globalThis.fetch }) {
  const response = await fetch(`https://api.github.com/repos/${repository}/actions/workflows/publish.yml/dispatches`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ ref: tag }),
  });
  assert(response.ok, `${tag} is released, but publish.yml did not start (HTTP ${response.status}). Run it on the tag by hand.`);
}

// publish.yml uploads after an approval this workflow cannot wait for, so the version is usually not there yet.
// Returns null until pub.dev lists it. A failed lookup also counts as not yet verified.
export async function pubDevVersion(version, fetch = globalThis.fetch) {
  let response;
  try {
    response = await fetch(`https://pub.dev/api/packages/${packageName}/versions/${version}`, {
      redirect: "error", signal: AbortSignal.timeout(30_000),
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  const listed = await response.json();
  assert(
    listed.version === version && listed.pubspec?.name === packageName && listed.pubspec.version === version &&
      /^[a-f0-9]{64}$/.test(listed.archive_sha256),
    `pub.dev returned an unexpected entry for ${packageName} ${version}.`,
  );
  return { version, archiveSha256: listed.archive_sha256, published: listed.published };
}
