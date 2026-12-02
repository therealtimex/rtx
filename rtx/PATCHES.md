# Source patches

Every change RealTimeX makes to a file that upstream pi owns is listed here. Files under `rtx/` and
`.github/workflows/rtx-*.yml` are ours and are not listed.

A patch belongs here only when packaging or an extension cannot do the job (see `rtx/README.md`).
Add the row in the same pull request as the patch, and remove it when the patch goes away.

| File | What changes | Why packaging or an extension cannot do it | Added in |
|---|---|---|---|
| (none) | | | |

To verify the table against the code, compare `realtimex` with the upstream release it is based on:

```bash
git diff --stat v<upstream version> realtimex -- . ':!rtx' ':!.github/workflows/rtx-*.yml'
```

An empty result means there are no source patches.
