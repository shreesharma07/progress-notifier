# Changelog

## 0.1.2 (2026-12-09)

- File confinement: `PROGRESS_NOTIFIER_SCRATCH_DIR` is validated. Because a command can set it inline, `PROGRESS_NOTIFIER_SCRATCH_DIR=/` would have undone the 0.1.1 narrowing. It must now be an absolute path to an existing folder named `scratchpad`, and not a drive root, the home folder or the project, or a folder above them. An unacceptable value refuses the file instead of being ignored. Found by an automated review of 0.1.1.
- 1 new spec (78 in total); it fails without the check.

## 0.1.1 (2026-12-09)

Security hardening from an automated review of 0.1.0.

- File confinement: the temp-dir root is narrowed from the whole OS temp dir to Claude Code scratchpad folders (`<tmp>/claude/.../scratchpad/`), or exactly `PROGRESS_NOTIFIER_SCRATCH_DIR`.
- Rendering: `chunkMarkdown` falls back to the default for a limit that is not a positive integer (a limit of 0 looped forever), and `config` reports `render.*` values outside their bounds and replaces them with the defaults.
- Digest queue: hook data is redacted before the one-line summary is cut, and the line again after, so a secret straddling the cut is never stored or posted.
- git: resolved once to an absolute path from `PATH` (skipping `.` and relative entries), never by bare name from the working directory; `core.fsmonitor` is off for every call; `PROGRESS_NOTIFIER_GIT` overrides.
- 6 new specs in `test/hardening.test.js` (77 in total); the digest-line spec fails on 0.1.0 and passes on 0.1.1.

## 0.1.0 (2026-12-09)

First public release.

- One-way progress messages to Discord or Slack webhooks from Claude Code hooks (`SubagentStop`, `SubagentHandback`, `AskUserQuestion`, `Notification`, `Stop`, `TaskCompleted`, `TaskCreated`, `SessionEnd`), all `async`.
- Per-session arming: nothing is sent until the skill arms the session; the skill is picked only on an explicit ask, a given interval, or work expected to take more than 20 minutes.
- 13 message kinds with data contracts, including `phase-report`, `run-summary`, `tracker-update` and `plan-action`.
- Templates as JSON with private overrides and `extends`; `markdown`, `embed`, `slack` and custom JSON shapes, fitted to Discord's limits.
- Timed digests per session and webhook, on an interval or a cron expression (with the optional `cron` package).
- Strict argument validation that reports every problem at once.
- Security: redaction before and after splitting, mention neutralisation with `allowed_mentions` on every Discord payload, file confinement for `--file` and `--data @file`.
