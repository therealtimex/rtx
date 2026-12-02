#!/usr/bin/env node
// Put the model data upstream published with this pi version into packages/ai/src/providers/data.
//
// Why: `npm run build` regenerates that data from the live models.dev catalog, so the same commit
// builds differently on different days, and upstream tests written for the release-day catalog
// start to fail on an older tag. The data is gitignored, but the published @earendil-works/pi-ai
// tarball of the same version carries it, with the manifest that `check:model-data` validates
// against the tracked src/models.generated.ts. Using it makes an rtx build repeatable and identical
// in its model catalog to the pi release it is based on.
//
// Usage: node rtx/scripts/hydrate-release-model-data.mjs   (then: npm run build:offline)

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const aiPackage = JSON.parse(readFileSync(join(repoRoot, "packages", "ai", "package.json"), "utf8"));
const spec = `${aiPackage.name}@${aiPackage.version}`;
const target = join(repoRoot, "packages", "ai", "src", "providers", "data");
const work = mkdtempSync(join(tmpdir(), "rtx-model-data-"));

try {
	// npm prints the tarball's file name; shell is needed on Windows, where npm is a .cmd file.
	const tarball = execFileSync("npm", ["pack", spec, "--pack-destination", work, "--silent"], {
		encoding: "utf8",
		shell: process.platform === "win32",
	})
		.trim()
		.split("\n")
		.pop();
	execFileSync("tar", ["-xzf", join(work, tarball), "-C", work, "package/dist/providers/data", "package/package.json"]);
	const published = JSON.parse(readFileSync(join(work, "package", "package.json"), "utf8"));
	if (published.version !== aiPackage.version) {
		throw new Error(`Asked npm for ${spec} but got ${published.version}.`);
	}
	const source = join(work, "package", "dist", "providers", "data");
	if (!existsSync(join(source, ".manifest.json"))) {
		throw new Error(`${spec} carries no model data manifest. Has upstream changed how it ships model data?`);
	}
	rmSync(target, { recursive: true, force: true });
	cpSync(source, target, { recursive: true });
	const manifest = JSON.parse(readFileSync(join(target, ".manifest.json"), "utf8"));
	console.log(
		`Model data from ${spec}: ${readdirSync(target).length - 1} providers, generated ${manifest.generatedAt}.`,
	);
} finally {
	rmSync(work, { recursive: true, force: true });
}
