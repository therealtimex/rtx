#!/usr/bin/env node
// Build the rtx package from a built pi coding-agent package.
//
// The rebrand lives only in the package.json this script writes: pi reads `piConfig` from its own
// package.json at run time. The same file carries `rtx.customizations: true`, the one switch that turns
// on rtx's source customizations (packages/coding-agent/src/rtx/customizations.ts); without it they are
// off, so upstream's own build and tests see upstream behaviour. Every customization is listed in
// rtx/CUSTOMIZATIONS.md. Input is either the built `packages/coding-agent` folder of this repo, or the
// unpacked upstream npm tarball (which has no customizations).
//
// Usage:
//   node rtx/scripts/pack-rtx.mjs --rtx-version <x.y.z> --out <dir>
//        [--package-dir <built coding-agent dir>]   default: packages/coding-agent
//        [--modules-dir <node_modules>]             default: found by walking up from --package-dir
//        [--license <file>]                         default: LICENSE at the repo root

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// The packages the bundled CLI still loads from node_modules. `jiti` loads extensions and is required
// lazily; the other three are plain imports. Upstream's build (scripts/build-coding-agent-bundle.mjs)
// fails when the bundle needs anything outside its allowed list, so a new one shows up there first,
// and rtx/test/smoke.mjs fails when one is missing here.
const RUNTIME_PACKAGES = ["@silvia-odwyer/photon-node", "jiti", "typebox", "undici"];
const COPIED_FOLDERS = ["docs", "examples", "schemas"];
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

function parseArgs(argv) {
	const args = {};
	for (let index = 0; index < argv.length; index += 2) {
		const name = argv[index];
		const value = argv[index + 1];
		if (!name?.startsWith("--") || value === undefined) throw new Error(`Bad argument near "${name}"`);
		args[name.slice(2)] = value;
	}
	for (const required of ["out", "rtx-version"]) {
		if (!args[required]) throw new Error(`Missing --${required}`);
	}
	if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(args["rtx-version"])) {
		throw new Error("--rtx-version must look like 1.2.3 or 1.2.3-rc.1");
	}
	return args;
}

function readJson(path) {
	return JSON.parse(readFileSync(path, "utf8"));
}

/** Keep the bundle, the export-html scripts and every non-code asset; drop the unbundled build. */
function keepDistFile(path) {
	const parts = path.split(sep);
	if (path.endsWith(".map") || path.endsWith(".d.ts")) return false;
	if (parts[0] === "bundle") return true;
	if (parts.includes("export-html")) return true;
	return !path.endsWith(".js");
}

function copyDist(fromDist, toDist) {
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const source = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(source);
				continue;
			}
			const path = relative(fromDist, source);
			if (!keepDistFile(path)) continue;
			mkdirSync(dirname(join(toDist, path)), { recursive: true });
			cpSync(source, join(toDist, path));
		}
	};
	walk(fromDist);
}

/** Find an installed package the way Node does: the nearest node_modules above `startDir`. */
function findPackageDir(name, startDir, modulesDir) {
	if (modulesDir) return join(modulesDir, name);
	for (let dir = resolve(startDir); ; dir = dirname(dir)) {
		const candidate = join(dir, "node_modules", name);
		if (existsSync(join(candidate, "package.json"))) return candidate;
		if (dirname(dir) === dir) throw new Error(`${name} is not installed above ${startDir}. Run npm ci first.`);
	}
}

function folderSize(dir) {
	let total = 0;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		total += entry.isDirectory() ? folderSize(path) : statSync(path).size;
	}
	return total;
}

const args = parseArgs(process.argv.slice(2));
const packageDir = resolve(args["package-dir"] ?? join(REPO_ROOT, "packages", "coding-agent"));
const out = resolve(args.out);
const upstream = readJson(join(packageDir, "package.json"));
if (!existsSync(join(packageDir, "dist", "bundle", "cli.js"))) {
	throw new Error(`${packageDir} has no dist/bundle/cli.js. Build the coding agent first (npm run build).`);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
copyDist(join(packageDir, "dist"), join(out, "dist"));
for (const folder of COPIED_FOLDERS) {
	if (existsSync(join(packageDir, folder))) cpSync(join(packageDir, folder), join(out, folder), { recursive: true });
}
cpSync(resolve(args.license ?? join(REPO_ROOT, "LICENSE")), join(out, "LICENSE"));

const dependencies = {};
for (const name of RUNTIME_PACKAGES) {
	const wanted = upstream.dependencies?.[name];
	if (!wanted) throw new Error(`Upstream no longer depends on ${name}. Check the runtime package list.`);
	const source = findPackageDir(name, packageDir, args["modules-dir"]);
	const installed = readJson(join(source, "package.json")).version;
	if (installed !== wanted) throw new Error(`${name}: upstream pins ${wanted}, but ${installed} is installed.`);
	cpSync(source, join(out, "node_modules", name), { recursive: true, dereference: true });
	dependencies[name] = wanted;
}

writeFileSync(
	join(out, "package.json"),
	`${JSON.stringify(
		{
			name: "@realtimex/rtx",
			version: args["rtx-version"],
			description: "RealtimeX Agent: a coding agent for the terminal, built on pi",
			type: "module",
			license: upstream.license,
			repository: { type: "git", url: "git+https://github.com/therealtimex/rtx.git" },
			piConfig: { name: "rtx", configDir: ".rtx" },
			bin: { rtx: "dist/bundle/cli.js" },
			engines: upstream.engines,
			dependencies,
			bundleDependencies: RUNTIME_PACKAGES,
			rtx: { upstream: { name: upstream.name, version: upstream.version }, customizations: true },
		},
		null,
		2,
	)}\n`,
);
writeFileSync(
	join(out, "README.md"),
	`# rtx\n\nRealtimeX Agent. Built on pi ${upstream.version} (${upstream.name}, MIT). See LICENSE.\n`,
);

console.log(
	`rtx ${args["rtx-version"]} from ${upstream.name} ${upstream.version}: ${(folderSize(out) / 1024 / 1024).toFixed(1)} MB in ${out}`,
);
