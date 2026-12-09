// RealTimeX addition (rtx/CUSTOMIZATIONS.md). Not part of upstream pi.
//
// Tells the RealTimeX desktop app what rtx is doing, the way Claude Code's and Codex's hooks do: rtx is
// ready for input, it starts answering one user message, and that answer is complete or was stopped.
// Each start and end names the user message by its session entry id, so the app files every reply under
// the message it answers, also when a second message arrives while rtx is still working (RealTimeX app
// #3759, ADR-3759).
//
// The app names a private file in REALTIMEX_RTX_SIGNALS_PATH. This extension appends one JSON object per
// line to it. Without the variable, as in a run by hand, it registers nothing and rtx behaves exactly as
// before. The variable is removed from the environment as soon as this extension loads, so rtx's bash
// tool, and any agent started from it, never inherits it. A file that cannot be written turns the
// extension off for the rest of the process; it never fails a turn.
//
// Records: { v: 1, kind, at, pid, sessionId, ... }
// - ready       { sessionFile, reason, cwd, version }                at session_start
// - turn_start  { id, text, how, turnIndex }                         the user message's entry is saved
// - turn_end    { id, stopReason, text, errorMessage?, answerEntryId?, foldedIds, continuation }

import { appendFileSync } from "node:fs";
import { VERSION } from "../../config.ts";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";

export const RTX_SIGNALS_ENV = "REALTIMEX_RTX_SIGNALS_PATH";
export const RTX_SIGNALS_VERSION = 1;

type How = "prompt" | "steer" | "followUp" | "unknown";
type EndReason = "stop" | "length" | "error" | "aborted";

interface OpenTurn {
	id: string;
	text: string;
}

interface HeldEnd {
	stopReason: "length" | "error";
	text: string;
	errorMessage?: string;
	answerEntryId?: string;
}

interface PendingUser {
	message: unknown;
	text: string;
	turnIndex: number;
}

// Read once per process, at the first load: a /reload runs the factory again after the variable is gone.
let signalsPath: string | undefined;
let signalsPathRead = false;
let disabled = false;

function takeSignalsPath(): string | undefined {
	if (!signalsPathRead) {
		signalsPathRead = true;
		const value = process.env[RTX_SIGNALS_ENV];
		delete process.env[RTX_SIGNALS_ENV];
		// No check here: the first append creates a file that does not exist yet, and a failed
		// append turns the extension off.
		signalsPath = typeof value === "string" && value.trim() ? value.trim() : undefined;
	}
	return disabled ? undefined : signalsPath;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block) => block && block.type === "text" && typeof block.text === "string")
		.map((block) => block.text as string)
		.join("");
}

function roleOf(message: unknown): string | undefined {
	return message && typeof message === "object" ? (message as { role?: string }).role : undefined;
}

export default function rtxStateSignalsExtension(pi: ExtensionAPI): void {
	if (!takeSignalsPath()) return;

	let sessionId = "";
	let fallbackCounter = 0;
	// Inputs rtx accepted, oldest first, to tell a steer or follow-up from a prompt.
	const inputs: { text: string; how: How }[] = [];
	// A user message whose entry is not saved yet: pi saves it right after the message_end handlers.
	const pending: PendingUser[] = [];
	// Started and not ended, oldest first.
	const open: OpenTurn[] = [];
	let lastEnded: OpenTurn | undefined;
	let held: HeldEnd | undefined;
	let compactFailure: string | undefined;
	let currentTurnIndex = 0;
	let lastCtx: ExtensionContext | undefined;

	const write = (kind: string, fields: Record<string, unknown>): void => {
		const path = takeSignalsPath();
		if (!path) return;
		const record = {
			v: RTX_SIGNALS_VERSION,
			kind,
			at: new Date().toISOString(),
			pid: process.pid,
			sessionId,
			...fields,
		};
		try {
			// A file the first record creates is the owner's only: records carry prompt text.
			appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
		} catch {
			disabled = true;
		}
	};

	// Never let a failure here reach pi: one failure turns the extension off.
	const guard =
		<E>(handler: (event: E, ctx: ExtensionContext) => void) =>
		(event: E, ctx: ExtensionContext): void => {
			if (disabled) return;
			try {
				lastCtx = ctx;
				handler(event, ctx);
			} catch {
				disabled = true;
			}
		};

	const entryIdFor = (ctx: ExtensionContext | undefined, item: PendingUser): string | undefined => {
		const entries = ctx?.sessionManager.getEntries() ?? [];
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry.type === "message" && entry.message === item.message) return entry.id;
		}
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry.type === "message" && roleOf(entry.message) === "user") {
				return textOf((entry.message as { content?: unknown }).content) === item.text ? entry.id : undefined;
			}
		}
		return undefined;
	};

	const howFor = (text: string): How => {
		let index = inputs.findIndex((input) => input.text === text);
		// A prompt template or skill command ("/name ...") is expanded after the input event, so the
		// saved message's text differs from the typed one: take the oldest such input.
		if (index < 0) index = inputs.findIndex((input) => input.text.trimStart().startsWith("/"));
		if (index < 0) return "unknown";
		const [input] = inputs.splice(index, 1);
		return input.how;
	};

	// Announce every user message whose entry is saved by now. Called at the first chance after its
	// message_end (a deferred callback) and again at every later event, before_provider_request
	// included, so the start is written before the first model request for it. `force` (the run is over)
	// gives a message that was never saved a counter id, so its start and end are still announced.
	const flushPending = (ctx: ExtensionContext | undefined, force = false): void => {
		while (pending.length > 0) {
			const item = pending[0];
			let id = entryIdFor(ctx, item);
			if (!id) {
				if (!force) return;
				fallbackCounter += 1;
				id = `${sessionId}-${fallbackCounter}`;
			}
			pending.shift();
			open.push({ id, text: item.text });
			write("turn_start", { id, text: item.text, how: howFor(item.text), turnIndex: item.turnIndex });
		}
	};

	const end = (
		turn: OpenTurn,
		stopReason: EndReason,
		fields: {
			text?: string;
			errorMessage?: string;
			answerEntryId?: string;
			foldedIds?: string[];
			continuation?: boolean;
		} = {},
	): void => {
		write("turn_end", {
			id: turn.id,
			stopReason,
			text: fields.text ?? "",
			...(fields.errorMessage ? { errorMessage: fields.errorMessage } : {}),
			...(fields.answerEntryId ? { answerEntryId: fields.answerEntryId } : {}),
			foldedIds: fields.foldedIds ?? [],
			continuation: fields.continuation === true,
		});
		lastEnded = turn;
	};

	pi.on(
		"session_start",
		guard((event, ctx) => {
			sessionId = ctx.sessionManager.getSessionId();
			pending.length = 0;
			open.length = 0;
			inputs.length = 0;
			held = undefined;
			compactFailure = undefined;
			lastEnded = undefined;
			write("ready", {
				sessionFile: ctx.sessionManager.getSessionFile() ?? null,
				reason: event.reason,
				cwd: ctx.sessionManager.getCwd(),
				version: VERSION,
			});
		}),
	);

	pi.on(
		"input",
		guard((event) => {
			if (event.source === "extension") return;
			inputs.push({ text: event.text, how: event.streamingBehavior ?? "prompt" });
			if (inputs.length > 50) inputs.shift();
		}),
	);

	pi.on(
		"turn_start",
		guard((event, ctx) => {
			currentTurnIndex = event.turnIndex;
			flushPending(ctx);
		}),
	);

	pi.on(
		"message_start",
		guard((event, ctx) => {
			flushPending(ctx);
			// A later assistant message (a retry, or a compaction retry) means the held end was not the
			// answer's end.
			if (roleOf(event.message) === "assistant") {
				held = undefined;
				compactFailure = undefined;
			}
		}),
	);

	pi.on(
		"message_end",
		guard((event, ctx) => {
			flushPending(ctx);
			if (roleOf(event.message) !== "user") return;
			const item: PendingUser = {
				message: event.message,
				text: textOf((event.message as { content?: unknown }).content),
				turnIndex: currentTurnIndex,
			};
			pending.push(item);
			// pi saves the entry right after this handler returns, before it goes on.
			setImmediate(() => {
				if (disabled) return;
				try {
					flushPending(lastCtx);
				} catch {
					disabled = true;
				}
			});
		}),
	);

	pi.on(
		"before_provider_request",
		guard((_event, ctx) => {
			flushPending(ctx);
		}),
	);

	pi.on(
		"turn_end",
		guard((event, ctx) => {
			flushPending(ctx);
			const message = event.message as {
				role?: string;
				stopReason?: string;
				content?: unknown;
				errorMessage?: string;
			};
			if (message?.role !== "assistant") return;
			const text = textOf(message.content).trim();
			if (message.stopReason === "stop") {
				held = undefined;
				compactFailure = undefined;
				const newest = open.pop();
				if (newest) {
					const foldedIds = open.splice(0).map((turn) => turn.id);
					end(newest, "stop", { text, answerEntryId: event.messageEntryId, foldedIds });
				} else if (lastEnded) {
					end(lastEnded, "stop", { text, answerEntryId: event.messageEntryId, continuation: true });
				}
			} else if (message.stopReason === "length" || message.stopReason === "error") {
				held = {
					stopReason: message.stopReason,
					text,
					errorMessage: message.errorMessage,
					answerEntryId: event.messageEntryId,
				};
			}
		}),
	);

	pi.on(
		"session_compact_failed",
		guard((event) => {
			if (!event.aborted) compactFailure = event.errorMessage || "compaction failed";
		}),
	);

	pi.on(
		"agent_settled",
		guard((event, ctx) => {
			flushPending(ctx, true);
			if (event.aborted) {
				for (const turn of open.splice(0)) end(turn, "aborted");
			} else if (open.length > 0) {
				const newest = open.pop() as OpenTurn;
				const foldedIds = open.splice(0).map((turn) => turn.id);
				if (compactFailure) {
					end(newest, "error", {
						text: held?.text,
						errorMessage: held?.stopReason === "error" && held.errorMessage ? held.errorMessage : compactFailure,
						answerEntryId: held?.answerEntryId,
						foldedIds,
					});
				} else if (held) {
					end(newest, held.stopReason, {
						text: held.text,
						errorMessage:
							held.stopReason === "error" ? held.errorMessage || "rtx turn ended with an error" : undefined,
						answerEntryId: held.answerEntryId,
						foldedIds,
					});
				} else {
					// Nothing answered it and nothing will: end it so that no chat turn waits forever.
					end(newest, "error", { errorMessage: "rtx ended the run without an answer", foldedIds });
				}
			}
			held = undefined;
			compactFailure = undefined;
		}),
	);
}
