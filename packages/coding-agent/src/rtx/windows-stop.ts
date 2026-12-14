// RealTimeX addition (rtx/CUSTOMIZATIONS.md). Not part of upstream pi.
//
// On Windows, Stop, a command's time limit and the exit clean-up end every program a Git Bash command
// started (RealTimeX app #3875, ADR-3875). Upstream ends a command with `taskkill /F /T` on the shell, which
// follows Windows parent links. The Cygwin runtime under Git Bash, MSYS2 and Cygwin starts a program through
// a helper process that exits at once, so every program a script starts and every background job has a
// Windows parent that is gone, and `taskkill /T` misses it. All of them stay in the process group of the
// command's shell in the runtime's own process list (`ps.exe -a`), so rtx reads that list and ends every
// member's Windows tree together with the shell's tree.
//
// The shell tells rtx its group: the runner writes `$$` (the shell's Cygwin pid, the group leader) to the
// file named in RTX_SHELL_PID_FILE before it runs the command. Anything that does not work out (no ps.exe
// next to the shell, no file yet, ps.exe slow or unreadable) falls back to upstream's single taskkill.
// Off unless the shipped package turns rtx's customizations on.

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { performance } from "node:perf_hooks";
import { RTX_CUSTOMIZATIONS } from "./customizations.ts";

/** Environment variable naming the file the shell writes its Cygwin pid to. */
export const RTX_SHELL_PID_FILE_ENV_VAR = "RTX_SHELL_PID_FILE";

/** Budget for one `ps.exe -a` listing. Past it, the stop falls back to upstream's taskkill. */
const PROCESS_LIST_TIMEOUT_MS = 500;

/**
 * The `ps.exe` of the bash install that runs the command, or undefined (then nothing changes). Each
 * Cygwin-type install has its own process table, so it is looked for next to the shell, never on PATH:
 * `<dir>\ps.exe` (Git for Windows' or MSYS2's `usr\bin\bash.exe`, Cygwin's `bin\bash.exe`), then
 * `<dir>\..\usr\bin\ps.exe` (Git for Windows' `bin\bash.exe` launcher).
 */
export function rtxWindowsProcessList(shell: string): string | undefined {
	if (!RTX_CUSTOMIZATIONS || process.platform !== "win32") return undefined;
	const dir = win32.dirname(win32.normalize(shell));
	for (const candidate of [win32.join(dir, "ps.exe"), win32.join(dir, "..", "usr", "bin", "ps.exe")]) {
		try {
			accessSync(candidate, constants.F_OK);
			return candidate;
		} catch {
			// Try the next place.
		}
	}
	return undefined;
}

/**
 * Upstream's runner with the pid write in front, on the same first line so `$LINENO` is unchanged. The
 * write happens before the command's first fork, and its failure is silent. The command's own environment
 * loses the variable together with upstream's. Returns undefined when upstream's runner changed shape.
 */
export function rtxWindowsRunner(upstreamRunner: string, commandEnvVar: string): string | undefined {
	const unset = `unset ${commandEnvVar};`;
	if (!upstreamRunner.includes(unset)) return undefined;
	const write = `{ printf '%s' "$$" > "$${RTX_SHELL_PID_FILE_ENV_VAR}"; } 2>/dev/null; `;
	return write + upstreamRunner.replace(unset, `unset ${commandEnvVar} ${RTX_SHELL_PID_FILE_ENV_VAR};`);
}

interface StopHint {
	pidFile: string;
	processList: string;
	child: ChildProcess;
}

const hints = new Map<number, StopHint>();

/** A new pid file path for one command: in the temp folder, with forward slashes so bash opens it as given. */
export function rtxNewShellPidFile(): string {
	return join(tmpdir(), `pi-bash-${randomBytes(8).toString("hex")}.pid`).replace(/\\/g, "/");
}

/** Remember how to find the group of a running shell. */
export function rtxTrackWindowsStop(shellPid: number, pidFile: string, processList: string, child: ChildProcess): void {
	hints.set(shellPid, { pidFile, processList, child });
}

/** Forget a shell that finished, and remove its pid file. */
export function rtxUntrackWindowsStop(shellPid: number | undefined, pidFile: string): void {
	if (shellPid !== undefined && hints.get(shellPid)?.pidFile === pidFile) hints.delete(shellPid);
	try {
		rmSync(pidFile, { force: true });
	} catch {
		// A file left in the temp folder is harmless.
	}
}

function readGroupId(pidFile: string): number | undefined {
	try {
		const text = readFileSync(pidFile, "utf8").trim();
		return /^\d+$/.test(text) ? Number(text) : undefined;
	} catch {
		return undefined;
	}
}

function hasExited(child: ChildProcess): boolean {
	return child.exitCode !== null || child.signalCode !== null;
}

interface ProcessRow {
	pid: number;
	pgid: number;
	winpid: number;
}

/**
 * Rows of `ps.exe -a` (`PID PPID PGID WINPID TTY UID STIME COMMAND`), read by the header's column names. A
 * row may start with a status letter. Undefined when the output cannot be read.
 */
export function parseCygwinProcessList(output: string): ProcessRow[] | undefined {
	const lines = output.split(/\r?\n/).filter((line) => line.trim() !== "");
	const header = lines.shift()?.trim().split(/\s+/);
	if (!header) return undefined;
	const pidAt = header.indexOf("PID");
	const pgidAt = header.indexOf("PGID");
	const winpidAt = header.indexOf("WINPID");
	const stimeAt = header.indexOf("STIME");
	if (pidAt < 0 || pgidAt < 0 || winpidAt < 0 || stimeAt < 0) return undefined;
	// The numbers come before STIME, which can hold a space ("Dec 14"), so only those columns are read.
	if (Math.max(pidAt, pgidAt, winpidAt) > stimeAt) return undefined;
	const rows: ProcessRow[] = [];
	for (const line of lines) {
		const fields = line
			.trim()
			.replace(/^[A-Za-z]\s+/, "")
			.split(/\s+/);
		const pid = Number(fields[pidAt]);
		const pgid = Number(fields[pgidAt]);
		const winpid = Number(fields[winpidAt]);
		if (![pid, pgid, winpid].every((value) => Number.isInteger(value) && value > 0)) return undefined;
		rows.push({ pid, pgid, winpid });
	}
	return rows;
}

/**
 * The Windows pids to end for a shell: the shell itself, and the Windows pid of every process in its group.
 * When the shell has already exited, its Cygwin pid (the group id) may belong to a stranger by now: the group
 * is ended only when no process has that pid any more (its members are then the dead shell's orphans).
 * Undefined when the listing cannot be read.
 */
export function windowsKillSet(
	psOutput: string,
	shellPid: number,
	groupId: number,
	shellExited: boolean,
): number[] | undefined {
	const rows = parseCygwinProcessList(psOutput);
	if (!rows) return undefined;
	const leader = rows.find((row) => row.pid === groupId);
	if (shellExited && leader) return [shellPid];
	const groups = new Set([groupId]);
	if (leader) groups.add(leader.pgid);
	const pids = new Set([shellPid]);
	for (const row of rows) if (groups.has(row.pgid)) pids.add(row.winpid);
	return [...pids];
}

/**
 * The second pass of a stop: members of the group that are still listed after the first taskkill ended the
 * shell and its leader. A process that holds the group id as its pid by now is a stranger that reused it:
 * then nothing is ended. Only the original group is ever looked at, never the group of a row with that pid.
 */
export function secondPassKillSet(psOutput: string, shellPid: number, groupId: number): number[] {
	return windowsKillSet(psOutput, shellPid, groupId, true)?.filter((pid) => pid !== shellPid) ?? [];
}

function listProcesses(processList: string): Promise<string | undefined> {
	return new Promise((done) => {
		let output = "";
		let finished = false;
		const finish = (value: string | undefined) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			done(value);
		};
		let child: ChildProcess;
		try {
			child = spawn(processList, ["-a"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
		} catch {
			finish(undefined);
			return;
		}
		const timer = setTimeout(() => {
			child.kill();
			finish(undefined);
		}, PROCESS_LIST_TIMEOUT_MS);
		child.stdout?.on("data", (chunk) => {
			output += chunk;
		});
		child.once("error", () => finish(undefined));
		child.once("close", (code) => finish(code === 0 ? output : undefined));
	});
}

function taskkill(taskkillPath: string, pids: number[]): Promise<void> {
	return new Promise((done) => {
		try {
			const child = spawn(taskkillPath, ["/F", "/T", ...pids.flatMap((pid) => ["/PID", String(pid)])], {
				stdio: "ignore",
				windowsHide: true,
			});
			child.once("error", () => done());
			child.once("close", () => done());
		} catch {
			done();
		}
	});
}

async function killGroup(shellPid: number, hint: StopHint, groupId: number, taskkillPath: string): Promise<void> {
	const listed = await listProcesses(hint.processList);
	const first = listed === undefined ? undefined : windowsKillSet(listed, shellPid, groupId, hasExited(hint.child));
	await taskkill(taskkillPath, first ?? [shellPid]);
	if (!first || first.length < 2) return;
	// A program the group started between the listing and the kill escaped the first pass.
	const relisted = await listProcesses(hint.processList);
	const left = relisted === undefined ? [] : secondPassKillSet(relisted, shellPid, groupId);
	if (left.length > 0) await taskkill(taskkillPath, left);
}

/**
 * Stop or time limit: end the shell's whole group, asynchronously. Returns false when there is nothing to
 * go on (customizations off, a shell rtx did not start this way, no group written yet); the caller then
 * does upstream's taskkill. Errors are swallowed like upstream's.
 */
export function rtxKillWindowsGroup(shellPid: number, taskkillPath: string): boolean {
	const hint = hints.get(shellPid);
	if (!hint) return false;
	const groupId = readGroupId(hint.pidFile);
	if (groupId === undefined) return false;
	killGroup(shellPid, hint, groupId, taskkillPath).catch(() => {});
	return true;
}

/**
 * Exit clean-up: the given shell pids plus every member of their groups, from one synchronous listing per
 * process list (in practice one). All listings share one 500 ms budget; a shell whose listing does not fit
 * keeps only its own tree. Returns the pids unchanged when there is nothing to go on.
 */
export function rtxWithWindowsGroups(shellPids: number[]): number[] {
	const pids = new Set(shellPids);
	const listings = new Map<string, string | undefined>();
	const deadline = performance.now() + PROCESS_LIST_TIMEOUT_MS;
	for (const shellPid of shellPids) {
		const hint = hints.get(shellPid);
		if (!hint) continue;
		const groupId = readGroupId(hint.pidFile);
		if (groupId === undefined) continue;
		if (!listings.has(hint.processList)) {
			const budget = Math.floor(deadline - performance.now());
			const result =
				budget > 0
					? spawnSync(hint.processList, ["-a"], { encoding: "utf8", timeout: budget, windowsHide: true })
					: undefined;
			listings.set(hint.processList, result?.status === 0 ? result.stdout : undefined);
		}
		const listed = listings.get(hint.processList);
		const set = listed === undefined ? undefined : windowsKillSet(listed, shellPid, groupId, hasExited(hint.child));
		for (const pid of set ?? []) pids.add(pid);
	}
	return [...pids];
}
