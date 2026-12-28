// RealTimeX addition (rtx/CUSTOMIZATIONS.md). Not part of upstream pi.
//
// The one switch for rtx's source customizations, and what they say. rtx/scripts/pack-rtx.mjs writes
// `"rtx": { "customizations": true }` into the shipped package.json. Without it, as in this repository's
// own build and upstream's tests, every customization is off and pi behaves exactly as upstream.
//
// Upstream files call into this file only where they must; each call site is listed in
// rtx/CUSTOMIZATIONS.md and checked by rtx/test/smoke.mjs.

import { readFileSync, statSync } from "node:fs";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";
import { getPackageJsonPath } from "../config.ts";
import { resolvePath } from "../utils/paths.ts";

function readSwitch(): boolean {
	try {
		const pkg = JSON.parse(readFileSync(getPackageJsonPath(), "utf-8").replace(/^﻿/, "")) as {
			rtx?: { customizations?: unknown };
		};
		return pkg.rtx?.customizations === true;
	} catch {
		return false;
	}
}

/** True in the shipped rtx package, false in upstream pi and in this repository's own build. */
export const RTX_CUSTOMIZATIONS: boolean = readSwitch();

/**
 * The first sentence of the system prompt, in place of upstream's "You are a coding assistant running
 * inside pi, a coding agent harness. …". The wording is decided (RealTimeX app #3740): a softer one, such
 * as "running inside rtx", was measured and the model still called itself pi.
 */
export const RTX_PROMPT_PREAMBLE =
	"You are rtx, the RealTimeX coding agent. Help users inspect files, run commands, and modify code.";

/**
 * Commands rtx turns off entirely: not listed, not runnable, and never suggested. Each one sends a
 * person's data or attention to upstream pi: `/bug` uploads a report to pi's developers, `/share`
 * uploads the session as a gist with a pi.dev viewer link, `/login` advertises upstream's service, and
 * `/changelog` shows upstream's changelog with pi.dev links.
 */
export const RTX_COMMANDS_OFF: ReadonlySet<string> = new Set(["bug", "share", "login", "changelog"]);

/** Whether a built-in slash command is offered. Always true when the switch is off. */
export function rtxOffersCommand(name: string): boolean {
	return !RTX_CUSTOMIZATIONS || !RTX_COMMANDS_OFF.has(name);
}

/**
 * Whether submitted editor text invokes a command rtx turns off, with or without arguments
 * (`/bug`, `/bug it broke`, `/login openai`). Such text does nothing: it is neither run nor sent to the
 * model. Always false when the switch is off.
 */
export function rtxSwallowsCommandText(text: string): boolean {
	if (!RTX_CUSTOMIZATIONS) return false;
	const match = /^\/([^\s/]+)(?:\s|$)/.exec(text);
	return match !== null && RTX_COMMANDS_OFF.has(match[1]!);
}

/**
 * Whether the text before the cursor is exactly a command rtx turns off (`/share`, no argument yet).
 * Always false when the switch is off.
 */
export function rtxIsCommandOffText(textBeforeCursor: string): boolean {
	if (!RTX_CUSTOMIZATIONS) return false;
	const match = /^\/(\S+)$/.exec(textBeforeCursor.trimStart());
	return match !== null && RTX_COMMANDS_OFF.has(match[1]!);
}

/**
 * The editor's autocomplete, with no suggestion for text that is exactly a command rtx turns off.
 * Otherwise the menu fuzzy-matches something else, `/share` offering `skill:realtimex-human-requests`
 * for example, and Enter would apply it instead of submitting the text that does nothing. Wraps the
 * provider last, after any extension's. Returns the provider unchanged when the switch is off.
 */
export function rtxGuardAutocomplete(provider: AutocompleteProvider): AutocompleteProvider {
	if (!RTX_CUSTOMIZATIONS) return provider;
	return {
		get triggerCharacters() {
			return provider.triggerCharacters;
		},
		set triggerCharacters(characters) {
			provider.triggerCharacters = characters;
		},
		getSuggestions(lines, cursorLine, cursorCol, options) {
			// Commands are recognized on the first line only, as the editor's command menu is.
			if (cursorLine === 0 && rtxIsCommandOffText((lines[0] ?? "").slice(0, cursorCol)))
				return Promise.resolve(null);
			return provider.getSuggestions(lines, cursorLine, cursorCol, options);
		},
		applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
			return provider.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
		},
		...(provider.shouldTriggerFileCompletion && {
			shouldTriggerFileCompletion: (lines: string[], cursorLine: number, cursorCol: number) =>
				provider.shouldTriggerFileCompletion!(lines, cursorLine, cursorCol),
		}),
	};
}

/** The first line of the help shown when no provider is set up, in place of upstream's `/login` advice. */
export const RTX_PROVIDER_HELP =
	"rtx gets RealTimeX Cloud and RealTimeX Local from the RealTimeX app. To add another provider, see:";

/**
 * A path given to a file tool, without a leading `@` that a model copied from the prompt. The RealTimeX app
 * names files as `@/absolute/path` in its messages (app #4204), and some models copy the `@` into the tool call.
 * As written, `read` and `edit` would then find nothing and `write` would report success for a new file under
 * `<cwd>/@/`. The `@` stays when the path's first name really exists with it, such as a project's `@types`
 * folder; when more names follow, that entry must be a folder, so a file `@src` does not hide `src/a.ts`.
 * `@/…` is always the path after the `@`. Callers check the switch.
 */
export function rtxWithoutCopiedAt(filePath: string, cwd: string): string {
	if (!filePath.startsWith("@") || filePath.length === 1) return filePath;
	const firstName = filePath.split(/[\\/]/, 1)[0]!;
	if (firstName.length > 1) {
		const entry = statSync(resolvePath(firstName, cwd), { throwIfNoEntry: false });
		if (entry && (filePath.length === firstName.length || entry.isDirectory())) return filePath;
	}
	return filePath.slice(1);
}
