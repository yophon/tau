# Baseline

> Timings for startup, replies, the resident server, long sessions, and the test suite, measured on the same machine with the same method so later runs can be compared against them. Run `node scripts/baseline.mjs` to measure again (`--only`, `--runs`, and `--long-sizes` are described in the comment at the top of the script). The first TUI screen is measured only where tmux is available (WSL: `wsl.exe -e bash -c 'cd "$(bash scripts/wsl-copy.sh)" && CI=true node scripts/baseline.mjs --only tui'`). The numbers depend on machine load (a lesson from P42), so compare orders of magnitude and trends. There is no threshold and it does not run in CI.

## Machine

Windows 11, 16 threads. Node 24.18.1 on Windows, Node 22.23.2 inside WSL (Ubuntu). Mock model, temporary HOME.

## Numbers

Medians; the range in parentheses is min–max.

| Item | Before P62 (2026-10-26) | After P62 |
|---|---|---|
| `tau --version` (Windows, 7 runs) | 406 ms (391–446) | 428 ms (391–468) |
| `tau --help` (Windows, 7 runs) | 451 ms (423–544) | 410 ms (377–548) |
| `tau -p`, one turn with one tool call (Windows, 4 runs) | 693 ms (667–751) | 667 ms (637–707) |
| `tau --version` (WSL, 7 runs) | 287 ms (281–404) | 298 ms (279–409) |
| `tau -p`, one turn with one tool call (WSL, 4 runs) | 474 ms (455–489) | 448 ms (435–505) |
| First TUI screen (WSL tmux, `--no-daemon`, 4 runs) | 762 ms (743–1017) | 795 ms (754–1057) |
| `tau serve start` until it accepts clients (Windows) | 1045 ms | 1205 ms |
| Connecting to the resident server (connect + initialize) | 2 ms | 2 ms |
| Opening a session (`thread/start`) | 178 ms | 191 ms |
| One turn through the resident server (mock, 10 runs) | 18 ms (17–43) | 20 ms (19–39) |
| Resident server memory: one idle session / after 10 turns | 105 MB / 124 MB | 110 MB / 121 MB |
| Full `npm test` (Windows; 1536 tests, 1531 passed, 5 skipped) | 165 s | 177 s (1448 tests, 1444 passed, 4 skipped; another run took 200 s) |

Long sessions (`scripts/bench-long-session.mjs`, Windows):

| Entries | A turn with 10 tool calls | Of which checks | Cold load | Hub join | Over socket | Listing (1 file) | All fullscreen rows | First Ctrl+F | After pre-rendering: all rows / Ctrl+F | /tree open / ↑ / keypress |
|---|---|---|---|---|---|---|---|---|---|---|
| 2000 | 24 ms | 12 ms | 11.9 ms | 17.1 ms | 79.6 ms | 4.9 ms | 78 ms | 29.5 ms | 2.6 / 2.1 ms | 5.6 / 0 / 0.8 ms |
| 10000 | 22 ms | 5 ms | 67 ms | 119.4 ms | 141.4 ms | 26.4 ms | 268.3 ms | 132.9 ms | 11.1 / 10 ms | 26.8 / 0 / 3.9 ms |
| 30000 | 44 ms | 16 ms | 179.4 ms | 295 ms | 341.4 ms | 47.6 ms | 833.6 ms | 591.8 ms | 42.4 / 62.4 ms | 127.6 / 0 / 16.5 ms |

After P62 (Windows, 2026-10-26):

| Entries | A turn with 10 tool calls | Of which checks | Cold load | Hub join | Over socket | Listing (1 file) | All fullscreen rows | First Ctrl+F | After pre-rendering: all rows / Ctrl+F | /tree open / ↑ / keypress |
|---|---|---|---|---|---|---|---|---|---|---|
| 2000 | 19 ms | 0 ms | 11.8 ms | 15.3 ms | 77.3 ms | 3.8 ms | 101.8 ms | 40.6 ms | 2.7 / 4.4 ms | 4.5 / 0 / 0.8 ms |
| 10000 | 24 ms | 5 ms | 47.9 ms | 82.7 ms | 139.8 ms | 14.4 ms | 299.5 ms | 159.3 ms | 15.4 / 12.7 ms | 34.4 / 0 / 4.3 ms |
| 30000 | 38 ms | 18 ms | 153.9 ms | 232 ms | 279 ms | 38.2 ms | 879.8 ms | 472.8 ms | 35.3 / 39.6 ms | 87.6 / 0 / 14.7 ms |

The machine was noisy that day (the same item could differ by 30% between two runs). The two items that showed a change were checked separately:

- **All fullscreen rows**: running the old and new ports of `render/wrap.ts` alternately in the same process, two rounds each, the new one is about 12 ms slower at 2000 entries (82–86 → 96–98 ms) and the same at 10000 entries. This is the extra work the wrap-ansi 10 port (P62h) does on long lines with many styles. The numbers after pre-rendering do not change.
- **Full test suite**: two runs took 177 s and 200 s, slower than the earlier 165 s. On the same day, `npm test` run on its own reported 154–164 s. The test count dropped from 1536 to 1448 (110 moved out with the archive, 22 added).
- The first WSL measurement was 15–20% slower on all three items (`--version` 342 ms). Measured again a little later, they were back to the numbers in the table, so the second measurement is recorded.

## Found while measuring

- In the repository copy inside WSL (where smoke-tui runs, P48), `tau --version` used to take 2.3 seconds and the first TUI screen 4.9 seconds. On Windows, npm's workspace links (`node_modules/@yophon/*`) are junctions; after rsync into WSL they became absolute links pointing to `/mnt/d/…`, so every import by package name went back through 9P to read the Windows drive. `scripts/wsl-copy.sh` now repoints them inside the copy after syncing, which gives the numbers in the table above. The occasional smoke-tui first-screen timeout (an empty screen in the approval scenario) may be related; to be revisited in 62f.
