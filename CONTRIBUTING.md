# Contributing

Thank you for your help. Bug reports, results, and pull requests are welcome.

## Set up

You need [bun](https://bun.sh), Node.js 22.19 or later, and, for the measure tool, Rust 1.85 or later.

```
bun install
bun run test                    # the bun tests
bun run check                   # the bun tests, the privacy scan, and the prune check
cd measure && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
scripts/load-check.sh . node_modules/.bin/pi   # load the package in real pi
bun scripts/prune-check.ts [pi]   # real pi on a fake Anthropic server: the prune stubs, the entries, and prune off equal to v0.1.3
```

The tests use the pi of `node_modules`. To test with another pi, set `PI_PACKAGE_DIR` to its package folder, and `PI_EXPECTED_VERSION` to its version.

## Rules for a change

- Each change of behavior needs a test. Write the test first, and see it fail.
- A new warning or stop needs a code in `lib/codes.ts` and a row in the Errors table of `README.md`. A test checks both.
- If you change a text that the README shows, change the README sample too. A test compares them.
- Run `bun run check` before a pull request. It runs the tests, the privacy scan, and the prune check. CI runs the tests on Linux, macOS, and Windows. The prune check runs in the Linux load job, on pi 1.7.0 and on the newest pi. On Windows, `bun run check` needs git, tar, and the permission to make a symbolic link.
- Add an entry to `CHANGELOG.md`. Start with "What changes for you".

## Privacy

Do not put session data in the repo, in an issue, or in a pull request: no session files, no summaries, no prompts, no file paths of your computer, no API keys. The test fixtures are written by hand.

`bun run privacy` scans the files of the repo for home paths, session file names, UUIDs, and keys. You can add your own words, one on each line, in a file outside the repo:

```
bun scripts/privacy-scan.ts --extra ~/my-private-words.txt
```

To share measure results, use the results issue template, and paste the table only.
