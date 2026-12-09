import type { InlineExtension } from "../core/extensions/types.ts";
import codemodeExtension from "./codemode/index.ts";
import llamaExtension from "./llama/index.ts";
import mcpExtension from "./mcp/index.ts";
import rtxRunSettledExtension from "./rtx-run-settled/index.ts";
import rtxStateSignalsExtension from "./rtx-state-signals/index.ts";
import toolSearchExtension from "./tool-search/index.ts";

export const builtInExtensions: InlineExtension[] = [
	{ name: "llama.cpp", factory: llamaExtension, builtin: true },
	// Replaceable: an extension that registers `codemode`, `tool_search`, or `/mcp` (such as a third-party
	// MCP extension) takes over instead of running alongside the built-in one.
	{ name: "codemode", factory: codemodeExtension, replaceable: true, builtin: true },
	{ name: "tool-search", factory: toolSearchExtension, replaceable: true, builtin: true },
	{ name: "mcp", factory: mcpExtension, replaceable: true, builtin: true },
	// RealTimeX (rtx/CUSTOMIZATIONS.md): inline, so it loads on every launch, also with --no-extensions.
	{ name: "rtx-run-settled", factory: rtxRunSettledExtension, hidden: true },
	// RealTimeX (rtx/CUSTOMIZATIONS.md): after rtx-run-settled, so a failed turn's end is written after
	// its rtx-run-settled entry. Does nothing without REALTIMEX_RTX_SIGNALS_PATH.
	{ name: "rtx-state-signals", factory: rtxStateSignalsExtension, hidden: true },
];
