// RealTimeX addition (rtx/CUSTOMIZATIONS.md). Not part of upstream pi.
//
// RealTimeX app #3847: the session behaviour that the interactive Escape during a compaction relies on
// (test/rtx-escape-during-compaction.test.ts). rtx compacts automatically inside a run, so
// `abortCompaction()` alone lets the run go on, and `abort()` is the call that stops it. After the stop
// the session file ends as for any Stop: the run's last message, then `rtx-run-settled { aborted: true }`.

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import rtxRunSettledExtension, { RTX_RUN_SETTLED_ENTRY } from "../src/extensions/rtx-run-settled/index.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

const largeTool: AgentTool = {
	name: "large_result",
	label: "Large result",
	description: "Returns enough content to cross the compaction threshold",
	parameters: Type.Object({}),
	execute: async () => ({
		content: [{ type: "text", text: `large-tool-result:${"x".repeat(6800)}` }],
		details: {},
	}),
};

// Starts a run whose first automatic compaction is a slow summary (a Local model takes minutes) that ends
// only when cancelled. Later compactions finish at once.
async function startRunThatCompacts(lastPrompt: string, responses: FauxResponseStep[]) {
	let markCompactionStarted = () => {};
	const compactionStarted = new Promise<void>((resolve) => {
		markCompactionStarted = resolve;
	});
	const harness = await createHarness({
		models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
		settings: {
			compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 1750 },
			retry: { enabled: false },
		},
		tools: [largeTool],
		extensionFactories: [
			rtxRunSettledExtension,
			(pi) => {
				let compactions = 0;
				pi.on("session_before_compact", async (event) => {
					compactions += 1;
					if (compactions > 1) {
						return {
							compaction: {
								summary: "compacted history",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								details: {},
							},
						};
					}
					markCompactionStarted();
					await new Promise<void>((resolve) =>
						event.signal.addEventListener("abort", () => resolve(), { once: true }),
					);
					return undefined;
				});
			},
		],
	});
	harness.setResponses([
		fauxAssistantMessage(`old-history:${"a".repeat(800)}`),
		fauxAssistantMessage(`recent-history:${"b".repeat(800)}`),
		...responses,
	]);
	await harness.session.prompt("seed old history");
	await harness.session.prompt("seed recent history");
	const run = harness.session.prompt(lastPrompt);
	await compactionStarted;
	return { harness, run };
}

// The compaction between a tool result and the next request (the live fault in #3847).
function startInTurnCompaction() {
	return startRunThatCompacts("run the large tool", [
		fauxAssistantMessage(fauxToolCall("large_result", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage("kept working after the cancelled compaction"),
		fauxAssistantMessage("spare"),
	]);
}

function outcome(harness: Harness) {
	const last = harness.session.messages.at(-1);
	const entries = harness.sessionManager.getEntries();
	const lastEntry = entries.at(-1);
	return {
		requests: harness.faux.state.callCount,
		compactionStarts: harness.eventsOfType("compaction_start").length,
		compactionEnds: harness
			.eventsOfType("compaction_end")
			.map((e) => (e.aborted ? "aborted" : e.result ? "done" : "failed")),
		lastStop: last?.role === "assistant" ? last.stopReason : last?.role,
		lastText: last?.role === "assistant" ? JSON.stringify(last.content).slice(0, 60) : "",
		settled: entries.filter((entry) => entry.type === "custom" && entry.customType === RTX_RUN_SETTLED_ENTRY).length,
		lastEntry:
			lastEntry?.type === "custom"
				? { customType: lastEntry.customType, data: lastEntry.data }
				: { type: lastEntry?.type },
	};
}

describe("#3847 stopping a run during an automatic compaction", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("abortCompaction alone cancels the compaction, and the run goes on (why Escape must not call it in a run)", async () => {
		const { harness, run } = await startInTurnCompaction();
		harnesses.push(harness);
		expect(harness.faux.state.callCount).toBe(3);

		harness.session.abortCompaction();
		await run;

		const o = outcome(harness);
		// The first compaction is cancelled; the run is not stopped: the model is asked again, and the run
		// compacts again.
		expect(o.compactionEnds[0]).toBe("aborted");
		expect(o.requests).toBe(4);
		expect(o.lastStop).toBe("stop");
		expect(o.lastText).toContain("kept working");
		expect(o.compactionStarts).toBeGreaterThanOrEqual(2);
	});

	it("abort during a compaction before the next request ends the run as any Stop does", async () => {
		const { harness, run } = await startInTurnCompaction();
		harnesses.push(harness);

		await Promise.all([harness.session.abort(), run]);

		const o = outcome(harness);
		expect(o.compactionEnds).toEqual(["aborted"]);
		expect(o.compactionStarts).toBe(1);
		// No new answer: the request after the compaction runs against the aborted signal (the faux provider
		// counts it; a real provider's fetch never leaves rtx) and ends as an empty aborted message.
		expect(o.requests).toBe(4);
		expect(o.lastStop).toBe("aborted");
		expect(o.lastText).not.toContain("kept working");
		// One settled entry per run: the two seeds and the stopped one.
		expect(o.settled).toBe(3);
		expect(o.lastEntry).toEqual({ customType: RTX_RUN_SETTLED_ENTRY, data: { aborted: true } });
	});

	it("abort during a compaction after a completed answer keeps the answer and settles the run aborted", async () => {
		const { harness, run } = await startRunThatCompacts("answer at length", [
			fauxAssistantMessage(`long-answer:${"z".repeat(8000)}`),
			fauxAssistantMessage("spare"),
		]);
		harnesses.push(harness);
		expect(harness.faux.state.callCount).toBe(3);

		await Promise.all([harness.session.abort(), run]);

		const o = outcome(harness);
		expect(o.compactionEnds).toEqual(["aborted"]);
		expect(o.compactionStarts).toBe(1);
		expect(o.requests).toBe(3);
		expect(o.lastStop).toBe("stop");
		expect(o.lastText).toContain("long-answer");
		expect(o.settled).toBe(3);
		expect(o.lastEntry).toEqual({ customType: RTX_RUN_SETTLED_ENTRY, data: { aborted: true } });
	});
});
