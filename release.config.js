module.exports = {
  "branches": [
    "main",
    { "name": "beta", "prerelease": true },
  ],
  "tagFormat": ["v${version}"],
  "plugins": [
    ["@semantic-release/commit-analyzer", {
      "preset": "angular",
      "parserOpts": {
        "noteKeywords": ["BREAKING CHANGE", "BREAKING CHANGES", "BREAKING"]
      }
    }],
    ["@semantic-release/release-notes-generator", {
      "preset": "angular",
    }],
    ["@semantic-release/changelog", {
      "changelogFile": "CHANGELOG.md"
    }],
    "@semantic-release/github",
    [
      "semantic-release-replace-plugin",
      {
        // Every replacement targets a literal path, so skip glob expansion.
        "replacements": [
          {
            "disableGlobs": true,
            "files": ["pubspec.yaml"],
            "from": "version: .*",
            "to": "version: ${nextRelease.version}",
            "results": [
              {
                "file": "pubspec.yaml",
                "hasChanged": true,
                "numMatches": 1,
                "numReplacements": 1
              }
            ],
            "countMatches": true
          },
          {
            "disableGlobs": true,
            "files": ["lib/constants.dart"],
            "from": "static const packageVersion = '.*';",
            "to": "static const packageVersion = '${nextRelease.version}';",
            "results": [
              {
                "file": "lib/constants.dart",
                "hasChanged": true,
                "numMatches": 1,
                "numReplacements": 1
              }
            ],
            "countMatches": true
          },
          {
            "disableGlobs": true,
            "files": ["example/pubspec.lock"],
            "from": /(amplitude_flutter:(.|\n)*?)version: ".*"/,
            "to": "$1version: \"${nextRelease.version}\"",
            "results": [
              {
                "file": "example/pubspec.lock",
                "hasChanged": true,
                "numMatches": 3,
                "numReplacements": 3
              }
            ],
            "countMatches": true
          },
        ]
      }
    ],
    ["@semantic-release/git", {
      "assets": ["pubspec.yaml", "CHANGELOG.md", "lib/constants.dart", "example/pubspec.lock"],
      "message": "chore(release): ${nextRelease.version}\n\n${nextRelease.notes}"
    }],
  ],
}
