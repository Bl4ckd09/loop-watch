# loop-watch

An extension for the omp coding agent. It warns when the agent runs the same check, gets the same failure and has edited files in between, three times in a row. It never stops the agent.

## Result: no alerts on real sessions

I replayed 760 recorded sessions. 113 of them ran a check the detector recognises, 200 checks in total, and 33 of those failed. None formed a loop, so the detector raised no alerts. That says nothing about how well it would catch one. The counts are in [results/replay.json](results/replay.json).

## What counts as a loop

- The same command, such as `pytest`, `npm test`, `go test` or `cargo check`.
- The same first error line, ignoring line numbers.
- At least one successful edit between attempts.
- No more than 10 minutes between attempts.

It skips commands joined with `&&`, `;` or a pipe, apart from a leading `cd`.

## Use

`loop-watch.mjs` exports the extension as its default function. Alerts stay on your machine. If `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` and `LANGFUSE_PROJECT_ID` are set, it also sends the check name and timings to Langfuse.

## Tests

```sh
node --test
```

[MIT license](LICENSE)
