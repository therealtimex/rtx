// RealTimeX addition (rtx/CUSTOMIZATIONS.md). Not part of upstream pi.
//
// RealTimeX app #3847: Escape during an automatic compaction stops the run, not only the compaction.
// Every automatic compaction runs inside a run, so cancelling it alone let the run send its next request
// and compact again; the app's Stop is this Escape. During a manual /compact (no run) Escape still
// cancels only the compaction. The decision is made at the keypress, from `session.isStreaming`.

import { beforeEach, describe, expect, test, vi } from "vitest";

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

import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

type Reason = "manual" | "threshold" | "overflow";
type QueuedMessage = { text: string; mode: "steer" | "followUp" };

function fakeMode(options: { isStreaming: boolean; steering?: string[]; compactionQueued?: QueuedMessage[] }) {
	const calls: string[] = [];
	const editorText = { value: "" };
	const session = {
		isStreaming: options.isStreaming,
		abortCompaction: vi.fn(() => {
			calls.push("abortCompaction");
		}),
		abort: vi.fn(async () => {
			calls.push("abort");
		}),
		clearQueue: vi.fn(() => {
			calls.push("clearQueue");
			const steering = options.steering ?? [];
			options.steering = [];
			return { steering, followUp: [] as string[] };
		}),
	};
	const previousEscape = vi.fn();
	const fakeThis = {
		isInitialized: true,
		footer: { invalidate: vi.fn() },
		programStatus: { handleEvent: vi.fn() },
		session,
		compactionQueuedMessages: [...(options.compactionQueued ?? [])],
		autoCompactionEscapeHandler: undefined as (() => void) | undefined,
		defaultEditor: { onEscape: previousEscape as (() => void) | undefined },
		editor: {
			getText: () => editorText.value,
			setText: (text: string) => {
				editorText.value = text;
			},
		},
		settingsManager: { getShowTerminalProgress: () => false },
		ui: { requestRender: vi.fn(), terminal: { setProgress: vi.fn() } },
		showStatusIndicator: vi.fn((indicator: { dispose(): void }) => indicator.dispose()),
		clearStatusIndicator: vi.fn(),
		showStatus: vi.fn(),
		showError: vi.fn(),
		updatePendingMessagesDisplay: vi.fn(),
		// The real methods, so the order of clearing and aborting is the one Escape runs.
		clearAllQueues: Reflect.get(InteractiveMode.prototype, "clearAllQueues"),
		restoreQueuedMessagesToEditor: Reflect.get(InteractiveMode.prototype, "restoreQueuedMessagesToEditor"),
		flushCompactionQueue: Reflect.get(InteractiveMode.prototype, "flushCompactionQueue"),
	};
	const restore = vi.spyOn(fakeThis, "restoreQueuedMessagesToEditor");
	const flush = vi.spyOn(fakeThis, "flushCompactionQueue");
	const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
		this: typeof fakeThis,
		event:
			| { type: "compaction_start"; reason: Reason }
			| { type: "compaction_end"; reason: Reason; result: undefined; aborted: boolean; willRetry: boolean },
	) => Promise<void>;
	return {
		fakeThis,
		session,
		calls,
		editorText,
		previousEscape,
		restore,
		flush,
		start: (reason: Reason) => handleEvent.call(fakeThis, { type: "compaction_start", reason }),
		endAborted: (reason: Reason) =>
			handleEvent.call(fakeThis, {
				type: "compaction_end",
				reason,
				result: undefined,
				aborted: true,
				willRetry: false,
			}),
		escape: () => fakeThis.defaultEditor.onEscape?.(),
	};
}

describe("#3847 Escape during a compaction", () => {
	beforeEach(() => {
		initTheme("dark");
		rtxSwitch.on = true;
	});

	test.each(["threshold", "overflow"] as const)(
		"while rtx works, Escape during an automatic (%s) compaction stops the run",
		async (reason) => {
			const mode = fakeMode({ isStreaming: true });
			await mode.start(reason);
			mode.escape();

			expect(mode.restore).toHaveBeenCalledWith({ abort: true });
			expect(mode.session.abort).toHaveBeenCalledTimes(1);
			expect(mode.session.abortCompaction).not.toHaveBeenCalled();
		},
	);

	test("decides at the keypress: a run that ended after the compaction started is not stopped again", async () => {
		const mode = fakeMode({ isStreaming: true });
		await mode.start("threshold");
		mode.session.isStreaming = false;
		mode.escape();

		expect(mode.session.abortCompaction).toHaveBeenCalledTimes(1);
		expect(mode.session.abort).not.toHaveBeenCalled();
	});

	test("with nothing running (/compact), Escape cancels only the compaction", async () => {
		const mode = fakeMode({ isStreaming: false });
		await mode.start("manual");
		mode.escape();

		expect(mode.session.abortCompaction).toHaveBeenCalledTimes(1);
		expect(mode.session.abort).not.toHaveBeenCalled();
		expect(mode.restore).not.toHaveBeenCalled();
	});

	test("with the switch off, Escape cancels only the compaction, as upstream", async () => {
		rtxSwitch.on = false;
		const mode = fakeMode({ isStreaming: true });
		await mode.start("threshold");
		mode.escape();

		expect(mode.session.abortCompaction).toHaveBeenCalledTimes(1);
		expect(mode.session.abort).not.toHaveBeenCalled();
		expect(mode.restore).not.toHaveBeenCalled();
	});

	test("queued and steering messages return to the editor and are not sent when the compaction ends", async () => {
		const mode = fakeMode({
			isStreaming: true,
			steering: ["steered while working"],
			compactionQueued: [{ text: "typed while compacting", mode: "followUp" }],
		});
		await mode.start("threshold");
		mode.escape();

		expect(mode.editorText.value).toBe("steered while working\n\ntyped while compacting");
		expect(mode.fakeThis.compactionQueuedMessages).toEqual([]);
		// The queues are emptied before the run is aborted, so the aborted compaction has nothing to flush.
		expect(mode.calls).toEqual(["clearQueue", "abort"]);

		await mode.endAborted("threshold");

		expect(mode.flush).toHaveBeenCalledTimes(1);
		expect(mode.fakeThis.compactionQueuedMessages).toEqual([]);
		expect(mode.fakeThis.showStatus).toHaveBeenCalledWith("Auto-compaction cancelled");
		// Escape is the editor's own handler again once the compaction has ended.
		expect(mode.fakeThis.defaultEditor.onEscape).toBe(mode.previousEscape);
	});
});
