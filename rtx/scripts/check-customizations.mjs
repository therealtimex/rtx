#!/usr/bin/env node
// Check that rtx/CUSTOMIZATIONS.md lists exactly the upstream files this branch changes.
//
// Compares the working tree's commit with the upstream pi release it is built on (the `v<version>`
// tag of packages/coding-agent/package.json). Every changed file outside `rtx/` and
// `.github/workflows/rtx-*.yml` must be named in the "Source patches" section, and every file named
// there must still be changed. A sync that drops a patch, or a patch added without its row, fails here.
//
// Usage: node rtx/scripts/check-customizations.mjs   (needs the upstream tag: git fetch origin tag v<x.y.z>)

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const upstreamVersion = JSON.parse(readFileSync(join(root, "packages", "coding-agent", "package.json"), "utf8")).version;
const tag = `v${upstreamVersion}`;

const changed = execFileSync(
	"git",
	["diff", "--name-only", tag, "HEAD", "--", ".", ":!rtx", ":!.github/workflows/rtx-*.yml"],
	{ cwd: root, encoding: "utf8" },
)
	.split("\n")
	.filter(Boolean);

const doc = readFileSync(join(root, "rtx", "CUSTOMIZATIONS.md"), "utf8");
const section = /^## Source patches\n([\s\S]*?)(?=^## )/m.exec(doc)?.[1];
if (!section) {
	console.error('rtx/CUSTOMIZATIONS.md has no "## Source patches" section.');
	process.exit(1);
}
const listed = new Set([...section.matchAll(/`(packages\/[^`\s]+)`/g)].map((match) => match[1]));

const missing = changed.filter((file) => !listed.has(file));
const stale = [...listed].filter((file) => !changed.includes(file));
for (const file of missing) console.error(`Changed from upstream ${tag} but not in CUSTOMIZATIONS.md: ${file}`);
for (const file of stale) console.error(`In CUSTOMIZATIONS.md but not changed from upstream ${tag}: ${file}`);
if (missing.length > 0 || stale.length > 0) process.exit(1);
console.log(`CUSTOMIZATIONS.md lists all ${changed.length} files changed from upstream ${tag}.`);
