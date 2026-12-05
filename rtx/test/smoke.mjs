#!/usr/bin/env node
// Smoke test for a packed rtx (the output of rtx/scripts/pack-rtx.mjs).
//
// Runs the packed CLI against a fake OpenAI-compatible server in an isolated home folder and checks
// what the RealTimeX desktop app relies on: the rebrand, an OpenAI-compatible Cloud and Local
// provider from models.json, exactly one request when the server fails, a loaded extension, the
// session file shape, a session file the host names, and the `rtx-run-settled` entry that marks the
// end of a run, also after a retry delayed by a slow extension.
//
// Usage: node rtx/test/smoke.mjs <packed rtx dir> [--expect-version <x.y.z>]

import { spawn } from "node:child_process";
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

	result = await run([...cloud, "-p", "Say hi"], env, project);
	let sent = requests.splice(0);
	check("Cloud provider answers", result.code === 0 && result.stdout === "Hello from the fake server.", result);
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

	server.close();
	rmSync(work, { recursive: true, force: true });
	console.log(`\n${passed} passed, ${failures.length} failed`);
	process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((error) => {
	console.error(error);
	process.exit(1);
});
