// RealTimeX addition (rtx/CUSTOMIZATIONS.md). Not part of upstream pi.
//
// RealTimeX app #4204: the app names files as `@/absolute/path` in its messages. A model that copies the `@`
// into a file tool call still reaches the file, and a folder whose name really starts with `@` stays reachable.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const rtxSwitch = vi.hoisted(() => ({ on: true }));

vi.mock("../src/rtx/customizations.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/rtx/customizations.ts")>();
	return {
		...actual,
		get RTX_CUSTOMIZATIONS() {
			return rtxSwitch.on;
		},
	};
});

import { readCandidates, resolveReadPath, resolveToCwd } from "../src/core/tools/path-utils.ts";
import { rtxWithoutCopiedAt } from "../src/rtx/customizations.ts";

describe("a leading @ copied into a tool path (app #4204)", () => {
	let cwd: string;

	beforeEach(() => {
		rtxSwitch.on = true;
		cwd = mkdtempSync(join(tmpdir(), "rtx-copied-at-"));
		mkdirSync(join(cwd, "src"));
		writeFileSync(join(cwd, "src", "a.txt"), "a");
	});

	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	it("drops the @ when no entry has that name", () => {
		expect(resolveToCwd("@src/a.txt", cwd)).toBe(join(cwd, "src", "a.txt"));
		expect(resolveToCwd("@src/new.txt", cwd)).toBe(join(cwd, "src", "new.txt"));
		expect(resolveToCwd("@README.md", cwd)).toBe(join(cwd, "README.md"));
		expect(resolveToCwd("@~/notes.md", cwd)).toBe(join(homedir(), "notes.md"));
	});

	it("reads @ before an absolute path as that path, even beside a folder named @", () => {
		const file = join(cwd, "src", "a.txt");
		expect(resolveToCwd(`@${file}`, cwd)).toBe(file);
		mkdirSync(join(cwd, "@"));
		expect(resolveToCwd("@/etc/hosts", cwd)).toBe(resolve("/etc/hosts"));
	});

	it.runIf(process.platform === "win32")("reads @ before a drive path as that path", () => {
		expect(resolveToCwd("@C:\\work\\a.txt", cwd)).toBe("C:\\work\\a.txt");
	});

	it("keeps the @ of a folder or file that really has it", () => {
		mkdirSync(join(cwd, "@types"));
		writeFileSync(join(cwd, "@note.md"), "");
		expect(resolveToCwd("@types/global.d.ts", cwd)).toBe(join(cwd, "@types", "global.d.ts"));
		expect(resolveToCwd("@types", cwd)).toBe(join(cwd, "@types"));
		expect(resolveToCwd("@note.md", cwd)).toBe(join(cwd, "@note.md"));
		// Copied in front of a name that has its own @.
		expect(resolveToCwd("@@types/global.d.ts", cwd)).toBe(join(cwd, "@types", "global.d.ts"));
	});

	it("does not let a file named @src hide src/", () => {
		writeFileSync(join(cwd, "@src"), "");
		expect(resolveToCwd("@src/a.txt", cwd)).toBe(join(cwd, "src", "a.txt"));
	});

	it("applies to the tools that look a path up", () => {
		expect(readCandidates("@src/a.txt", cwd)[0]!.absolutePath).toBe(join(cwd, "src", "a.txt"));
		expect(resolveReadPath("@src/a.txt", cwd)).toBe(join(cwd, "src", "a.txt"));
	});

	it("leaves other paths alone", () => {
		for (const path of ["src/a.txt", "/etc/hosts", "a@b.txt", "src/@x", "@", ""]) {
			expect(rtxWithoutCopiedAt(path, cwd)).toBe(path);
		}
	});

	it("with the switch off, keeps upstream's paths as written", () => {
		rtxSwitch.on = false;
		expect(resolveToCwd("@src/a.txt", cwd)).toBe(join(cwd, "@src", "a.txt"));
		expect(resolveToCwd("@/etc/hosts", cwd)).toBe(join(cwd, "@", "etc", "hosts"));
	});

	it("write puts the file at the real place", async () => {
		const { createWriteToolDefinition } = await import("../src/core/tools/write.ts");
		const target = join(cwd, "src", "new.txt");
		await createWriteToolDefinition(cwd).execute("w", { path: `@${target}`, content: "new" }, undefined, undefined, {
			cwd,
		} as never);
		expect(readFileSync(target, "utf-8")).toBe("new");
		expect(existsSync(join(cwd, "@"))).toBe(false);
	});
});
