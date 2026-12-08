# CLAUDE.md

Instructions for Claude Code when working on this repository.

## What this is

`progress-notifier` is a Claude Code **skill**: `SKILL.md` is what Claude reads when the skill is invoked, `bin/progress-notifier.js` is the CLI and the hook entry point, and `lib/` holds the implementation. It is installed into a project at `.claude/skills/progress-notifier/`, usually as a git submodule, so this repository's root is the skill folder itself. Keep `SKILL.md` at the root.

## Build and test

There is no build step: plain Node.js 20+, CommonJS, no runtime dependencies.

```bash
npm test                              # node --test test/*.test.js
node --test test/render.test.js       # one file
node bin/progress-notifier.js help    # the CLI, from this folder
```

- Tests use a fake transport and temp projects (`test/helpers.js`). They must never touch the network or a real webhook.
- `cron` is an optional dependency. Run the suite both with and without it (`npm i` / `rm -rf node_modules`); the cron specs cover both paths.
- To try the CLI against a real channel, use a scratch project with its own `.claude/settings.local.json`, and prefer `--dry-run`.

## Layout

| Path | Role |
|---|---|
| `SKILL.md` | the skill: when to invoke it, how to arm, what to send |
| `bin/progress-notifier.js` | CLI and hook entry |
| `lib/args.js`, `lib/validate.js` | strict argument parsing and validation; collect every error |
| `lib/config.js`, `lib/paths.js` | config resolution and precedence, the `env` fallback, worktree fallback |
| `lib/kinds.js`, `lib/catalog.js` | the 13 kinds and their data contracts; template and shape loading |
| `lib/events.js`, `lib/dispatch.js`, `lib/state.js`, `lib/worker.js` | hook events, routing and arming, per-session state and queue, digest worker |
| `lib/render.js`, `lib/transport.js` | markdown, embed, slack and custom shapes; Discord limits; HTTP with 429 handling |
| `lib/redact.js`, `lib/files.js` | redaction and file confinement |
| `templates/`, `shapes/`, `config/defaults.json` | shipped templates, the example shape, defaults |
| `examples/` | the hooks block, the settings example and a project defaults file for adopters |

## Rules

1. **Hooks must never hurt the session.** In `hook` mode the CLI always exits 0, writes nothing to stdout, and logs errors to `.claude/.progress-notifier/progress-notifier.log`.
2. **Nothing is sent unless the session is armed.** Do not add a path that sends from a hook without checking arming.
3. **Security behaviour is tested and must stay that way:** redaction before any chunking, clipping or field split and again on the final payload; `allowed_mentions` on every Discord payload with mention syntax neutralised; file confinement after `realpath`. Any change to `redact.js`, `render.js`, `dispatch.js` or `files.js` comes with tests in `test/security.test.js` or `test/redact.test.js`.
4. **Never put a real webhook URL, token or personal data in the repository**, including tests and examples. Use the fake URLs in `test/helpers.js`.
5. **Nothing project-specific in this repository.** Project defaults (timezone, extra redaction patterns) belong in the adopting project's `.claude/progress-notifier.json`.
6. **Argument errors are exhaustive:** validation collects every problem and prints them together, then the command's usage, with exit code 2.
7. Keep the README tables in step with `help`, the kinds in `lib/kinds.js` and the templates. Add a `CHANGELOG.md` entry for every user-visible change.

## Releasing

Commit with conventional messages (`feat:`, `fix:`, `docs:`, `test:`, `chore:`), add the `CHANGELOG.md` entry, and push `main`. Adopting projects pick the change up with `git submodule update --remote .claude/skills/progress-notifier` and commit the pointer bump.
