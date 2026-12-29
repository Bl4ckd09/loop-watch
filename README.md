# loop-watch

An extension for the omp coding agent. It warns when the agent runs the same check, gets the same failure and has edited files in between, three times in a row. It never stops the agent.

## Historical replay

The [original replay](results/replay.json) covered 760 recorded sessions. The earlier detector recognised 200 checks across 113 sessions. Of those checks, 33 failed. It raised no alerts. The replay also found no sequences of three failed attempts with the same command and intervening edits in one turn. This search can miss loops if the command changes or the agent edits files through the shell. There were no independent labels for these sessions, so we cannot estimate recall.

## Labeled replay

The [replay test](replay.test.mjs) builds 18 synthetic sessions. Seven should trigger one warning on the third eligible failure. The other 11 should stay quiet. The test checks the session and time of every alert. These cases exercise the matching rules. They do not measure performance on real sessions.

## What counts as a loop

- The same command, such as `pytest`, `npm test`, `go test` or `cargo check`.
- The same first error line, ignoring line numbers.
- At least one successful edit between attempts.
- No more than 10 minutes between attempts.

A new user turn resets the count. Checks must be consecutive within the same working directory. The detector recognises simple environment assignments before a check, a trailing `2>&1` and TypeScript checks with `tsc` or `npx tsc`. The full command must still match across attempts. It skips commands joined with `&&`, `;` or a pipe, apart from a leading `cd`.

## Use

`loop-watch.mjs` exports the extension as its default function. Alerts stay on your machine. If `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` and `LANGFUSE_PROJECT_ID` are set, it also sends the check name and timings to Langfuse.

## Tests

```sh
node --test
```

[MIT license](LICENSE)
