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
// set. It also checks the state signals rtx writes for the desktop app (ADR-3759): nothing without
// REALTIMEX_RTX_SIGNALS_PATH; with it, ready, turn_start and turn_end with the user message's entry id,
// for a normal, a failed, a retried, a steered and a stopped turn. Esc during an automatic compaction
// stops the run, and during /compact cancels only the compaction (app #3847). The
// checks in a real terminal need python3 and do not run on Windows.
//
// Usage: node rtx/test/smoke.mjs <packed rtx dir> [--expect-version <x.y.z>]

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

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
const SLOW_ANSWER_MS = 4000;
let timeoutToolCommand = "";
let pathToolCalls = [];
let pathToolResults = [];
let timeoutToolResult;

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
		requests.push({ url: request.url, authorization: request.headers.authorization, body: parsed, at: Date.now() });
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
		if (serverMode === "compact") {
			// A compaction's summary request is held open until rtx goes away, as a slow Local model's is. The
			// tool call reports a context over the threshold, so rtx compacts before its next request.
			response.writeHead(200, { "content-type": "text/event-stream" });
			if (isCompactionRequest({ body: parsed })) {
				response.flushHeaders();
				return;
			}
			const send = (chunk) => response.write(`data: ${JSON.stringify(chunk)}\n\n`);
			const usage = (promptTokens) => ({ prompt_tokens: promptTokens, completion_tokens: 10, total_tokens: promptTokens + 10 });
			const toolRan = (parsed?.messages ?? []).some((message) => message.role === "tool");
			if (!toolRan && userTexts({ body: parsed }).at(-1) === COMPACT_TOOL_PROMPT) {
				const call = { index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "echo compact-me" }) } };
				send({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: null }] });
				send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
				send({ ...base, choices: [], usage: usage(COMPACT_CONTEXT_WINDOW - 1000) });
			} else {
				// A seed's answer is long, so a compaction has history to summarize; one after the tool is short.
				const text = toolRan ? "Done after the tool." : `Seed answer ${"lorem ipsum ".repeat(200)}`;
				send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] });
				send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
				send({ ...base, choices: [], usage: usage(1000) });
			}
			response.write("data: [DONE]\n\n");
			response.end();
			return;
		}
		if (serverMode === "tool" &&!(parsed?.messages ?? []).some((message) => message.role === "tool")) {
			// First a tool call that takes a few seconds, so that a test can type while the tool runs.
			response.writeHead(200, { "content-type": "text/event-stream" });
			const call = { index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "sleep 3" }) } };
			response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: null }] })}\n\n`);
			response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
			response.write("data: [DONE]\n\n");
			response.end();
			return;
		}
		if (serverMode === "path-tools") {
			// One file tool call per request, in order, then a plain answer.
			const done = (parsed?.messages ?? []).filter((message) => message.role === "tool");
			const next = pathToolCalls[done.length];
			response.writeHead(200, { "content-type": "text/event-stream" });
			const send = (chunk) => response.write(`data: ${JSON.stringify(chunk)}\n\n`);
			if (next) {
				const call = { index: 0, id: `call_${done.length + 1}`, type: "function", function: { name: next.name, arguments: JSON.stringify(next.args) } };
				send({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: null }] });
				send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
			} else {
				pathToolResults = done.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)));
				send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Noted." }, finish_reason: null }] });
				send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
			}
			response.write("data: [DONE]\n\n");
			response.end();
			return;
		}
		if (serverMode === "timeout-tool") {
			// A bash command with a 2 s time limit, then a plain answer once the tool's result is back.
			const result = (parsed?.messages ?? []).find((message) => message.role === "tool");
			response.writeHead(200, { "content-type": "text/event-stream" });
			const send = (chunk) => response.write(`data: ${JSON.stringify(chunk)}\n\n`);
			if (!result) {
				const args = JSON.stringify({ command: timeoutToolCommand, timeout: 2 });
				const call = { index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: args } };
				send({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: null }] });
				send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
			} else {
				timeoutToolResult = typeof result.content === "string" ? result.content : JSON.stringify(result.content);
				send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Noted." }, finish_reason: null }] });
				send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
			}
			response.write("data: [DONE]\n\n");
			response.end();
			return;
		}
		if (serverMode === "slow" || serverMode === "tool") {
			// Answers the last user message, with a pause in the middle of the answer so that a test can type
			// while rtx is working.
			const asked = userTexts({ body: parsed }).at(-1) ?? "";
			response.writeHead(200, { "content-type": "text/event-stream" });
			const send = (chunk) => response.write(`data: ${JSON.stringify(chunk)}\n\n`);
			send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Answer to " }, finish_reason: null }] });
			const timer = setTimeout(() => {
				send({ ...base, choices: [{ index: 0, delta: { content: `${asked}.` }, finish_reason: null }] });
				send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
				response.write("data: [DONE]\n\n");
				response.end();
			}, SLOW_ANSWER_MS);
			response.on("close", () => clearTimeout(timer));
			return;
		}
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
		const pid = child.pid;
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
			done({ code, pid, stdout: stdout.trim(), stderr: stderr.trim() });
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

function readSignals(file) {
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

function signalKinds(records) {
	return records.map((record) =>
		record.kind === "turn_end" ? `turn_end:${record.stopReason}` : record.kind === "turn_start" ? `turn_start:${record.how}` : record.kind,
	);
}

function userEntries(entries) {
	return entries.filter((entry) => entry.type === "message" && entry.message?.role === "user");
}

// Files under dir changed since sinceMs (node_modules skipped), for "nothing was written" checks.
function changedFiles(dir, sinceMs) {
	const found = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name !== "node_modules") found.push(...changedFiles(path, sinceMs));
		} else if (entry.isFile() && statSync(path).mtimeMs >= sinceMs) found.push(path);
	}
	return found;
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

// A compaction's summary request, told apart by its system prompt (pi's SUMMARIZATION_SYSTEM_PROMPT).
function isCompactionRequest(request) {
	return (systemPromptOf(request) ?? "").startsWith("You are a context summarization assistant");
}

// The compaction checks (app #3847): the model's context window, and the prompt whose tool call fills it.
const COMPACT_CONTEXT_WINDOW = 16000;
const COMPACT_TOOL_PROMPT = "Run the tool";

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

	await copiedAtChecks({ env, work, project, cloud });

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

	await stopChecks({ env, work, cloud });

	await signalChecks({ env, work, agentDir, project, cloud, retryAgentDir });

	if (canDriveTerminal()) {
		await signalTerminalChecks({ env, work, project });
		await compactionTerminalChecks({ env, work, agentDir, project });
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

/**
 * RealTimeX app #4204: the app names files as `@/absolute/path` in its messages. A file tool call that copied the
 * `@` reaches the real file, and a folder that really is named `@types` stays reachable.
 */
async function copiedAtChecks({ env, work, project, cloud }) {
	const outside = join(work, "copied-at");
	const file = join(outside, "a.txt");
	const created = join(outside, "new.txt");
	mkdirSync(outside, { recursive: true });
	mkdirSync(join(project, "at-src"), { recursive: true });
	mkdirSync(join(project, "@types"), { recursive: true });
	writeFileSync(file, "ABSOLUTE-FILE\n");
	writeFileSync(join(project, "at-src", "b.txt"), "RELATIVE-FILE\n");
	writeFileSync(join(project, "@types", "c.d.ts"), "AT-TYPES-FILE\n");
	pathToolCalls = [
		{ name: "read", args: { path: `@${file}` } },
		{ name: "edit", args: { path: `@${file}`, edits: [{ oldText: "ABSOLUTE-FILE", newText: "EDITED-FILE" }] } },
		{ name: "write", args: { path: `@${created}`, content: "CREATED-FILE\n" } },
		{ name: "read", args: { path: "@at-src/b.txt" } },
		{ name: "read", args: { path: "@types/c.d.ts" } },
	];
	pathToolResults = [];
	serverMode = "path-tools";
	const result = await run([...cloud, "-p", "Use the files"], env, project);
	serverMode = "ok";
	requests.splice(0);
	const [read = "", , , relative = "", types = ""] = pathToolResults;
	check(
		"a file tool given @/absolute/path uses the real file, for read, edit and write",
		read.includes("ABSOLUTE-FILE") &&
			readFileSync(file, "utf8") === "EDITED-FILE\n" &&
			existsSync(created) &&
			!existsSync(join(project, "@")),
		{ result, pathToolResults },
	);
	check("a file tool given @folder/file finds folder/file", relative.includes("RELATIVE-FILE"), { relative });
	check("a file tool still reaches a real folder named @types", types.includes("AT-TYPES-FILE"), { types });
}

// Processes alive now whose command line contains `token`. Test-only; speed does not matter here. Throws
// when the listing itself fails, so a missing tool never reads as "nothing is running".
function processesWith(token) {
	if (process.platform === "win32") {
		const script = `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*${token}*' } | ForEach-Object { "$($_.ProcessId) $($_.Name)" }`;
		const listed = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
			encoding: "utf8",
			windowsHide: true,
		});
		if (listed.error || listed.status !== 0) {
			throw new Error(`cannot list processes: ${listed.error?.message ?? listed.stderr?.slice(0, 300)}`);
		}
		return listed.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
	}
	// pgrep exits 1 when nothing matches, 2 or more when it cannot look.
	const listed = spawnSync("pgrep", ["-fl", token], { encoding: "utf8" });
	if (listed.error || (listed.status !== 0 && listed.status !== 1)) {
		throw new Error(`cannot list processes: ${listed.error?.message ?? listed.stderr?.slice(0, 300)}`);
	}
	return listed.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
}

// Ends only the test's own programs: a listed line must name sleep or bash as well as carry the token.
function endProcesses(lines) {
	for (const line of lines) {
		if (!/\b(sleep|bash)(\.exe)?\b/i.test(line)) continue;
		const pid = Number(line.split(" ")[0]);
		if (!Number.isInteger(pid) || pid <= 0) continue;
		if (process.platform === "win32") spawnSync("taskkill.exe", ["/F", "/PID", String(pid)], { windowsHide: true });
		else {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Already gone.
			}
		}
	}
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

// A stopped command must leave nothing running and nothing done later (app #3875). On Windows, Stop, a
// command's time limit and rtx's exit clean-up all end a command with the same kill; the time limit is
// the form a test without a terminal can drive. Each form starts programs whose command line carries a
// unique token and that write a marker file when they finish. Runs on every platform.
async function stopChecks({ env, work, cloud }) {
	const dir = join(work, "stop");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "slow.sh"), '#!/bin/bash\nsleep "$1"\necho done > "$2"\n', { mode: 0o755 });
	// Writes a line every 40 ms for about 11 s, then marks its work done. The pause is `read -t` on a pipe that
	// stays silent, not a program per line: the tool keeps waiting only while output arrives at least every
	// 100 ms after the shell has exited (waitForChildProcess).
	writeFileSync(
		join(dir, "tick.sh"),
		'#!/bin/bash\nexec 3< <(exec sleep "$1")\nend=$((SECONDS + 11))\nwhile [ $SECONDS -lt $end ]; do echo tick; read -t 0.04 -u 3; done\necho done > "$2"\n',
		{ mode: 0o755 },
	);
	// The app passes its whole environment to rtx; these matter to the shell and to temp files on Windows.
	const stopEnv = { ...env };
	for (const name of ["TEMP", "TMP", "ProgramFiles", "ProgramFiles(x86)", "SystemDrive", "windir", "ComSpec"]) {
		if (process.env[name] !== undefined) stopEnv[name] = process.env[name];
	}
	const forms = [
		{
			name: "windows stop: a timed-out script's program is gone and its work is not done",
			token: "11.31147",
			command: "bash slow.sh 11.31147 A.txt",
			markers: ["A.txt"],
			seconds: 11.31147,
		},
		{
			name: "windows stop: timed-out background scripts (&, the B4 form) are gone and their work is not done",
			token: "11.32253",
			command: "for i in 1 2 3; do bash slow.sh 11.32253 B.$i.txt & done; wait",
			markers: ["B.1.txt", "B.2.txt", "B.3.txt"],
			seconds: 11.32253,
		},
		{
			// The shell exits at once; the program keeps writing, so the tool waits for it until the time limit.
			name: "windows stop: a background program that outlived its shell is gone",
			token: "14.04417",
			command: "bash tick.sh 14.04417 C.txt &",
			markers: ["C.txt"],
			seconds: 11,
		},
	];
	// The programs run about 11 s, so a leftover is still running when it is looked for 3 s after the tool
	// returned. The first PowerShell process listing on a fresh Windows runner takes seconds: warm it up.
	processesWith("rtx-smoke-warm-up");
	const pending = [];
	for (const form of forms) {
		serverMode = "timeout-tool";
		timeoutToolCommand = form.command;
		timeoutToolResult = undefined;
		const result = await run([...cloud, "-p", "Run the command."], stopEnv, dir);
		requests.splice(0);
		serverMode = "ok";
		const endedAt = Date.now();
		await pause(3000);
		const alive = processesWith(form.token);
		endProcesses(alive);
		pending.push({ form, result, toolResult: timeoutToolResult, alive, deadline: endedAt + form.seconds * 1000 + 2000 });
	}
	await pause(Math.max(0, ...pending.map((item) => item.deadline - Date.now())));
	for (const { form, result, toolResult, alive } of pending) {
		const done = form.markers.filter((name) => existsSync(join(dir, name)));
		check(
			form.name,
			result.code === 0 &&
				/Command timed out after 2 seconds/.test(toolResult ?? "") &&
				alive.length === 0 &&
				done.length === 0,
			{ code: result.code, toolResult: (toolResult ?? "").slice(-300), alive, done, stderr: result.stderr.slice(0, 300) },
		);
	}
}

// The state signals rtx writes for the desktop app (ADR-3759, rtx/CUSTOMIZATIONS.md "rtx-state-signals").
async function signalChecks({ env, work, agentDir, project, cloud, retryAgentDir }) {
	const signalsDir = join(work, "signals");
	const sessionsDir = join(work, "sessions-signals");
	for (const dir of [signalsDir, sessionsDir]) mkdirSync(dir, { recursive: true });
	const signalFile = (name) => {
		const file = join(signalsDir, `${name}.jsonl`);
		writeFileSync(file, "");
		return file;
	};
	const withSignals = (file, extra = {}) => ({
		...env,
		RTX_CODING_AGENT_SESSION_DIR: sessionsDir,
		REALTIMEX_RTX_SIGNALS_PATH: file,
		...extra,
	});

	// 1. Without the variable: no file anywhere, and the same answer as before.
	const byHandStartMs = Date.now() - 1000;
	let result = await run([...cloud, "-p", "Say hi"], { ...env, RTX_CODING_AGENT_SESSION_DIR: sessionsDir }, project);
	requests.splice(0);
	// No file name to look for without the variable: no file under the work folder holds a record.
	const recordFiles = changedFiles(work, byHandStartMs).filter((path) => /"kind":"(ready|turn_start|turn_end)"/.test(readFileSync(path, "utf8")));
	check(
		"a run by hand writes no signal file",
		result.code === 0 && result.stdout === "Hello from the fake server." && recordFiles.length === 0,
		{ result, found: recordFiles },
	);

	// 2. One prompt: ready, turn_start and turn_end, named by the user message's entry id.
	let file = signalFile("normal");
	let before = readdirSync(sessionsDir);
	result = await run([...cloud, "-p", "Say hi"], withSignals(file), project);
	let sent = requests.splice(0);
	let records = readSignals(file);
	const normalSession = newSessionFile(sessionsDir, before);
	let entries = normalSession ? readSession(normalSession) : [];
	const [ready, start, end] = records;
	const userEntry = userEntries(entries)[0];
	const answerEntry = completedTurns(entries)[0];
	check(
		"signals: a prompt writes ready, turn_start and turn_end, in that order",
		JSON.stringify(signalKinds(records)) === JSON.stringify(["ready", "turn_start:prompt", "turn_end:stop"]),
		signalKinds(records),
	);
	check(
		"signals: ready names the session file, the start reason, the rtx process and its version",
		ready?.v === 1 &&
			ready.sessionFile === normalSession &&
			ready.reason === "startup" &&
			ready.pid === result.pid &&
			ready.sessionId === entries[0]?.id &&
			typeof ready.version === "string" &&
			(!expectVersion || ready.version === expectVersion),
		{ ready, normalSession, pid: result.pid },
	);
	check(
		"signals: the turn's id is the user message's entry id, on its start and its end",
		typeof start?.id === "string" &&
			start.id === userEntry?.id &&
			end?.id === start.id &&
			start.text === "Say hi" &&
			end.text === "Hello from the fake server." &&
			end.answerEntryId === answerEntry?.id &&
			Array.isArray(end.foldedIds) &&
			end.foldedIds.length === 0 &&
			end.continuation === false,
		{ start, end, userEntry: userEntry?.id, answerEntry: answerEntry?.id },
	);
	check(
		"signals: turn_start is written before the model request",
		sent.length === 1 && Date.parse(start?.at ?? "") <= sent[0].at,
		{ startAt: start?.at, requestAt: sent[0] && new Date(sent[0].at).toISOString() },
	);
	const normalSessionId = entries[0]?.id;
	const normalTurnId = start?.id;

	// 3. Nothing rtx starts sees the variable: it is gone before any extension's session_start.
	const probeAgentDir = join(work, "agent-env-probe");
	const probe = join(work, "env-probe");
	mkdirSync(join(probeAgentDir, "extensions"), { recursive: true });
	writeFileSync(join(probeAgentDir, "models.json"), readFileSync(join(agentDir, "models.json")));
	writeFileSync(join(probeAgentDir, "settings.json"), readFileSync(join(agentDir, "settings.json")));
	writeFileSync(
		join(probeAgentDir, "extensions", "env-probe.js"),
		`module.exports = function envProbe(pi) {\n\tpi.on("session_start", () => {\n\t\trequire("node:fs").writeFileSync(${JSON.stringify(probe)}, String(process.env.REALTIMEX_RTX_SIGNALS_PATH));\n\t});\n};\n`,
	);
	file = signalFile("env-probe");
	result = await run([...cloud, "-p", "Say hi"], withSignals(file, { RTX_CODING_AGENT_DIR: probeAgentDir }), project);
	requests.splice(0);
	check(
		"signals: the variable is removed from rtx's environment once read",
		result.code === 0 &&
			existsSync(probe) &&
			readFileSync(probe, "utf8") === "undefined" &&
			readSignals(file)[0]?.kind === "ready",
		{ code: result.code, probe: existsSync(probe) ? readFileSync(probe, "utf8") : null, kinds: signalKinds(readSignals(file)) },
	);

	// 4. A path that cannot be written: rtx works as before and says nothing about it.
	const missing = join(work, "no-such-folder", "rtx-signals.jsonl");
	before = readdirSync(sessionsDir);
	result = await run([...cloud, "-p", "Say hi"], withSignals(missing), project);
	requests.splice(0);
	const missingSession = newSessionFile(sessionsDir, before);
	entries = missingSession ? readSession(missingSession) : [];
	check(
		"signals: a file that cannot be written changes nothing",
		result.code === 0 &&
			result.stdout === "Hello from the fake server." &&
			!existsSync(join(work, "no-such-folder")) &&
			!/signal|REALTIMEX/i.test(result.stderr) &&
			!entries.some((entry) => entry.message?.stopReason === "error" || entry.type === "custom" && entry.customType !== "rtx-run-settled"),
		{ result, kinds: entries.map((entry) => entry.customType ?? entry.message?.stopReason ?? entry.type) },
	);

	// 4b. A named file that does not exist yet (its folder does): rtx creates it with the first record.
	const notYet = join(signalsDir, "not-yet.jsonl");
	result = await run([...cloud, "-p", "Say hi"], withSignals(notYet), project);
	requests.splice(0);
	check(
		"signals: a named file that does not exist yet is created by the first record, readable by its owner only",
		result.code === 0 &&
			existsSync(notYet) &&
			signalKinds(readSignals(notYet)).join(",") === "ready,turn_start:prompt,turn_end:stop" &&
			(process.platform === "win32" || (statSync(notYet).mode & 0o777) === 0o600),
		{
			result,
			kinds: existsSync(notYet) ? signalKinds(readSignals(notYet)) : null,
			mode: existsSync(notYet) ? (statSync(notYet).mode & 0o777).toString(8) : null,
		},
	);

	// 5. A failed turn ends once, with its error, after the run's rtx-run-settled entry.
	serverMode = "bad-request";
	file = signalFile("error");
	before = readdirSync(sessionsDir);
	result = await run([...cloud, "-p", "Fail now"], withSignals(file), project);
	requests.splice(0);
	serverMode = "ok";
	records = readSignals(file);
	const errorSession = newSessionFile(sessionsDir, before);
	entries = errorSession ? readSession(errorSession) : [];
	const settled = settledEntries(entries)[0];
	const errorEnds = records.filter((record) => record.kind === "turn_end");
	check(
		"signals: a failed turn has one turn_end with its error, after rtx-run-settled",
		JSON.stringify(signalKinds(records)) === JSON.stringify(["ready", "turn_start:prompt", "turn_end:error"]) &&
			errorEnds[0].id === userEntries(entries)[0]?.id &&
			typeof errorEnds[0].errorMessage === "string" &&
			errorEnds[0].errorMessage.length > 0 &&
			settled !== undefined &&
			Date.parse(errorEnds[0].at) >= Date.parse(settled.timestamp),
		{ kinds: signalKinds(records), end: errorEnds[0], settledAt: settled?.timestamp },
	);

	// 6. An error rtx retries by itself: no end for the error, one end for the retried answer.
	serverMode = "fail-once";
	file = signalFile("retry");
	result = await run(
		["--provider", "realtimex-local", "--model", "local-model", "-p", "Say hi"],
		withSignals(file, { RTX_CODING_AGENT_DIR: retryAgentDir }),
		project,
	);
	sent = requests.splice(0);
	serverMode = "ok";
	records = readSignals(file);
	check(
		"signals: a retried error ends once, with the retried answer",
		result.code === 0 &&
			sent.length === 2 &&
			JSON.stringify(signalKinds(records)) === JSON.stringify(["ready", "turn_start:prompt", "turn_end:stop"]) &&
			records[2].text === "Hello from the fake server." &&
			records[2].id === records[1].id,
		{ code: result.code, requests: sent.length, kinds: signalKinds(records) },
	);

	// 10. A resumed session: ready names its file, a new message gets a new id.
	file = signalFile("resume");
	result = await run([...cloud, "--session-id", normalSessionId ?? "", "-p", "--", "Again"], withSignals(file), project);
	requests.splice(0);
	records = readSignals(file);
	entries = normalSession ? readSession(normalSession) : [];
	const resumedUser = userEntries(entries)[1];
	check(
		"signals: a resumed session names its file and gives the new message a new id",
		result.code === 0 &&
			records[0]?.kind === "ready" &&
			records[0].sessionFile === normalSession &&
			records[0].sessionId === normalSessionId &&
			records[1]?.kind === "turn_start" &&
			records[1].id === resumedUser?.id &&
			records[1].id !== normalTurnId &&
			records[2]?.kind === "turn_end" &&
			records[2].id === records[1].id,
		{ code: result.code, records, resumedUser: resumedUser?.id },
	);
}

// The interactive cases: a message typed while rtx works (a steer), Esc, and a command that starts no turn.
async function signalTerminalChecks({ env, work, project }) {
	const sessionsDir = join(work, "sessions-signals-tui");
	mkdirSync(sessionsDir, { recursive: true });
	const file = join(work, "signals", "tui.jsonl");
	writeFileSync(file, "");
	const tuiEnv = { ...env, COLUMNS: "200", LINES: "60", RTX_CODING_AGENT_SESSION_DIR: sessionsDir, REALTIMEX_RTX_SIGNALS_PATH: file };
	serverMode = "slow";
	const tui = await runTui([], tuiEnv, project, [
		{ label: "start", until: "cloud-model", timeout: 60, settle: 1 },
		{ label: "first", send: "First question\r", until: "Answer to", timeout: 30 },
		{ label: "steer", send: "Second question\r", until: "Answer to Second question", timeout: 30, settle: 1 },
		{ label: "third", send: "Third question\r", until: "Answer to", timeout: 30 },
		{ label: "stop", send: "\x1b", wait: 2 },
		{ label: "fourth", send: "Fourth question\r", until: "Answer to Fourth question", timeout: 30, settle: 1 },
		{ label: "logout", send: "/logout\r", wait: 1.5 },
	]);
	serverMode = "ok";
	requests.splice(0);
	const records = readSignals(file);
	const kinds = signalKinds(records);
	const byText = (kind, text) => records.find((record) => record.kind === kind && record.text === text);
	const startOf = (text) => byText("turn_start", text);
	const endOf = (text) => {
		const begun = startOf(text);
		return begun ? records.find((record) => record.kind === "turn_end" && record.id === begun.id) : undefined;
	};
	if (tui.error) {
		check("signals: the interactive terminal runs", false, tui.error.slice(0, 400));
		return;
	}
	const first = startOf("First question");
	const second = startOf("Second question");
	check(
		"signals: a message typed while rtx works is steered and gets its own start and end",
		first?.how === "prompt" &&
			second?.how === "steer" &&
			first.id !== second.id &&
			endOf("First question")?.text === "Answer to First question." &&
			endOf("Second question")?.text === "Answer to Second question." &&
			records.indexOf(endOf("First question")) < records.indexOf(second) &&
			records.indexOf(second) < records.indexOf(endOf("Second question")),
		{ kinds, steer: (tui.steer?.text ?? "").slice(-300) },
	);
	const third = startOf("Third question");
	const thirdEnd = endOf("Third question");
	const fourth = startOf("Fourth question");
	check(
		"signals: Esc ends the open turn as aborted, and the next message starts a new one",
		thirdEnd?.stopReason === "aborted" &&
			thirdEnd.text === "" &&
			fourth !== undefined &&
			fourth.id !== third?.id &&
			endOf("Fourth question")?.stopReason === "stop",
		{ kinds },
	);
	check(
		"signals: a command that starts no turn writes nothing",
		records.filter((record) => record.kind === "turn_start").length === 4 &&
			records.at(-1) === endOf("Fourth question") &&
			/No stored credentials to remove/.test(tui.logout?.text ?? ""),
		{ kinds, logout: (tui.logout?.text ?? "").slice(-200) },
	);

	// A message steered in while a tool runs reaches the model in the same answer: one end, for the newest
	// message, that names the earlier one as folded into it.
	const foldFile = join(work, "signals", "fold.jsonl");
	writeFileSync(foldFile, "");
	serverMode = "tool";
	const fold = await runTui([], { ...tuiEnv, REALTIMEX_RTX_SIGNALS_PATH: foldFile }, project, [
		{ label: "start", until: "cloud-model", timeout: 60, settle: 1 },
		{ label: "tool", send: "Run the tool\r", until: "sleep 3", timeout: 30 },
		{ label: "steer", send: "Second question\r", until: "Answer to Second question", timeout: 30, settle: 1 },
	]);
	serverMode = "ok";
	requests.splice(0);
	const folded = readSignals(foldFile);
	const toolStart = folded.find((record) => record.kind === "turn_start" && record.text === "Run the tool");
	const steerStart = folded.find((record) => record.kind === "turn_start" && record.text === "Second question");
	const foldEnds = folded.filter((record) => record.kind === "turn_end");
	check(
		"signals: a message steered in while a tool runs ends with the answer, the earlier one folded into it",
		!fold.error &&
			toolStart?.how === "prompt" &&
			steerStart?.how === "steer" &&
			foldEnds.length === 1 &&
			foldEnds[0].id === steerStart.id &&
			foldEnds[0].stopReason === "stop" &&
			foldEnds[0].text === "Answer to Second question." &&
			JSON.stringify(foldEnds[0].foldedIds) === JSON.stringify([toolStart.id]),
		{ error: fold.error?.slice(0, 300), kinds: signalKinds(folded), ends: foldEnds, screen: (fold.steer?.text ?? "").slice(-300) },
	);
}

// Esc during a compaction (app #3847). Inside a run Esc stops the run, not only the compaction; the app's
// Stop is this Esc. With nothing running (/compact) it cancels only the compaction. Every summary request
// is held open, so the compaction is still going when Esc arrives.
async function compactionTerminalChecks({ env, work, agentDir, project }) {
	const compactAgentDir = join(work, "agent-compact");
	mkdirSync(compactAgentDir, { recursive: true });
	const models = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8"));
	const cloudProvider = models.providers["realtimex-cloud"];
	cloudProvider.models = [
		{ ...cloudProvider.models[0], id: "compact-model", name: "Compact model", contextWindow: COMPACT_CONTEXT_WINDOW, maxTokens: 1000 },
	];
	writeFileSync(join(compactAgentDir, "models.json"), JSON.stringify(models));
	writeFileSync(
		join(compactAgentDir, "settings.json"),
		JSON.stringify({
			defaultProvider: "realtimex-cloud",
			defaultModel: "compact-model",
			defaultThinkingLevel: "off",
			retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
			compaction: { enabled: true, reserveTokens: 2000, keepRecentTokens: 200 },
		}),
	);
	const session = join(work, "sessions-compact", "33333333-3333-4333-8333-333333333333.jsonl");
	mkdirSync(dirname(session), { recursive: true });
	const compactEnv = { ...env, COLUMNS: "200", LINES: "60", RTX_CODING_AGENT_DIR: compactAgentDir };
	const summary = (entries) => entries.map((entry) => entry.customType ?? entry.message?.stopReason ?? entry.message?.role ?? entry.type);
	const isMessage = (entry) => entry.type === "message";

	serverMode = "compact";
	// History for a compaction to summarize: two long answers, each reporting a small context.
	for (const seed of ["Seed one", "Seed two"]) await run(["--session", session, "-p", "--", seed], compactEnv, project);
	requests.splice(0);
	const seeded = existsSync(session) ? readSession(session).length : 0;

	const auto = await runTui(["--session", session], compactEnv, project, [
		{ label: "start", until: "compact-model", timeout: 60, settle: 1 },
		{ label: "run", send: `${COMPACT_TOOL_PROMPT}\r`, until: "Auto-compacting", timeout: 60, settle: 1 },
		// Long enough for the request rtx would send next if the run went on.
		{ label: "stop", send: "\x1b", until: "Auto-compaction cancelled", timeout: 15, settle: 4 },
	]);
	const autoSent = requests.splice(0);
	if (auto.error) {
		check("compaction: the interactive terminal runs", false, auto.error.slice(0, 400));
		serverMode = "ok";
		return;
	}
	const afterAuto = existsSync(session) ? readSession(session) : [];
	const runEntries = afterAuto.slice(seeded);
	const firstCompaction = autoSent.findIndex(isCompactionRequest);
	check(
		"Esc during an automatic compaction ends the run: the compaction request is the server's last, the session ends with an aborted message and one rtx-run-settled { aborted: true }",
		seeded > 0 &&
			auto.run?.matched === true &&
			auto.stop?.matched === true &&
			firstCompaction > 0 &&
			autoSent.slice(firstCompaction).every(isCompactionRequest) &&
			!autoSent.some((request) => (request.body?.messages ?? []).some((message) => message.role === "tool") && !isCompactionRequest(request)) &&
			afterAuto.at(-2)?.message?.stopReason === "aborted" &&
			settledEntries(runEntries).length === 1 &&
			afterAuto.at(-1)?.customType === "rtx-run-settled" &&
			afterAuto.at(-1)?.data?.aborted === true,
		{
			seeded,
			requests: autoSent.map((request) => (isCompactionRequest(request) ? "compaction" : (userTexts(request).at(-1) ?? "").slice(0, 20))),
			run: summary(runEntries),
			screen: (auto.stop?.text ?? auto.run?.text ?? "").slice(-400),
		},
	);

	const manual = await runTui(["--session", session], compactEnv, project, [
		{ label: "start", until: "compact-model", timeout: 60, settle: 1 },
		{ label: "compact", send: "/compact\r", until: "Compacting context", timeout: 30, settle: 1 },
		{ label: "cancel", send: "\x1b", until: "Compaction cancelled", timeout: 15, settle: 3 },
	]);
	const manualSent = requests.splice(0);
	serverMode = "ok";
	const afterManual = existsSync(session) ? readSession(session) : [];
	check(
		"Esc during /compact cancels only the compaction",
		!manual.error &&
			manual.compact?.matched === true &&
			manual.cancel?.matched === true &&
			manualSent.length > 0 &&
			manualSent.every(isCompactionRequest) &&
			afterManual.filter(isMessage).length === afterAuto.filter(isMessage).length &&
			!afterManual.some((entry) => entry.type === "compaction"),
		{
			error: manual.error?.slice(0, 300),
			requests: manualSent.map((request) => (isCompactionRequest(request) ? "compaction" : (userTexts(request).at(-1) ?? "").slice(0, 20))),
			added: summary(afterManual.slice(afterAuto.length)),
			screen: (manual.cancel?.text ?? manual.compact?.text ?? "").slice(-400),
		},
	);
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
