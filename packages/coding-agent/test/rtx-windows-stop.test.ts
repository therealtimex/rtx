// RealTimeX addition (rtx/CUSTOMIZATIONS.md): the kill set of a Windows stop (app #3875, ADR-3875).
import type * as ChildProcess from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
	parseCygwinProcessList,
	rtxKillWindowsGroup,
	rtxTrackWindowsStop,
	rtxUntrackWindowsStop,
	rtxWindowsRunner,
	rtxWithWindowsGroups,
	secondPassKillSet,
	windowsKillSet,
} from "../src/rtx/windows-stop.ts";

const { spawnSyncMock } = vi.hoisted(() => ({ spawnSyncMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof ChildProcess>()),
	spawnSync: spawnSyncMock,
}));

// `ps.exe -a` of the probe's B4 form (three scripts started at once, app #3875 out2.json): the command's
// shell is Cygwin pid 399 (Windows pid 11464), led by the launcher, Windows pid 3224. 401 to 403 are the
// scripts, 404 to 406 their `sleep`s. 1, 200 and 407 belong to other groups: another Git Bash window, a
// process from yesterday (STIME with a space), and the listing itself. One row carries a status letter.
const HEADER = "      PID    PPID    PGID     WINPID   TTY         UID    STIME COMMAND";
const ROWS = [
	"        1       0       1       7596  ?         197609 08:12:33 /usr/bin/bash",
	"      200       1     200       5000  pty0      197609   Dec 13 /usr/bin/bash",
	"      399       1     399      11464  ?         197609 15:20:01 /usr/bin/bash",
	"      401     399     399       1064  ?         197609 15:20:01 /usr/bin/bash",
	"      402     399     399      12748  ?         197609 15:20:01 /usr/bin/bash",
	"      403     399     399       8260  ?         197609 15:20:01 /usr/bin/bash",
	"      404     401     399      15264  ?         197609 15:20:01 /usr/bin/sleep",
	"      405     402     399      12212  ?         197609 15:20:01 /usr/bin/sleep",
	"I     406     403     399       9136  ?         197609 15:20:01 /usr/bin/sleep",
	"      407       1     407       6000  ?         197609 15:20:05 /usr/bin/ps",
];
const LISTING = [HEADER, ...ROWS].join("\r\n");
const SHELL = 3224;
const GROUP = [11464, 1064, 12748, 8260, 15264, 12212, 9136];

describe("windowsKillSet", () => {
	it("ends the shell and every member of its group, nothing of another group", () => {
		expect(windowsKillSet(LISTING, SHELL, 399, false)).toEqual([SHELL, ...GROUP]);
	});

	it("leaves a group alone when the shell exited and its pid now has a process", () => {
		expect(windowsKillSet(LISTING, SHELL, 399, true)).toEqual([SHELL]);
	});

	it("ends the orphans of a shell that exited when no process has its pid", () => {
		const withoutLeader = [HEADER, ...ROWS.filter((row) => !/^\s+399\s/.test(row))].join("\n");
		expect(windowsKillSet(withoutLeader, SHELL, 399, true)).toEqual([SHELL, ...GROUP.slice(1)]);
	});

	it("reads a row with a status letter in the first column", () => {
		expect(parseCygwinProcessList(LISTING)?.find((row) => row.pid === 406)).toEqual({
			pid: 406,
			pgid: 399,
			winpid: 9136,
		});
	});

	it("gives up on output it cannot read, so the caller falls back to the shell's tree", () => {
		expect(windowsKillSet("", SHELL, 399, false)).toBeUndefined();
		expect(
			windowsKillSet("PID PPID PGID TTY UID STIME COMMAND\n1 0 1 ? 1 08:00:00 bash", SHELL, 1, false),
		).toBeUndefined();
		expect(
			windowsKillSet(`${HEADER}\n      abc       1     399      11464  ? 1 15:20:01 bash`, SHELL, 399, false),
		).toBeUndefined();
	});
});

// After the first taskkill the shell and its leader are gone; the group id can be reused before the second
// listing (review r1 P1).
describe("secondPassKillSet", () => {
	const leftover = "      404     401     399      15264  ?         197609 15:20:01 /usr/bin/sleep";

	it("ends a member of the original group that the first pass missed", () => {
		const listing = [HEADER, ROWS[1], leftover, ROWS[9]].join("\n");
		expect(secondPassKillSet(listing, SHELL, 399)).toEqual([15264]);
	});

	it("ends nothing when a stranger now holds the group id as its pid, neither it nor its group", () => {
		const stranger = [
			"      399       1     500      22222  ?         197609 15:20:03 /usr/bin/bash",
			"      501     399     500      22223  ?         197609 15:20:03 /usr/bin/sleep",
		];
		const listing = [HEADER, ROWS[1], ...stranger, leftover].join("\n");
		expect(secondPassKillSet(listing, SHELL, 399)).toEqual([]);
	});

	it("ends nothing on output it cannot read", () => {
		expect(secondPassKillSet("", SHELL, 399)).toEqual([]);
	});
});

// rtx's exit clean-up runs right before exit: every listing together gets 500 ms (review r1 P2).
describe("rtxWithWindowsGroups", () => {
	const dir = mkdtempSync(join(tmpdir(), "rtx-windows-stop-"));
	const shells = [
		{ pid: SHELL, group: 399, processList: "C:/Git/usr/bin/ps.exe", pidFile: join(dir, "a.pid") },
		{ pid: 4000, group: 200, processList: "C:/msys64/usr/bin/ps.exe", pidFile: join(dir, "b.pid") },
	];
	const running = { exitCode: null, signalCode: null } as unknown as ChildProcess.ChildProcess;

	afterEach(() => {
		for (const shell of shells) rtxUntrackWindowsStop(shell.pid, shell.pidFile);
		spawnSyncMock.mockReset();
		vi.restoreAllMocks();
	});

	function track(list: typeof shells) {
		for (const shell of list) {
			writeFileSync(shell.pidFile, String(shell.group));
			rtxTrackWindowsStop(shell.pid, shell.pidFile, shell.processList, running);
		}
	}

	it("lists once per install and adds every group's members", () => {
		track(shells.map((shell) => ({ ...shell, processList: shells[0].processList })));
		vi.spyOn(performance, "now").mockReturnValue(1_000);
		spawnSyncMock.mockReturnValue({ status: 0, stdout: LISTING });
		expect(rtxWithWindowsGroups([SHELL, 4000])).toEqual([SHELL, 4000, ...GROUP, 5000]);
		expect(spawnSyncMock).toHaveBeenCalledTimes(1);
		expect(spawnSyncMock.mock.calls[0][2]).toMatchObject({ timeout: 500 });
	});

	it("shares one 500 ms budget: a second install's listing that no longer fits is skipped", () => {
		track(shells);
		let now = 1_000;
		vi.spyOn(performance, "now").mockImplementation(() => now);
		spawnSyncMock.mockImplementation(() => {
			now += 500;
			return { status: 0, stdout: LISTING };
		});
		expect(rtxWithWindowsGroups([SHELL, 4000])).toEqual([SHELL, 4000, ...GROUP]);
		expect(spawnSyncMock).toHaveBeenCalledTimes(1);
	});

	it("gives the second listing only what is left of the budget", () => {
		track(shells);
		let now = 1_000;
		vi.spyOn(performance, "now").mockImplementation(() => now);
		spawnSyncMock.mockImplementation(() => {
			now += 300;
			return { status: 0, stdout: LISTING };
		});
		rtxWithWindowsGroups([SHELL, 4000]);
		expect(spawnSyncMock.mock.calls.map((call) => call[2].timeout)).toEqual([500, 200]);
	});

	it("leaves a stop to upstream's taskkill when there is nothing to go on", () => {
		const taskkill = "C:/Windows/System32/taskkill.exe";
		expect(rtxKillWindowsGroup(SHELL, taskkill)).toBe(false); // a shell rtx did not start this way
		rtxTrackWindowsStop(SHELL, shells[0].pidFile, shells[0].processList, running);
		rmSync(shells[0].pidFile, { force: true });
		expect(rtxKillWindowsGroup(SHELL, taskkill)).toBe(false); // the shell has not written its group yet
		writeFileSync(shells[0].pidFile, "");
		expect(rtxKillWindowsGroup(SHELL, taskkill)).toBe(false); // nor finished writing it
		expect(spawnSyncMock).not.toHaveBeenCalled();
	});

	it("keeps only the shells' own trees when the listing fails", () => {
		track(shells);
		spawnSyncMock.mockReturnValue({ status: null, stdout: "" });
		expect(rtxWithWindowsGroups([SHELL, 4000])).toEqual([SHELL, 4000]);
	});

	afterAll(() => rmSync(dir, { recursive: true, force: true }));
});

describe("rtxWindowsRunner", () => {
	const upstream = `: "\${PI_BASH_COMMAND?pi: missing}"; eval -- "unset PI_BASH_COMMAND; $PI_BASH_COMMAND"`;

	it("writes the shell's pid first, on the same line, and unsets both variables before the command", () => {
		const runner = rtxWindowsRunner(upstream, "PI_BASH_COMMAND");
		expect(runner).toBe(
			`{ printf '%s' "$$" > "$RTX_SHELL_PID_FILE"; } 2>/dev/null; : "\${PI_BASH_COMMAND?pi: missing}"; eval -- "unset PI_BASH_COMMAND RTX_SHELL_PID_FILE; $PI_BASH_COMMAND"`,
		);
		expect(runner).not.toContain("\n");
	});

	it("does nothing when upstream's runner changed shape", () => {
		expect(rtxWindowsRunner('eval -- "$PI_BASH_COMMAND"', "PI_BASH_COMMAND")).toBeUndefined();
	});
});
