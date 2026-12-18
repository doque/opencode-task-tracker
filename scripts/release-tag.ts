#!/usr/bin/env node
// Reports the git tag for the version that release.yml just published: `publish-script`
// for changesets/action, which turns every `git-tag` event written to $CHANGESETS_OUTPUT
// into a pushed tag and a GitHub release.
//
// It deliberately does not publish. The tarball is built in the `build` job and pushed to
// npm in the `publish` job, the only one holding the OIDC credential. Every push to main
// runs this, so a tag that is already on the remote is left alone and the run is a no-op.

import { execFileSync } from "node:child_process"
import { appendFileSync, writeFileSync } from "node:fs"
import pkg from "../package.json" with { type: "json" }

const outputPath = process.env.CHANGESETS_OUTPUT
if (!outputPath) {
  throw new Error("CHANGESETS_OUTPUT is unset; this script only runs as changesets/action's publish-script")
}

// changesets/action warns when the file is missing, so write it even when there is no event.
writeFileSync(outputPath, "")

const tag = `${pkg.name}@${pkg.version}`
const found = execFileSync("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`], { encoding: "utf8" })

if (found.trim()) {
  console.log(`${tag} is already tagged`)
} else {
  appendFileSync(outputPath, `${JSON.stringify({ type: "git-tag", tag, packageName: pkg.name })}\n`)
  console.log(`tagging ${tag}`)
}
