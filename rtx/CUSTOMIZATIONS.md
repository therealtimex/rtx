# Customizations

Every way rtx differs from upstream pi is listed here, so that an upstream sync cannot overwrite or
drop one without somebody noticing. Files under `rtx/` and `.github/workflows/rtx-*.yml` are ours and
are not customizations of upstream.

RealTimeX customizations stay in this fork. We do not send them upstream.

## Rules

- **Where a change goes.** Use the first of these that can carry it (see `README.md`): packaging, then
  an extension, then a source patch. Among forms that work, prefer the one that fails loudly on a
  later sync (a merge conflict, a failing check) over one that silently stops working.
- **One switch.** Source patches that change what pi does are off unless the shipped `package.json`
  has `"rtx": { "customizations": true }`. `rtx/scripts/pack-rtx.mjs` writes it. Without it, as in
  this repository's own build and upstream's tests, pi behaves exactly as upstream. The switch and the
  texts live in `packages/coding-agent/src/rtx/customizations.ts`; upstream files only call into it,
  each call marked `RealTimeX (rtx/CUSTOMIZATIONS.md)`.
- **Every row has a check.** Each customization names the `rtx/test/smoke.mjs` check that proves it
  on the packed package. Add the row, the check and the change in the same pull request, and remove
  all three together.
- **Automatic.** `node rtx/scripts/check-customizations.mjs` (run by `rtx CI`) fails when a file
  changed from upstream has no row under "Source patches", or a row names a file that no longer
  differs. By hand:

  ```bash
  git diff --stat v<upstream version> realtimex -- . ':!rtx' ':!.github/workflows/rtx-*.yml'
  ```

## After an upstream sync

1. Resolve conflicts. A conflict in a file listed below is one of our patches: keep upstream's change
   and put the patch back as the row describes.
2. Run `node rtx/scripts/check-customizations.mjs`.
3. Build, pack and run `rtx/test/smoke.mjs` (CI does it on Linux and Windows; run it by hand on a Mac,
   see `README.md`). Every check must pass. A check that fails after a clean merge means upstream
   moved the code a patch depends on: find the new place and patch it there.
4. Read upstream's `packages/coding-agent/CHANGELOG.md` for the release against "What the app relies
   on from upstream" below.

## Packaging

Written by `rtx/scripts/pack-rtx.mjs` into the shipped `package.json`. No upstream file changes.

| What | Where | Why | Check after a sync (`rtx/test/smoke.mjs`) |
|---|---|---|---|
| The name `rtx`, the `rtx` command, the `~/.rtx` folder, and the env names `RTX_CODING_AGENT_DIR` and `RTX_CODING_AGENT_SESSION_DIR` | `piConfig: { name: "rtx", configDir: ".rtx" }`, `bin.rtx` | pi reads `piConfig` at run time and derives the folder and env names from it, so the rebrand needs no source change | "help names the command rtx"; "the agent folder comes from RTX_CODING_AGENT_DIR, not PI_CODING_AGENT_DIR" |
| rtx's own version, and the pi release it is built on | `version`, `rtx.upstream` | rtx has its own version line; the app logs both | "--version is \<version\>" (with `--expect-version`) |
| The switch for the source patches | `rtx.customizations: true` | Keeps upstream behaviour, and upstream's tests, unchanged in this repository's own build | "the package turns rtx's source customizations on" |
| What the package holds: the bundled CLI and its assets, `docs`, `examples`, `schemas`, the four runtime packages, `LICENSE`, a short `README.md`; no `CHANGELOG.md` | `COPIED_FOLDERS`, `RUNTIME_PACKAGES` | One platform-neutral package for the app. Without upstream's changelog, rtx shows no "What's New" after an update | "Cloud provider answers"; "the extension loaded and saw the turn end" (needs `jiti`) |

## Extensions

None yet in `rtx/`. An extension there loads only when the host passes it. A built-in that must load
on every launch is a source patch (see `rtx-run-settled` below).

## Source patches

| What | Where | Why packaging or an extension cannot do it | Check after a sync (`rtx/test/smoke.mjs`) | Added in |
|---|---|---|---|---|
| The switch and the texts of the patches below | `packages/coding-agent/src/rtx/customizations.ts` (new) | Shared by the patches; one place to read what rtx changes | "the package turns rtx's source customizations on" | rtx 1.1.0 (app #3740) |
| A hidden inline extension appends a `custom` entry `rtx-run-settled` (`{ aborted }`) to the session when `agent_settled` fires, so the session file shows that the run is over and nothing will retry it | `packages/coding-agent/src/extensions/rtx-run-settled/index.ts` (new) and one entry in `packages/coding-agent/src/extensions/index.ts` | An extension file in `rtx/` loads only when the host passes it, and the app needs the entry on every launch; the bundle only includes code under `src/`, and `builtInExtensions` is the one list every launch loads. Not behind the switch: an extra `custom` entry changes nothing the model sees | "the run ends with one rtx-run-settled entry after the turn"; "a failed turn is an error message followed by one rtx-run-settled entry"; "a retried error after a slow extension settles once, after the retried answer" | rtx 1.0.0 (app #3672) |
| A hidden inline extension reports rtx's state to the RealTimeX app: when `REALTIMEX_RTX_SIGNALS_PATH` names a file, it appends JSON lines `ready` (at `session_start`), `turn_start` (a user message's entry is saved, before the model request; `how`: prompt, steer, followUp, or unknown for a message rtx did not see typed, such as one an extension sent) and `turn_end` (`stop` at the answer; `error` and `length` held until `agent_settled` and dropped when rtx retries; `aborted` per open message at an aborted `agent_settled`; a message steered into a running answer is named in `foldedIds`), each with the user message's session entry id. It removes the variable from the environment once read, writes nothing without it, and turns itself off if the file cannot be written | `packages/coding-agent/src/extensions/rtx-state-signals/index.ts` (new) and one entry in `packages/coding-agent/src/extensions/index.ts`, after `rtx-run-settled` | Same as `rtx-run-settled`: the app needs it on every launch. Not behind the switch: without the variable it registers nothing, so a run by hand and upstream's tests are unchanged | "a run by hand writes no signal file"; "signals: a prompt writes ready, turn_start and turn_end, in that order"; "signals: ready names the session file, the start reason, the rtx process and its version"; "signals: the turn's id is the user message's entry id, on its start and its end"; "signals: turn_start is written before the model request"; "signals: the variable is removed from rtx's environment once read"; "signals: a file that cannot be written changes nothing"; "signals: a named file that does not exist yet is created by the first record, readable by its owner only"; "signals: a failed turn has one turn_end with its error, after rtx-run-settled"; "signals: a retried error ends once, with the retried answer"; "signals: a resumed session names its file and gives the new message a new id"; "signals: a message typed while rtx works is steered and gets its own start and end"; "signals: Esc ends the open turn as aborted, and the next message starts a new one"; "signals: a command that starts no turn writes nothing"; "signals: a message steered in while a tool runs ends with the answer, the earlier one folded into it" | rtx 1.2.0 (app #3759) |
| The system prompt opens with "You are rtx, the RealTimeX coding agent. Help users inspect files, run commands, and modify code." and has no `<docs>` block (the docs stay in the package) | `packages/coding-agent/src/core/system-prompt.ts` | An extension can only rewrite the finished prompt text in `before_agent_start`, which stops working without notice when upstream rewords a sentence; the patch conflicts instead. Asked its name, rtx answered "pi" until the first sentence named rtx (measured, app #3740) | "the system prompt opens with rtx's own first sentence"; "the system prompt has no \<docs\> block and does not point to pi's documentation" | rtx 1.1.0 (app #3740) |
| `/bug`, `/share`, `/login` and `/changelog` are not in the command list | `packages/coding-agent/src/core/slash-commands.ts` | Built-in commands are a fixed list; extensions can add commands, not remove them | "/bug is not offered in the command list" (and `/share`, `/login`, `/changelog`); "the command list shows /logout, which rtx keeps" | rtx 1.1.0 (app #3740) |
| Those four commands do nothing when typed, with or without arguments, and are not sent to the model. No `/bug` line after an error turn, at a crash (fatal error or uncaught exception), or in the next start's crash notice. `/logout` with nothing stored does not mention `/login` | `packages/coding-agent/src/modes/interactive/interactive-mode.ts` | The editor's command handling and these texts are inside the interactive mode, which extensions cannot change | "/bug, /share, /login and /changelog do nothing"; "an error turn does not suggest /bug"; "a crash does not suggest /bug"; "the crash notice at start does not suggest /bug"; "/logout does not mention /login" | rtx 1.1.0 (app #3740) |
| Typing exactly one of those four commands brings up no suggestion, so Enter submits it (and it does nothing) instead of applying a fuzzy match such as `skill:realtimex-human-requests` for `/share` | `packages/coding-agent/src/modes/interactive/interactive-mode.ts` (wraps the editor's autocomplete last, with `rtxGuardAutocomplete` from `customizations.ts`) | An extension's autocomplete wrapper runs inside the built-in one's order and can be stacked over; the guard must be the outermost provider | "typed exactly, /share brings up no suggestion and Enter sends nothing" (and `/bug`, `/login`, `/changelog`); "skills still come up in the command list" | rtx 1.1.1 (app #3740, QA D1) |
| On Windows, Stop, a command's time limit and the exit clean-up end every program a command of a Windows bash (Git Bash, MSYS2, Cygwin) started, not only the shell's Windows tree. The runner writes the shell's Cygwin pid (its group) to a file named in `RTX_SHELL_PID_FILE` before the command runs. At a stop rtx reads the bash install's own `ps.exe -a` (next to `bash.exe`, or in `..\usr\bin`, never from `PATH`), takes every row in the shell's group and ends each one's tree with the shell's tree in one `taskkill /F /T`. A second pass catches a program started meanwhile (Stop and time limit), in the same group only and not at all once another process has taken the group's pid. A shell that already exited has its orphans ended only when no process has its pid any more. The exit clean-up lists once per bash install, all listings within one 500 ms budget. Without `ps.exe` (WSL, a bash with no `ps`, PowerShell), or when anything fails (no file yet, `ps.exe` slower than 500 ms, unreadable output): upstream's single `taskkill /F /T` on the shell. The "keep in sync" copies in the durable package stay as upstream (it is not shipped) | `packages/coding-agent/src/rtx/windows-stop.ts` (new), `packages/coding-agent/src/utils/shell.ts` (`ShellConfig.processList`, `getBashShellConfig`, `killProcessTree`, `killTrackedDetachedChildren`), `packages/coding-agent/src/core/tools/bash.ts` (the pid file at spawn), `packages/coding-agent/test/rtx-windows-stop.test.ts` (new) | Upstream's `taskkill /T` follows Windows parent links, and under Cygwin every program a script starts and every background job has a parent that already exited (app #3875). The kill and the exit clean-up are in upstream's shell utilities and modes, and the bash tool's spawn is upstream's: an extension can change none of them | "windows stop: a timed-out script's program is gone and its work is not done"; "windows stop: timed-out background scripts (&, the B4 form) are gone and their work is not done"; "windows stop: a background program that outlived its shell is gone" (they pass on Linux and macOS too; it is the Windows job that fails without the patch) | rtx 1.2.1 (app #3875) |
| Escape during an automatic compaction stops the run, not only the compaction. Every automatic compaction (before the next request, overflow recovery, before a prompt, after an answer) runs inside the run, so cancelling it alone let the run send its next request and compact again; the app's Stop is this Escape (app #3847). Decided at the keypress from `session.isStreaming`: while a run is going, Escape does what it does whenever rtx works (`restoreQueuedMessagesToEditor({ abort: true })`: queued, steering and "after compaction" messages go back to the editor, then the run is aborted), so the session ends with an `aborted` message (or the run's completed answer) and `rtx-run-settled { aborted: true }`. During a manual `/compact` (no run) Escape still cancels only the compaction | `packages/coding-agent/src/modes/interactive/interactive-mode.ts` (the `compaction_start` Escape handler), `packages/coding-agent/test/rtx-escape-during-compaction.test.ts` (new), `packages/coding-agent/test/rtx-escape-during-compaction-session.test.ts` (new) | The Escape binding is inside the interactive mode: an extension can call `ctx.abort()` but never sees the keypress that the compaction handler has taken | "Esc during an automatic compaction ends the run: the compaction request is the server's last, the session ends with an aborted message and one rtx-run-settled { aborted: true }"; "Esc during /compact cancels only the compaction" (terminal checks: Linux and macOS) | rtx 1.2.2 (app #3847) |
| The model list's hint does not say "Use /login to add providers" | `packages/coding-agent/src/modes/interactive/components/model-selector.ts` | Fixed text in the component | "the model list hint does not suggest /login" | rtx 1.1.0 (app #3740) |
| Settings have no "Session share destination" (it only served `/share`) | `packages/coding-agent/src/modes/interactive/components/settings-selector.ts` | Fixed list in the component | "settings have no /share destination" | rtx 1.1.0 (app #3740) |
| With no usable key, the help says rtx gets its providers from the RealTimeX app, not "Use /login" | `packages/coding-agent/src/core/auth-guidance.ts` | Fixed text | "with no key, the provider help does not suggest /login" | rtx 1.1.0 (app #3740) |
| A leading `@` in a path given to a file tool (`read`, `edit`, `write`, `ls`, `find`, `grep`) is dropped, unless the path's first name really exists with it, such as a project's `@types` folder. `@/…` is always the path after the `@`. The message itself is not changed, no file is attached, and `bash` commands are not covered | `packages/coding-agent/src/core/tools/path-utils.ts` (`resolveToCwd`, the one place every file tool goes through), with `rtxWithoutCopiedAt` in `customizations.ts`; tests in `packages/coding-agent/test/rtx-copied-at-path.test.ts` (new) | The RealTimeX app names files as `@/absolute/path` in its messages, and some models copy the `@` into the tool call. pi dropped it until 1.8; since 1.11 (upstream #13028) `read` and `edit` fail and `write` reports success for a file under `<cwd>/@/`. An extension would have to replace every file tool | "a file tool given @/absolute/path uses the real file, for read, edit and write"; "a file tool given @folder/file finds folder/file"; "a file tool still reaches a real folder named @types" | rtx 1.3.0 (app #4204) |

## What the app relies on from upstream

The RealTimeX desktop app starts rtx and follows it through these. A sync that changes one of them
needs a change in the app as well, so check each against the upstream changelog.

- **The rebrand through `piConfig`** in `package.json`, read at run time (see Packaging).
- **`PI_OFFLINE=1`**: no version check, no model catalog refresh, no tool download, and no start-up
  contact with pi.dev. The app sets it on every launch, and its launcher file sets it for a run by
  hand.
- **`settings.json`** in the agent folder: `defaultProvider`, `defaultModel`, `defaultThinkingLevel`,
  `quietStartup`, `retry` (`enabled`, `maxRetries`, `provider.maxRetries`), and `compaction`
  (`enabled`, and `modelOverrides` per model with `reserveTokens` and `keepRecentTokens`).
- **`models.json`** in the agent folder: `providers.<id>` with `baseUrl`, `api: "openai-completions"`,
  `apiKey` as an environment reference (`"${NAME}"`), `compat` (`supportsStore`,
  `supportsDeveloperRole`, `supportsUsageInStreaming`, `supportsReasoningEffort`, `maxTokensField`,
  `thinkingFormat`), `headers`, and `models[]` (`id`, `name`, `reasoning`, `input`, `contextWindow`,
  `maxTokens`, `compat`). A `User-Agent` in a provider's `headers` replaces pi's default
  (`pi/<version> (…)`); the app uses this to name the client rtx.
- **Extensions** in `<agent folder>/extensions/`, CommonJS, loaded through `jiti`; the events
  `turn_start`, `turn_end`, `after_provider_response`, `tool_execution_start` and `agent_settled`;
  `pi.appendEntry` and `pi.registerEntryRenderer`. `builtInExtensions` loads inline entries on every
  launch, after the extensions in the agent folder.
- **For `rtx-state-signals`** (app #3759): the events `session_start` (`reason`), `input`
  (`streamingBehavior`, `source`), `message_start`, `message_end`, `turn_start`, `turn_end`
  (`message.stopReason`, `messageEntryId`), `before_provider_request`, `session_compact_failed` and
  `agent_settled` (`aborted`); that pi saves a user message's entry right after the `message_end`
  handlers return, with the same message object, before the model request; that a retry or a compaction
  retry continues the run with a new assistant message and no new user message; and
  `ctx.sessionManager` `getEntries`, `getSessionId`, `getSessionFile` and `getCwd`. A sync that changes one
  of these must keep the smoke checks named in its row passing.
- **`trust.json`** in the agent folder for project-trust decisions (the app links it per account).
- **Command-line options**: `--provider`, `--model`, `--session <path>` (new session at a path the
  app names), `--session-id <id>` (resume by the header id, looked up in
  `RTX_CODING_AGENT_SESSION_DIR`), `-p`, `--version`, `--`. After `--`, a word that starts with
  `@` is still a file to attach, so the app puts a space before an opening message that starts with `@`
  (app #4204).
- **The session file**: JSON lines; a header `{ type: "session", id, cwd, … }`; `message` entries
  with `message.role`, `message.content[]` blocks (`text`) and `message.stopReason` (`stop` and
  `length` end a turn, `error` fails it); `custom` entries with `customType` and `data`.
  Read by `frontend/src/electron/features/pty/providers/rtx.cjs` in the app.
- **`ensureTool()`** (`utils/tools-manager.ts`) looks for `fd` and `rg` in `<agent folder>/bin`, then
  on `PATH`, and under `PI_OFFLINE` never downloads. The bash tool's `PATH` starts with
  `<agent folder>/bin`. The app ships both tools and puts them where rtx finds them.

## Never rename

These stay as upstream names them, so that extensions, settings and upstream's docs keep working:

- `PI_*` environment variables, such as `PI_OFFLINE` and `PI_TRUE_COLOR` (only the agent and session
  folder variables follow the app name).
- Import names for extensions: `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`,
  `@earendil-works/pi-tui`, `@earendil-works/pi-agent-core`.
- Theme ids and setting keys.
- Names of upstream services and their providers, such as Radius, pi.dev and OpenCode.

## Known leftovers

Texts that still name pi or the turned-off commands, kept on purpose (app #3740) or out of reach in
rtx as the app runs it:

- The shipped `docs/` and `examples/` (41 of 44 docs files say "Pi"), technical names, and texts in
  commands a person types: one settings text ("Pi's drawn cursor"), the tmux hint ("Pi works best with
  csi-u"), "restart pi" after `/trust`, and the hidden Earendil announcement.
- The skill-collision warning (by decision, app #3740 item 12).
- `/login` named in places rtx does not reach as the app runs it: re-authentication messages for an
  OAuth login (`core/agent-session.ts`), MCP server sign-in (`extensions/mcp/`), the llama.cpp
  extension's setup notice, and the empty logout selector (`components/oauth-selector.ts`).
- `PI_SHARE_VIEWER_URL` in `rtx --help` (it names `/share`).
- Requests that rtx makes itself, not to a model (version check, tool download, catalog refresh), send
  `pi/<version>` as User-Agent. All are off under `PI_OFFLINE`.
