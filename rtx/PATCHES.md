# Source patches

Every change RealTimeX makes to a file that upstream pi owns is listed here. Files under `rtx/` and
`.github/workflows/rtx-*.yml` are ours and are not listed.

A patch belongs here only when packaging or an extension cannot do the job (see `rtx/README.md`).
Add the row in the same pull request as the patch, and remove it when the patch goes away.

| File | What changes | Why packaging or an extension cannot do it | Added in |
|---|---|---|---|
| `packages/coding-agent/src/extensions/rtx-run-settled/index.ts` (new) and one entry in `packages/coding-agent/src/extensions/index.ts` | A hidden inline extension appends a `custom` entry `rtx-run-settled` (`{ aborted }`) to the session when `agent_settled` fires, so the session file shows that the run is over and nothing will retry it | An extension file in `rtx/` loads only when the host passes it, and the desktop app needs the entry on every launch (Cloud, Local, Ollama); the bundle only includes code under `src/`, and `builtInExtensions` is the one list every launch loads | rtx 1.0.0 (RealTimeX app #3672) |

To verify the table against the code, compare `realtimex` with the upstream release it is based on:

```bash
git diff --stat v<upstream version> realtimex -- . ':!rtx' ':!.github/workflows/rtx-*.yml'
```

An empty result means there are no source patches.
