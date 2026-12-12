# aftercheck

[![npm](https://img.shields.io/npm/v/aftercheck)](https://www.npmjs.com/package/aftercheck)
[![CI](https://github.com/imssurya/aftercheck/actions/workflows/ci.yml/badge.svg)](https://github.com/imssurya/aftercheck/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![aftercheck MCP server](https://glama.ai/mcp/servers/imssurya/aftercheck/badges/score.svg)](https://glama.ai/mcp/servers/imssurya/aftercheck)

**Agent follow-ups for shipped changes, kept in the repo and actually checked.**

An agent ships a change and says "check the sign-up rate in five days" or "watch Sentry for new crashes this week".
Then the session ends and nobody checks. aftercheck turns that sentence into a file in the repo, next to the change:
what should happen, when to look, and how to measure it. When the day comes, your next agent session tells you, any
agent can run the check, and a daily GitHub Action opens an issue with the numbers and pass/fail.

> **Status: early (0.x).** The file format and commands may still change. Feedback and adapters are very welcome.

- **Your agent can't forget.** The follow-up guard (a Claude Code Stop hook) notices when Claude ends a turn with
  "keep an eye on the error rate for a few days" and nothing recorded, and has it record the follow-up first.
- **In the repo.** One YAML file per follow-up in `.aftercheck/`, reviewed in the PR and committed with the change.
  Nothing lives in an account or a chat history.
- **Agent-agnostic.** One `npx aftercheck init` sets up Claude Code, Codex, Cursor, Gemini CLI, Antigravity, Copilot
  and Devin: instructions, the MCP server and, for Claude Code, the hooks.
- **Checks, not just reminders.** Sources fetch real numbers (CI failures, bug reports and reverts on GitHub with no
  key needed; PostHog funnels and trends; new or regressed Sentry issues) and compare the window after the change with
  the baseline before it. A checklist covers what only a person
  can check.
- **Small adapters.** A new source or notifier is one file and one fixture test. [Contributions welcome](CONTRIBUTING.md).

## An example

An app's image service starts resizing photos itself instead of paying for a hosted resizer. The risk is broken or
slow photos; the hoped-for win is a smaller bill. The agent that shipped it writes:

```yaml
# .aftercheck/2026-12-06-image-resize.yml
title: Photos still load after the image service started resizing them itself
due: 2026-12-11
owner: "@octocat"
expect: "People still open items: app_opened → item_viewed conversion stays within 2 points of the week before;
  no new or regressed app issues in Sentry; the hosted resizer's bill drops"
change:
  summary: Resize photos in our own image service, with the hosted resizer as a fallback
  shipped: 2026-12-04
checks:
  - source: posthog
    name: Item views per app open
    funnel: [app_opened, item_viewed]
    conversion_window: 1d
    window: 7d          # 7 days after `shipped`
    baseline: 7d        # vs the 7 days before it
    pass: after >= baseline - 0.02
  - source: sentry
    environment: production
    window: 7d          # default pass: new issues come no faster than before, none regressed
  - source: manual
    items:
      - "Image service logs: most photos are resized in-house; fallbacks to the hosted resizer are rare"
      - "Billing: the hosted resizer's charges this cycle are far below last cycle's"
      - "On a low-end Android phone: photos on the home feed and an item page look sharp and the right way up"
notify: [github-issue]
status: open
created: 2026-12-06
```

On 11 December, the SessionStart hook gives a new Claude Code session in that repo this line (and the details,
for Claude):

```
aftercheck: 1 follow-up is due: "Photos still load after the image service started resizing them itself" (due today)
```

and `aftercheck run` (or the `run_check` MCP tool) prints:

```
❌ Photos still load after the image service started resizing them itself (FAIL)  [2026-12-06-image-resize]
  due 2026-12-11 · expected: People still open items: …
  ✅ Item views per app open: conversion 45.0% (540/1200) vs 46.0% (506/1100) before
     pass rule: after >= baseline - 0.02
  ❌ Sentry: new or regressed issues: 4 new (0.8/day vs 0.3/day before), 0 regressed; 31 issues with events in the window
     pass rule: new_issues_per_day <= baseline_new_issues_per_day and regressed_issues == 0
     new MOBILE-APP-1A: TypeError: Cannot read property 'uri' of undefined (14 events, 9 users)
  ⏳ Checklist: 0 of 3 done; needs a person
     [ ] Image service logs: most photos are resized in-house; …
```

(The numbers come from the test fixtures.)

## The follow-up guard

Agents promise to check things later all the time. The guard makes the promise stick. It runs when Claude Code is
about to end a turn. If Claude's last message defers a check ("watch timeout rates over the next few days", "compare
conversion once it's live", "re-measure on Tuesday") and no follow-up was recorded in that turn, it stops the turn
once and asks Claude to record one. Claude then calls `add_followup` and tells you what it recorded, or says in one
line why none is needed.

A replay of a real run (Claude Code with the aftercheck plugin, Haiku, a repo with no instructions about aftercheck):

![Claude says to watch timeout rates over the next few days; the follow-up guard stops it; Claude records a follow-up due 2026-12-11](https://raw.githubusercontent.com/imssurya/aftercheck/main/docs/guard-demo.svg)

- It only acts in repos that have a `.aftercheck/` folder, and lets Claude stop the second time, so it can't loop.
- It reads Claude's last message and the current turn of the transcript; nothing leaves your machine. It takes about
  40 ms.
- `AFTERCHECK_GUARD=off` turns it off. `aftercheck hook stop --verbose` explains a decision.
- The phrases it looks for are a list in [`src/guard/stop-guard.ts`](src/guard/stop-guard.ts) with a test table;
  missed phrasings are easy first contributions.
- In [an eval with 160 headless runs](docs/guard-eval.md), when Claude put off a check, a follow-up was recorded in
  37 of 41 runs with the guard and 20 of 39 without it (Haiku and Sonnet), with no blocks in the control runs.
  `scripts/eval-guard.mjs` re-runs it.

The plugin and `npx aftercheck init` both install it.

## Quick start

```sh
npx aftercheck init        # detects your agents; --dry-run shows what it would change
npx aftercheck add "Shorter welcome copy keeps sign-ups" \
  --due 5d --expect "Welcome → account created stays at 18% or better" --pr 214 --shipped 2026-12-06 \
  --check '{source: posthog, funnel: [welcome_viewed, account_created], window: 5d, pass: "after >= baseline - 0.01"}' \
  --item "Read the new copy on a small Android phone"
git add .aftercheck && git commit -m "chore: follow up on the welcome copy"
```

Then, any day:

```sh
npx aftercheck due                 # what's due today or overdue
npx aftercheck run                 # run the due checks (or: run <id>)
npx aftercheck done <id> --note "Held at 18.9%"
npx aftercheck snooze <id> 3d
```

To use a local checkout instead of npm:

```sh
git clone https://github.com/imssurya/aftercheck && cd aftercheck && npm install && npm run build
alias aftercheck="node $PWD/dist/cli.js"
```

## The follow-up file

One file per follow-up: `.aftercheck/<created date>-<slug>.yml`. The id is the file name without `.yml`. Commands
accept any unique part of it (`aftercheck run image-resize`).

| Field | Required | What it is |
|---|---|---|
| `title` | yes | What to check, as a short sentence. |
| `due` | yes | The day it falls due, `YYYY-MM-DD`. `add` also takes `5d`, `2w`, `tomorrow`. |
| `expect` | yes | What should be true if the change worked, with numbers when there are any. |
| `owner` | | Who to tell, e.g. `"@octocat"`. Mentioned in the GitHub issue. |
| `change` | | `summary`, `pr`, `commit`, `release`, and `shipped` (a date or ISO datetime: when it went live). |
| `checks` | | Metric checks and checklists, each with a `source`. |
| `notify` | | Where to report when it's due: `[github-issue]`. |
| `status` | | `open` (default) or `done`. `done`, `closed` and `note` are set by `aftercheck done`. |

The JSON Schema ([`schema/followup.schema.json`](schema/followup.schema.json)) gives completion and hover docs in
editors with the YAML language server: new files start with a `# yaml-language-server: $schema=…` line.

**Windows.** A metric check compares an *after* window with a *baseline* window. Both are measured from
`change.shipped` (or the follow-up's `created` date): `window: 7d` is the 7 days after, `baseline: 7d` the 7 days
before. Without `window`, the after-window runs to the end of the due day. Without `baseline`, it is as long as the
window. If you run a check early, it says how much of the window has passed.

**Pass rules.** `pass:` is a small, safe expression over the source's values (no `eval`): numbers and percentages
(`18%`), `+ - * /`, `< <= > >= == !=`, `and`/`or`/`not`, parentheses, and `abs`, `min`, `max`. For example
`after >= baseline - 0.01`, `ratio >= 0.95`, `new_issues == 0 and regressed_issues <= 1`. Each source has a default.

**Statuses.** A check is `pass` or `fail` (from its pass rule), `pending` (waiting for time or a person) or `error`
(it couldn't run, e.g. a missing key). A follow-up's status is the worst of its checks: fail, then error, then
pending, then pass.

## Sources and notifiers

| Source | Kind | Values for `pass:` | Variables |
|---|---|---|---|
| `posthog` | Funnel (`funnel: [a, b, …]`) or trend (`event: x`, `math: total \| dau`) | `after`, `baseline`, `change`, `ratio`, and totals | `POSTHOG_API_KEY` (personal key, `query:read`), `POSTHOG_PROJECT_ID`, `POSTHOG_HOST` |
| `sentry` | Issues first seen after `shipped` (and their rate vs the baseline window), and regressed ones | `new_issues`, `new_issues_per_day`, `baseline_new_issues`, `baseline_new_issues_per_day`, `regressed_issues`, `issues`, `events`, `users` | `SENTRY_AUTH_TOKEN` (`event:read`), `SENTRY_ORG`, `SENTRY_PROJECT`, `SENTRY_URL` |
| `github` | CI failure rate, new bug reports and revert commits since the change, vs the baseline. **No key** for public repos; in Actions it uses `GITHUB_TOKEN` | `ci_failure_rate`, `baseline_ci_failure_rate`, `new_issues_per_day`, `baseline_new_issues_per_day`, `reverts`, … | `GITHUB_TOKEN` (optional), `GITHUB_REPOSITORY` |
| `npm-downloads` | Public package downloads per complete UTC day; partial days excluded | `after`, `baseline`, `after_total`, `baseline_total` | None |
| `manual` | A checklist (`items:`) a person ticks with `aftercheck done <id> --item <n>` | `done`, `total` | |

For npm releases, use `source: npm-downloads` with `package: aftercheck` (or a scoped name, e.g.
`@scope/name`), `window: 7d`, and `baseline: 7d`. The default rule is `after >= baseline`. The source
compares rates over complete UTC calendar days, excluding today's unfinished data and a partial shipping day.
Windows with no complete day cannot be compared; allow at least one full day on each side. Downloads measure
registry traffic, not distinct users. Counts can lag behind UTC midnight; retry if the registry has not published
the requested dates.

| Notifier | What it does | Variables |
|---|---|---|
| `github-issue` | One issue per follow-up (label `aftercheck`), mentioning the owner, with the numbers. Later runs update it; a change of result adds a comment; `aftercheck done` closes it. | `GITHUB_TOKEN`, `GITHUB_REPOSITORY`, `GITHUB_API_URL` |
| `telegram` | Posts a due follow-up summary to a Telegram chat each run. | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` |

`aftercheck sources` prints each source's fields, values and an example. More are on the way, and you
can help: [good first issues](https://github.com/imssurya/aftercheck/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22)
for GA4, Play vitals, Cloudflare, Datadog, Stripe, Slack, Discord, ntfy and more.

## Agents

**`npx aftercheck init`** looks at the repo and sets up each agent it finds. Everything it writes is committed, so the
whole team gets it, and re-running it changes nothing (or refreshes the guard script):

| Agent | Found by | Instructions | MCP server | Hooks |
|---|---|---|---|---|
| Claude Code | `.claude/`, `CLAUDE.md` | `CLAUDE.md` | `.mcp.json` | due follow-ups at session start; the follow-up guard (`.claude/hooks/aftercheck-guard.mjs`) |
| Codex | `.codex/` | `AGENTS.md` | `.codex/config.toml` (trusted projects) | |
| Cursor (Grok Build) | `.cursor/`, `.cursorrules` | `AGENTS.md` | `.cursor/mcp.json` | |
| Gemini CLI | `.gemini/`, `GEMINI.md` | `GEMINI.md` | `.gemini/settings.json` | |
| Antigravity CLI | `.agents/` | `AGENTS.md` | `.agents/mcp_config.json` | |
| GitHub Copilot | `.github/copilot-instructions.md`, `.github/instructions/` | `AGENTS.md` | `.mcp.json` | |
| Devin Desktop (Windsurf) | `.devin/`, `.windsurf/`, `.windsurfrules` | `AGENTS.md` | `.devin/mcp_config.json` | |

With no agent files it writes `AGENTS.md`, which most of them read. `--agents claude,cursor` picks agents yourself,
`--no-hooks` skips the Claude Code hooks (use it if you install the plugin), `--local` puts them in
`settings.local.json`, and the [instructions](snippets/agents.md) tell agents to record a follow-up instead of only
saying "check this later". It also adds the daily GitHub workflow when the repo already uses Actions.

**Claude Code plugin** ([`claude-plugin/`](claude-plugin)), for just you rather than the team: the same two hooks,
the MCP server and a skill.

```
/plugin marketplace add imssurya/aftercheck
/plugin install aftercheck@aftercheck
```

The SessionStart hook prints nothing when nothing is due, never fails a session, and gives a one-line
`systemMessage` for you plus the details for Claude. `aftercheck hook session-start --format text` prints plain text
for agents whose hooks add stdout to the context.

**MCP server:** `aftercheck mcp` (stdio), with `add_followup`, `list_due`, `run_check` and `close_followup`:
`claude mcp add aftercheck -- npx --yes aftercheck@0 mcp`.

## GitHub Action

A daily run of the due follow-ups that opens or updates one issue per follow-up. `aftercheck init --workflow` writes
[this workflow](examples/github-workflow.yml):

```yaml
on:
  schedule: [{ cron: "17 6 * * *" }]
  workflow_dispatch:
permissions: { contents: read, issues: write, actions: read }
jobs:
  aftercheck:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - uses: actions/setup-node@v6
        with: { node-version: 22 }
      - run: npx --yes aftercheck@0 report --notify
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          SENTRY_AUTH_TOKEN: ${{ secrets.SENTRY_AUTH_TOKEN }}
          POSTHOG_API_KEY: ${{ secrets.POSTHOG_API_KEY }}
          # …and the non-secret settings as repository variables
```

There is also a composite action ([`action.yml`](action.yml)) that runs the same command.

## CLI

```
aftercheck add <title> --due <when> --expect <text>   record a follow-up (add --help for all flags)
aftercheck list [--all]                               open follow-ups, soonest first
aftercheck due [--within <days>]                      what is due today or overdue
aftercheck run [id…]                                  run the checks of due (or given) follow-ups
aftercheck report [id…] [--notify]                    Markdown report; --notify sends it (GitHub issue)
aftercheck done <id> [--note <text>] [--item <n>]     close a follow-up, or tick checklist items
aftercheck snooze <id> <when>                         move the due date (3d, 1w, 2026-12-20)
aftercheck validate                                   check every file against the schema
aftercheck sources                                    sources and notifiers, with examples
aftercheck init [--dry-run] [--agents a,b]           set up this repo for the agents it uses (init --help)
aftercheck hook session-start | stop                  agent hooks: due follow-ups; the follow-up guard
aftercheck mcp                                        the MCP server (stdio)
```

Every command takes `--json` and `--dir <path to .aftercheck>`. `run` and `report` never change files. `report
--notify` exits 1 if a notification fails; failing checks don't change the exit code.

## Secrets and privacy

- API keys come only from environment variables (or GitHub Actions secrets). They are never written to files,
  issues or logs, and each source sees only the variables it declares.
- Errors from APIs are redacted: known key values and token shapes (`phx_…`, `sntrys_…`, `ghp_…`, `Bearer …`) are
  replaced with `[redacted]`.
- aftercheck sends nothing anywhere except the APIs your checks and notifiers name. There is no telemetry.

## Contributing

Sources and notifiers are small and self-contained: one file, one fixture test, one line in a registry. Start with
[CONTRIBUTING.md](CONTRIBUTING.md) and the [good first issues](GOOD-FIRST-ISSUES.md).

## License

[MIT](LICENSE)
