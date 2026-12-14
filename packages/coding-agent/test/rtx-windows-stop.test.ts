// RealTimeX addition (rtx/CUSTOMIZATIONS.md): the kill set of a Windows stop (app #3875, ADR-3875).
import { describe, expect, it } from "vitest";
import { parseCygwinProcessList, rtxWindowsRunner, windowsKillSet } from "../src/rtx/windows-stop.ts";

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
