#!/usr/bin/env node
// Smoke test for a packed rtx (the output of rtx/scripts/pack-rtx.mjs).
//
// Runs the packed CLI against a fake OpenAI-compatible server in an isolated home folder and checks
// what the RealTimeX desktop app relies on: the rebrand, an OpenAI-compatible Cloud and Local
// provider from models.json, exactly one request when the server fails, a loaded extension, the
// session file shape, a session file the host names, and the `rtx-run-settled` entry that marks the
// end of a run, also after a retry delayed by a slow extension. It also checks each RealTimeX
// customization listed in rtx/CUSTOMIZATIONS.md: rtx's own first sentence, no `<docs>` block, and that
// /bug, /share, /login and /changelog are not offered, do nothing, and are not suggested: after an
// error, at a crash, at the next start, in the model list, in settings, by /logout, or when no key is
// set. The
// checks in a real terminal need python3 and do not run on Windows.
//
// Usage: node rtx/test/smoke.mjs <packed rtx dir> [--expect-version <x.y.z>]

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const rtxDir = resolve(process.argv[2] ?? "");
const expectVersionIndex = process.argv.indexOf("--expect-version");
const expectVersion = expectVersionIndex > 0 ? process.argv[expectVersionIndex + 1] : undefined;
const cli = join(rtxDir, "dist", "bundle", "cli.js");
if (!existsSync(cli)) {
	console.error(`No packed rtx at ${rtxDir}. Usage: node rtx/test/smoke.mjs <packed rtx dir>`);
	process.exit(2);
}

const failures = [];
let passed = 0;

function check(name, ok, detail) {
	if (ok) {
		passed += 1;
		console.log(`ok   ${name}`);
		return;
	}
	failures.push(name);
	console.log(`FAIL ${name}${detail === undefined ? "" : `\n     ${JSON.stringify(detail)}`}`);
}

const requests = [];
let serverMode = "ok";

const server = createServer((request, response) => {
	let body = "";
	request.on("data", (chunk) => {
		body += chunk;
	});
	request.on("end", () => {
		let parsed;
		try {
			parsed = JSON.parse(body);
		} catch {
			parsed = undefined;
		}
		requests.push({ url: request.url, authorization: request.headers.authorization, body: parsed });
		if (serverMode === "bad-request") {
			// Not retryable, so rtx shows it as a final error turn.
			response.writeHead(400, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: "bad request", code: "invalid_request_error" } }));
			return;
		}
		if (serverMode === "fail" || serverMode === "fail-once") {
			if (serverMode === "fail-once") serverMode = "ok";
			response.writeHead(500, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: "boom", code: "server_error" } }));
			return;
		}
		const base = { id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: parsed?.model };
		const chunks = [
			{ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Hello from " }, finish_reason: null }] },
			{ ...base, choices: [{ index: 0, delta: { content: "the fake server." }, finish_reason: null }] },
			{ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
		];
		response.writeHead(200, { "content-type": "text/event-stream" });
		for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
		response.write("data: [DONE]\n\n");
		response.end();
	});
});

function run(args, env, cwd) {
	return new Promise((done) => {
		const child = spawn(process.execPath, [cli, ...args], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
		child.on("close", (code) => {
			clearTimeout(timer);
			done({ code, stdout: stdout.trim(), stderr: stderr.trim() });
		});
	});
}

function readSession(file) {
	return readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

function settledEntries(entries) {
	return entries.filter((entry) => entry.type === "custom" && entry.customType === "rtx-run-settled");
}

function newSessionFile(dir, before) {
	const added = readdirSync(dir).filter((name) => name.endsWith(".jsonl") && !before.includes(name));
	return added.length === 1 ? join(dir, added[0]) : undefined;
}

function sleepExtension(file, ms) {
	// A slow end-of-run handler, as a user's extension may have: rtx decides to retry only after it.
	return `let slept = false;\nmodule.exports = function slowEndExtension(pi) {\n\tpi.on("agent_end", async () => {\n\t\tif (slept) return;\n\t\tslept = true;\n\t\tawait new Promise((done) => setTimeout(done, ${ms}));\n\t\trequire("node:fs").writeFileSync(${JSON.stringify(file)}, "slept");\n\t});\n};\n`;
}

function completedTurns(entries) {
	return entries.filter(
		(entry) => entry.type === "message" && entry.message?.role === "assistant" && entry.message.stopReason === "stop",
	);
}

// The first sentence of rtx's system prompt (rtx/CUSTOMIZATIONS.md, "System prompt").
const RTX_FIRST_SENTENCE =
	"You are rtx, the RealTimeX coding agent. Help users inspect files, run commands, and modify code.";
// The commands rtx turns off, with the description upstream pi shows for each in the command list.
const COMMANDS_OFF = [
	{ name: "bug", prefix: "/bu", description: "Report a bug" },
	{ name: "share", prefix: "/sha", description: "Share session" },
	{ name: "login", prefix: "/logi", description: "Configure provider authentication" },
	{ name: "changelog", prefix: "/chang", description: "Show changelog entries" },
];

function systemPromptOf(request) {
	const first = request?.body?.messages?.[0];
	if (!first || (first.role !== "system" && first.role !== "developer")) return undefined;
	if (typeof first.content === "string") return first.content;
	return Array.isArray(first.content) ? first.content.map((part) => part.text ?? "").join("") : undefined;
}

function userTexts(request) {
	return (request?.body?.messages ?? [])
		.filter((message) => message.role === "user")
		.map((message) =>
			typeof message.content === "string"
				? message.content
				: (message.content ?? []).map((part) => part.text ?? "").join(""),
		);
}

// Drives the interactive TUI in a pseudo-terminal. Each step sends keys, then reads the screen output
// for `wait` seconds, or until `until` (a regular expression) matches the step's output, at most
// `timeout` seconds. Returns each step's output with terminal escape codes removed.
const PTY_DRIVER = String.raw`
import fcntl, json, os, pty, re, select, signal, struct, sys, termios, time
cfg = json.loads(sys.stdin.read())
pid, fd = pty.fork()
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 60, 200, 0, 0))
    os.chdir(cfg["cwd"])
    os.execve(cfg["argv"][0], cfg["argv"], cfg["env"])
ansi = re.compile(r"\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[P^_][^\x1b]*\x1b\\|\x1b[@-Z\\-_]")
results = []
for step in cfg["steps"]:
    if "send" in step:
        os.write(fd, step["send"].encode())
    raw = bytearray()
    pattern = re.compile(step["until"]) if "until" in step else None
    end = time.time() + (step.get("timeout", 30) if pattern else step.get("wait", 1))
    settling = False
    while time.time() < end:
        ready, _, _ = select.select([fd], [], [], 0.1)
        if fd in ready:
            try:
                data = os.read(fd, 65536)
            except OSError:
                data = b""
            if not data:
                break
            raw.extend(data)
        if pattern and not settling and pattern.search(ansi.sub("", raw.decode("utf-8", "replace"))):
            # Keep reading for a moment: what follows the match belongs to this step.
            settling = True
            end = time.time() + step.get("settle", 0.5)
    text = ansi.sub("", raw.decode("utf-8", "replace"))
    results.append({"label": step.get("label", ""), "text": text, "matched": bool(pattern and pattern.search(text))})
try:
    os.kill(pid, signal.SIGKILL)
    os.waitpid(pid, 0)
except OSError:
    pass
sys.stdout.write(json.dumps(results))
`;

function canDriveTerminal() {
	if (process.platform === "win32") return false;
	return spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;
}

function runTui(args, env, cwd, steps) {
	return new Promise((done) => {
		const child = spawn("python3", ["-c", PTY_DRIVER], { stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.on("close", () => {
			try {
				done(Object.fromEntries(JSON.parse(stdout).map((step) => [step.label, step])));
			} catch {
				done({ error: stderr || stdout });
			}
		});
		child.stdin.end(JSON.stringify({ argv: [process.execPath, cli, ...args], env, cwd, steps }));
	});
}

async function main() {
	await new Promise((listening) => server.listen(0, "127.0.0.1", listening));
	const port = server.address().port;
	const work = mkdtempSync(join(tmpdir(), "rtx-smoke-"));
	const home = join(work, "home");
	const project = join(work, "project");
	const agentDir = join(work, "agent");
	const sessionsDir = join(work, "sessions");
	const marker = join(work, "extension-loaded");
	for (const dir of [home, project, join(agentDir, "extensions"), sessionsDir]) mkdirSync(dir, { recursive: true });

	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				"realtimex-cloud": {
					baseUrl: `http://127.0.0.1:${port}`,
					api: "openai-completions",
					apiKey: "${REALTIMEX_AI_API_KEY}",
					compat: { supportsStore: false },
					models: [
						{
							id: "cloud-model",
							name: "Cloud model",
							reasoning: false,
							input: ["text"],
							contextWindow: 128000,
							maxTokens: 8192,
							compat: {
								supportsStore: false,
								supportsDeveloperRole: false,
								supportsUsageInStreaming: true,
								supportsReasoningEffort: false,
								maxTokensField: "max_completion_tokens",
							},
						},
					],
				},
				"realtimex-local": {
					baseUrl: `http://127.0.0.1:${port}/local/v1`,
					api: "openai-completions",
					apiKey: "${REALTIMEX_LOCAL_BRIDGE_API_KEY}",
					compat: {
						supportsStore: false,
						supportsDeveloperRole: false,
						supportsUsageInStreaming: false,
						supportsReasoningEffort: false,
						maxTokensField: "max_tokens",
					},
					models: [
						{ id: "local-model", name: "Local model", input: ["text"], contextWindow: 8192, maxTokens: 2048 },
					],
				},
			},
		}),
	);
	// No automatic repeat of a paid request: the desktop app pins these for RealTimeX Cloud.
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({
			defaultProvider: "realtimex-cloud",
			defaultModel: "cloud-model",
			defaultThinkingLevel: "off",
			retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
			compaction: { enabled: false },
		}),
	);
	// A CommonJS extension, as the desktop app ships one. Loading it needs the `jiti` runtime package.
	writeFileSync(
		join(agentDir, "extensions", "marker.js"),
		`const fs = require("node:fs");\nmodule.exports = function markerExtension(pi) {\n\tpi.on("turn_end", () => fs.writeFileSync(${JSON.stringify(marker)}, "loaded"));\n};\n`,
	);

	const baseEnv = {
		HOME: home,
		USERPROFILE: home,
		PATH: process.env.PATH ?? "",
		SystemRoot: process.env.SystemRoot ?? "",
		TERM: "xterm-256color",
		PI_OFFLINE: "1",
		REALTIMEX_AI_API_KEY: "fake-cloud-key",
		REALTIMEX_LOCAL_BRIDGE_API_KEY: "fake-local-key",
	};
	const env = { ...baseEnv, RTX_CODING_AGENT_DIR: agentDir, RTX_CODING_AGENT_SESSION_DIR: sessionsDir };
	const cloud = ["--provider", "realtimex-cloud", "--model", "cloud-model"];

	let result = await run(["--version"], baseEnv, project);
	check("--version prints a version", /^\d+\.\d+\.\d+/.test(result.stdout), result);
	if (expectVersion) check(`--version is ${expectVersion}`, result.stdout === expectVersion, result.stdout);

	result = await run(["--help"], baseEnv, project);
	check("help names the command rtx", /^rtx - /m.test(result.stdout) && /\n\s+rtx \[options\]/.test(result.stdout), {
		head: result.stdout.slice(0, 120),
	});

	const packed = JSON.parse(readFileSync(join(rtxDir, "package.json"), "utf8"));
	check("the package turns rtx's source customizations on", packed.rtx?.customizations === true, packed.rtx);

	result = await run([...cloud, "-p", "Say hi"], env, project);
	let sent = requests.splice(0);
	check("Cloud provider answers", result.code === 0 && result.stdout === "Hello from the fake server.", result);
	const prompt = systemPromptOf(sent[0]) ?? "";
	check("the system prompt opens with rtx's own first sentence", prompt.startsWith(RTX_FIRST_SENTENCE), {
		head: prompt.slice(0, 160),
	});
	check(
		"the system prompt has no <docs> block and does not point to pi's documentation",
		prompt.length > 0 && !prompt.includes("<docs>") && !/Pi documentation|pi docs/i.test(prompt),
		{ docsAt: prompt.indexOf("<docs>") },
	);
	check(
		"Cloud request goes to /chat/completions with the key and max_completion_tokens",
		sent.length === 1 &&
			sent[0].url === "/chat/completions" &&
			sent[0].authorization === "Bearer fake-cloud-key" &&
			typeof sent[0].body?.max_completion_tokens === "number",
		sent.map((request) => ({ url: request.url, keys: Object.keys(request.body ?? {}) })),
	);
	check("the extension loaded and saw the turn end", existsSync(marker));

	const sessionFiles = readdirSync(sessionsDir).filter((name) => name.endsWith(".jsonl"));
	check("one session file is written to the session folder", sessionFiles.length === 1, sessionFiles);
	if (sessionFiles.length > 0) {
		const entries = readSession(join(sessionsDir, sessionFiles[0]));
		const header = entries[0];
		check(
			"session header carries type, id and the working folder",
			header?.type === "session" && typeof header.id === "string" && typeof header.cwd === "string",
			header,
		);
		const turns = completedTurns(entries);
		const text = turns[0]?.message.content?.find((block) => block.type === "text")?.text;
		check("the finished turn is an assistant message with stopReason stop", text === "Hello from the fake server.", {
			types: entries.map((entry) => entry.type),
		});
		const settled = settledEntries(entries);
		check(
			"the run ends with one rtx-run-settled entry after the turn",
			settled.length === 1 && entries.at(-1) === settled[0] && settled[0].data?.aborted === false,
			{ types: entries.map((entry) => entry.customType ?? entry.message?.stopReason ?? entry.type) },
		);
	}

	result = await run(["--provider", "realtimex-local", "--model", "local-model", "-p", "Say hi"], env, project);
	sent = requests.splice(0);
	check(
		"Local provider answers on its own base path with max_tokens",
		result.code === 0 &&
			sent.length === 1 &&
			sent[0].url === "/local/v1/chat/completions" &&
			typeof sent[0].body?.max_tokens === "number",
		{ result, urls: sent.map((request) => request.url) },
	);

	serverMode = "fail";
	let before = readdirSync(sessionsDir);
	result = await run([...cloud, "-p", "Say hi"], env, project);
	sent = requests.splice(0);
	check("a failing server gets exactly one request", result.code !== 0 && sent.length === 1, {
		code: result.code,
		requests: sent.length,
	});
	serverMode = "ok";
	let sessionFile = newSessionFile(sessionsDir, before);
	let entries = sessionFile ? readSession(sessionFile) : [];
	check(
		"a failed turn is an error message followed by one rtx-run-settled entry",
		entries.at(-2)?.message?.stopReason === "error" &&
			settledEntries(entries).length === 1 &&
			entries.at(-1)?.customType === "rtx-run-settled",
		{ types: entries.map((entry) => entry.customType ?? entry.message?.stopReason ?? entry.type) },
	);

	// Retries on, as for a Local model, and an extension whose end-of-run handler takes 6 s. rtx
	// writes the retry's omission only after that handler, so the run must not count as settled
	// before the retried answer.
	const retryAgentDir = join(work, "agent-retry");
	const retrySessionsDir = join(work, "sessions-retry");
	const slept = join(work, "slow-extension-slept");
	for (const dir of [join(retryAgentDir, "extensions"), retrySessionsDir]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(retryAgentDir, "models.json"), readFileSync(join(agentDir, "models.json")));
	writeFileSync(
		join(retryAgentDir, "settings.json"),
		JSON.stringify({
			defaultProvider: "realtimex-local",
			defaultModel: "local-model",
			defaultThinkingLevel: "off",
			retry: { enabled: true, maxRetries: 2, baseDelayMs: 10, provider: { maxRetries: 0 } },
			compaction: { enabled: false },
		}),
	);
	writeFileSync(join(retryAgentDir, "extensions", "slow-end.js"), sleepExtension(slept, 6000));
	serverMode = "fail-once";
	result = await run(
		["--provider", "realtimex-local", "--model", "local-model", "-p", "Say hi"],
		{ ...env, RTX_CODING_AGENT_DIR: retryAgentDir, RTX_CODING_AGENT_SESSION_DIR: retrySessionsDir },
		project,
	);
	sent = requests.splice(0);
	serverMode = "ok";
	sessionFile = newSessionFile(retrySessionsDir, []);
	entries = sessionFile ? readSession(sessionFile) : [];
	const kinds = entries.map((entry) => entry.customType ?? entry.message?.stopReason ?? entry.type);
	const errorAt = kinds.indexOf("error");
	const stopAt = kinds.indexOf("stop");
	check(
		"a retried error after a slow extension settles once, after the retried answer",
		result.code === 0 &&
			sent.length === 2 &&
			existsSync(slept) &&
			errorAt >= 0 &&
			stopAt > errorAt &&
			settledEntries(entries).length === 1 &&
			kinds.at(-1) === "rtx-run-settled",
		{ code: result.code, requests: sent.length, kinds },
	);

	result = await run(
		[...cloud, "-p", "Say hi"],
		{ ...baseEnv, PI_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_SESSION_DIR: sessionsDir },
		project,
	);
	requests.splice(0);
	check("the agent folder comes from RTX_CODING_AGENT_DIR, not PI_CODING_AGENT_DIR", result.code !== 0, result);

	const hostSession = join(sessionsDir, "realtimex", "22222222-2222-4222-8222-222222222222.jsonl");
	mkdirSync(join(sessionsDir, "realtimex"), { recursive: true });
	result = await run([...cloud, "--session", hostSession, "-p", "--", "Say hi"], env, project);
	check("--session <new path> creates the session file at that path", result.code === 0 && existsSync(hostSession), result);
	result = await run([...cloud, "--session", hostSession, "-p", "--", "Again"], env, project);
	requests.splice(0);
	check(
		"--session <same path> resumes it",
		result.code === 0 && existsSync(hostSession) && completedTurns(readSession(hostSession)).length === 2,
		result,
	);

	const { REALTIMEX_AI_API_KEY: _key, ...envWithoutKey } = env;
	result = await run([...cloud, "-p", "Say hi"], envWithoutKey, project);
	requests.splice(0);
	check(
		"with no key, the provider help does not suggest /login",
		result.code !== 0 && /No API key found/.test(result.stderr) && !result.stderr.includes("/login"),
		result.stderr.slice(0, 300),
	);

	if (canDriveTerminal()) {
		await terminalChecks({ env, work, agentDir, project });
	} else if (process.platform === "win32") {
		console.log("skip the terminal checks (no pseudo-terminal on Windows)");
	} else {
		check("python3 is available for the terminal checks", false);
	}

	server.close();
	rmSync(work, { recursive: true, force: true });
	console.log(`\n${passed} passed, ${failures.length} failed`);
	process.exit(failures.length === 0 ? 0 : 1);
}

async function terminalChecks({ env, work, agentDir, project }) {
	const tuiEnv = { ...env, COLUMNS: "200", LINES: "60" };
	// A real crash: an extension throws outside any handler, so rtx exits through its crash handler.
	const crashAgentDir = join(work, "agent-crash");
	mkdirSync(join(crashAgentDir, "extensions"), { recursive: true });
	writeFileSync(join(crashAgentDir, "models.json"), readFileSync(join(agentDir, "models.json")));
	writeFileSync(join(crashAgentDir, "settings.json"), readFileSync(join(agentDir, "settings.json")));
	writeFileSync(
		join(crashAgentDir, "extensions", "crash.js"),
		`module.exports = function crashExtension(pi) {\n\tpi.on("turn_start", () => {\n\t\tsetTimeout(() => {\n\t\t\tthrow new Error("smoke test crash");\n\t\t}, 0);\n\t});\n};\n`,
	);
	const crashRun = await runTui([], { ...tuiEnv, RTX_CODING_AGENT_DIR: crashAgentDir }, project, [
		{ label: "start", until: "cloud-model", timeout: 60, settle: 1 },
		{ label: "crash", send: "Crash now\r", until: "uncaughtException", timeout: 30, settle: 2 },
	]);
	requests.splice(0);
	const crashText = crashRun.crash?.text ?? "";
	check(
		"a crash does not suggest /bug",
		crashRun.crash?.matched === true && !crashText.includes("/bug"),
		crashRun.error ?? crashText.slice(-500),
	);
	// The next start tells the person about that crash.
	if (existsSync(join(crashAgentDir, "crashes.json"))) {
		writeFileSync(join(agentDir, "crashes.json"), readFileSync(join(crashAgentDir, "crashes.json")));
	}

	// Skills whose names fuzzy-match the commands rtx turns off: "/share" matched
	// skill:realtimex-human-requests, and Enter applied it (app #3740, QA D1).
	const SKILL_BODY = "SMOKE-SKILL-BODY";
	for (const name of ["realtimex-human-requests", "debug-login-changelog-notes"]) {
		mkdirSync(join(agentDir, "skills", name), { recursive: true });
		writeFileSync(
			join(agentDir, "skills", name, "SKILL.md"),
			`---\nname: ${name}\ndescription: Smoke test skill ${name}.\n---\n\n${SKILL_BODY} ${name}\n`,
		);
	}

	const backspaces = (text) => "\x7f".repeat(text.length);
	const steps = [{ label: "start", until: "crashed on", timeout: 60, settle: 2 }];
	for (const command of COMMANDS_OFF) {
		steps.push({ label: `list ${command.name}`, send: command.prefix, wait: 1.5 });
		steps.push({ label: `clear ${command.name}`, send: backspaces(command.prefix), wait: 0.5 });
	}
	// Typed exactly, then Enter once the menu would be up.
	for (const command of COMMANDS_OFF) {
		steps.push({ label: `exact ${command.name}`, send: `/${command.name}`, wait: 1.5 });
		steps.push({ label: `enter ${command.name}`, send: "\r", wait: 2 });
	}
	// The skills do come up for text that is not a command rtx turns off.
	steps.push({ label: "list skill", send: "/human", wait: 1.5 });
	steps.push({ label: "clear skill", send: backspaces("/human"), wait: 0.5 });
	// A command rtx keeps, so the checks above know the command list does show.
	steps.push({ label: "list logout", send: "/logo", wait: 1.5 });
	steps.push({ label: "clear logout", send: backspaces("/logo"), wait: 0.5 });
	steps.push({ label: "logout", send: "/logout\r", wait: 1.5 });
	steps.push({ label: "model", send: "/model\r", wait: 2 });
	steps.push({ label: "close model", send: "\x1b", wait: 1 });
	steps.push({ label: "settings share", send: "/settings\r", wait: 1.5 });
	steps.push({ label: "search share", send: "share", wait: 1.5 });
	steps.push({ label: "search transport", send: `${backspaces("share")}transport`, wait: 1.5 });
	steps.push({ label: "close settings", send: "\x1b", wait: 1 });
	steps.push({ label: "close settings 2", send: "\x1b", wait: 1 });
	for (const command of COMMANDS_OFF) {
		steps.push({ label: `run ${command.name}`, send: `/${command.name}\r`, wait: 2 });
	}
	steps.push({ label: "prompt", send: "Say hi\r", until: "Hello from the fake server", timeout: 30, settle: 1 });
	steps.push({ label: "set error", wait: 0.2 });
	steps.push({ label: "error turn", send: "Fail now\r", until: "bad request", timeout: 30, settle: 2 });

	requests.splice(0);
	// The server fails from the second prompt on; runTui sends the steps in order, so switch the mode
	// once the first answer has arrived.
	const watcher = setInterval(() => {
		if (requests.length >= 1) serverMode = "bad-request";
	}, 50);
	const tui = await runTui([], tuiEnv, project, steps);
	clearInterval(watcher);
	serverMode = "ok";
	const sent = requests.splice(0);
	if (tui.error) {
		check("the interactive terminal runs", false, tui.error.slice(0, 400));
		return;
	}
	check("the interactive terminal starts", tui.start?.matched === true, tui.start?.text.slice(-400));

	const startText = tui.start?.text ?? "";
	check(
		"the crash notice at start does not suggest /bug",
		/crashed on/.test(startText) && !startText.includes("/bug"),
		startText.slice(startText.indexOf("crashed") - 20, startText.indexOf("crashed") + 200),
	);

	check("the command list shows /logout, which rtx keeps", /Remove provider authentication/.test(tui["list logout"]?.text ?? ""), {
		screen: (tui["list logout"]?.text ?? "").slice(-300),
	});
	for (const command of COMMANDS_OFF) {
		const listed = tui[`list ${command.name}`]?.text ?? "";
		check(`/${command.name} is not offered in the command list`, !listed.includes(command.description), {
			typed: command.prefix,
			screen: listed.slice(-300),
		});
	}
	check("skills still come up in the command list", /skill:realtimex-human-requests/.test(tui["list skill"]?.text ?? ""), {
		screen: (tui["list skill"]?.text ?? "").slice(-300),
	});
	for (const command of COMMANDS_OFF) {
		const exact = tui[`exact ${command.name}`]?.text ?? "";
		const entered = tui[`enter ${command.name}`]?.text ?? "";
		check(
			`typed exactly, /${command.name} brings up no suggestion and Enter sends nothing`,
			exact.includes(`/${command.name}`) &&
				!/skill:/.test(exact.slice(exact.lastIndexOf(`/${command.name}`))) &&
				!entered.includes(SKILL_BODY),
			{ exact: exact.slice(-300), entered: entered.slice(-300) },
		);
	}
	const logoutText = tui.logout?.text ?? "";
	check(
		"/logout does not mention /login",
		/No stored credentials to remove/.test(logoutText) && !logoutText.includes("/login"),
		logoutText.slice(-300),
	);
	const modelText = tui.model?.text ?? "";
	check(
		"the model list hint does not suggest /login",
		/Only showing models from configured providers/.test(modelText) && !modelText.includes("/login"),
		modelText.slice(-300),
	);
	check(
		"settings have no /share destination",
		!/share destination/i.test(tui["search share"]?.text ?? "") && /Transport/.test(tui["search transport"]?.text ?? ""),
		{ share: (tui["search share"]?.text ?? "").slice(-300), transport: (tui["search transport"]?.text ?? "").slice(-200) },
	);
	const ranCommands = COMMANDS_OFF.map((command) => tui[`run ${command.name}`]?.text ?? "").join("\n");
	check(
		"/bug, /share, /login and /changelog do nothing",
		!/What's New|No changelog entries|Pi developers|Bug report|GitHub CLI|gist|Radius|Sign in with|No login methods/i.test(ranCommands) &&
			!sent.some((request) => userTexts(request).some((text) => COMMANDS_OFF.some((c) => text.includes(`/${c.name}`)))) &&
			!sent.some((request) => userTexts(request).some((text) => text.includes(SKILL_BODY))) &&
			tui.prompt?.matched === true &&
			userTexts(sent[0]).at(-1) === "Say hi",
		{ requests: sent.map((request) => userTexts(request).at(-1)), screen: ranCommands.slice(-600) },
	);

	const errorText = tui["error turn"]?.text ?? "";
	check(
		"an error turn does not suggest /bug",
		tui["error turn"]?.matched === true && !errorText.includes("/bug"),
		errorText.slice(-500),
	);
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
