// RealTimeX addition (rtx/CUSTOMIZATIONS.md). Not part of upstream pi.
//
// Records in the session file that a run is over: no automatic retry, recovery retry, compaction
// retry or queued message will continue it. pi announces this moment only as the in-process
// `agent_settled` event, and the RealTimeX desktop app follows a session by reading its file. With
// this entry the app can tell an error that ends the turn from an error rtx is about to retry
// (issue #3672 in the RealTimeX app repository).
//
// The entry is a `custom` entry, which is never sent to the model.

import type { ExtensionAPI } from "../../core/extensions/types.ts";

export const RTX_RUN_SETTLED_ENTRY = "rtx-run-settled";

export interface RtxRunSettledData {
	/** True when the run ended because it was aborted, for example with Escape. */
	aborted: boolean;
}

export default function rtxRunSettledExtension(pi: ExtensionAPI): void {
	pi.on("agent_settled", (event) => {
		const data: RtxRunSettledData = { aborted: event.aborted };
		pi.appendEntry(RTX_RUN_SETTLED_ENTRY, data);
	});
}
