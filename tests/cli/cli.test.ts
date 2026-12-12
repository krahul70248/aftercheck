import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../helpers/cli.js";
import { fixtureFetch } from "../helpers/fixture-fetch.js";
import { tempRepo } from "../helpers/temp.js";

const NOW = new Date("2026-12-06T09:00:00Z");
const DUE_FILE = [
  "title: Photos still load",
  "due: 2026-12-06",
  "owner: '@octocat'",
  "expect: No new image crashes",
  "change: { shipped: 2026-12-04 }",
  "checks:",
  "  - source: sentry",
  "    org: acme",
  "  - source: manual",
  "    items: [Open Home on a small phone]",
  "notify: [github-issue]",
  "",
].join("\n");

describe("cli", () => {
  it("prints help and the version", async () => {
    const repo = await tempRepo();
    const help = await runCli([], { cwd: repo });
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("Usage: aftercheck <command>");
    const version = await runCli(["--version"], { cwd: repo });
    expect(version.stdout).toMatch(/^\d+\.\d+\.\d+\n$/);
    const unknown = await runCli(["frobnicate"], { cwd: repo });
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain('Unknown command "frobnicate"');
  });

  it("adds a follow-up from flags", async () => {
    const repo = await tempRepo();
    const result = await runCli(
      [
        "add",
        "Photos",
        "still",
        "load",
        "--due",
        "5d",
        "--expect",
        "No new image crashes",
        "--pr",
        "412",
        "--shipped",
        "2026-12-04",
        "--check",
        "{source: sentry, project: mobile-app, window: 7d}",
        "--item",
        "Open Home on a small phone",
        "--notify",
        "github-issue",
      ],
      { cwd: repo, now: NOW },
    );
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Created .aftercheck/2026-12-06-photos-still-load.yml (due 2026-12-11)");
    const text = await readFile(path.join(repo, ".aftercheck/2026-12-06-photos-still-load.yml"), "utf8");
    expect(text).toContain("change:\n  pr: 412\n  shipped: 2026-12-04\n");
    expect(text).toContain("  - source: sentry\n    project: mobile-app\n    window: 7d\n");
  });

  it("adds a follow-up from YAML on stdin, and explains bad input", async () => {
    const repo = await tempRepo();
    const stdin = "title: From stdin\ndue: 2026-12-09\nexpect: e\nchecklist: [one, two]\n";
    const ok = await runCli(["add", "--from", "-", "--json"], { cwd: repo, now: NOW, stdin });
    expect(JSON.parse(ok.stdout)).toMatchObject({ id: "2026-12-06-from-stdin", followup: { checks: [{ source: "manual", items: ["one", "two"] }] } });

    const missing = await runCli(["add", "Title only"], { cwd: repo, now: NOW });
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("Say when it's due");

    const invalid = await runCli(["add", "X", "--due", "1d", "--expect", "e", "--check", "{source: nope}"], { cwd: repo, now: NOW });
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).toContain("checks[0].source: Invalid discriminator value");

    const badFlag = await runCli(["add", "--bogus"], { cwd: repo });
    expect(badFlag.code).toBe(2);
  });

  it("lists, shows what's due, and warns about invalid files", async () => {
    const repo = await tempRepo({
      ".aftercheck/2026-12-04-photos.yml": DUE_FILE,
      ".aftercheck/2026-12-05-later.yml": "title: Later one\ndue: 2026-12-20\nexpect: e\n",
      ".aftercheck/2026-12-05-broken.yml": "title: Broken\ndue: soon\n",
    });
    const list = await runCli(["list"], { cwd: repo, now: NOW });
    expect(list.stdout).toContain("due      2026-12-06  2026-12-04-photos");
    expect(list.stdout).toContain("upcoming 2026-12-20  2026-12-05-later");
    expect(list.stderr).toContain(".aftercheck/2026-12-05-broken.yml is invalid and was skipped");

    const due = await runCli(["due"], { cwd: repo, now: NOW });
    expect(due.stdout).toContain("1 follow-up is due:\n- Photos still load (due today)");
    const json = await runCli(["due", "--json", "--within", "14"], { cwd: repo, now: NOW });
    expect(JSON.parse(json.stdout).map((item: { id: string }) => item.id)).toEqual(["2026-12-04-photos", "2026-12-05-later"]);

    const nothing = await runCli(["due"], { cwd: repo, now: new Date("2026-12-01T09:00:00Z") });
    expect(nothing.stdout).toBe('Nothing is due. Next: "Photos still load" on 2026-12-06.\n');
  });

  it("runs due checks and reports them, notifying GitHub", async () => {
    const repo = await tempRepo({ ".aftercheck/2026-12-04-photos.yml": DUE_FILE });
    const env = { SENTRY_AUTH_TOKEN: "sntrys_cli_token_0123456789", GITHUB_TOKEN: "ghs_cli_token_0123456789abc", GITHUB_REPOSITORY: "example/app" };
    const sentry = { url: "https://sentry.io/api/0/organizations/acme/issues/", fixture: "sentry/issues-page-2.json" };

    const run = await runCli(["run"], { cwd: repo, now: NOW, env, fetch: fixtureFetch([sentry]).fetch });
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("❌ Photos still load (FAIL)  [2026-12-04-photos]");
    expect(run.stdout).toContain("❌ Sentry: new or regressed issues: 1 new (0.4/day vs 0.0/day before), 0 regressed");
    expect(run.stdout).toContain("[ ] Open Home on a small phone");

    const fake = fixtureFetch([
      sentry,
      { url: "https://api.github.com/repos/example/app/issues", body: [] },
      { method: "POST", url: "https://api.github.com/repos/example/app/issues", fixture: "github/issue-created.json" },
    ]);
    const report = await runCli(["report", "--notify"], { cwd: repo, now: NOW, env, fetch: fake.fetch });
    expect(report.code).toBe(0);
    expect(report.stdout).toContain("<!-- aftercheck:id=2026-12-04-photos -->");
    expect(report.stderr).toContain("2026-12-04-photos → github-issue: opened issue #12 https://github.com/example/app/issues/12");
    expect(report.stdout + report.stderr).not.toContain(env.GITHUB_TOKEN);
  });

  it("exits 1 when a notification fails, without leaking the token", async () => {
    const repo = await tempRepo({ ".aftercheck/2026-12-04-photos.yml": DUE_FILE.replace(/checks:[\s\S]*?notify/, "notify") });
    const env = { GITHUB_TOKEN: "ghs_cli_token_0123456789abc", GITHUB_REPOSITORY: "example/app" };
    const fake = fixtureFetch([
      { url: "https://api.github.com/repos/example/app/issues", status: 401, body: { message: `Bad credentials ${env.GITHUB_TOKEN}` } },
    ]);
    const report = await runCli(["report", "--notify", "--json"], { cwd: repo, now: NOW, env, fetch: fake.fetch });
    expect(report.code).toBe(1);
    expect(report.stderr).toContain("github-issue: failed: GitHub answered 401");
    expect(report.stdout + report.stderr).not.toContain(env.GITHUB_TOKEN);
  });

  it("closes, ticks and snoozes", async () => {
    const repo = await tempRepo({ ".aftercheck/2026-12-04-photos.yml": DUE_FILE });
    const tick = await runCli(["done", "photos", "--item", "1"], { cwd: repo, now: NOW });
    expect(tick.stdout).toBe("Ticked 1: Open Home on a small phone\n1 of 1 checklist items done in 2026-12-04-photos.\n");

    const snooze = await runCli(["snooze", "photos", "3d"], { cwd: repo, now: NOW });
    expect(snooze.stdout).toBe("Snoozed 2026-12-04-photos to 2026-12-09.\n");

    const done = await runCli(["done", "photos", "--note", "No new crashes in 7 days"], { cwd: repo, now: NOW });
    expect(done.stdout).toContain("Closed 2026-12-04-photos: No new crashes in 7 days");
    const text = await readFile(path.join(repo, ".aftercheck/2026-12-04-photos.yml"), "utf8");
    expect(text).toContain("status: done\nclosed: 2026-12-06\nnote: No new crashes in 7 days\n");

    const missing = await runCli(["done", "nope"], { cwd: repo, now: NOW });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('No follow-up "nope"');
  });

  it("validates files and lists sources", async () => {
    const repo = await tempRepo({ ".aftercheck/2026-12-04-bad.yml": "title: x\n" });
    const validate = await runCli(["validate"], { cwd: repo });
    expect(validate.code).toBe(1);
    expect(validate.stderr).toContain("due: Required");
    expect(validate.stderr).toContain("expect: Required");
    const sources = await runCli(["sources"], { cwd: repo });
    expect(sources.stdout).toContain("posthog (metric)");
    expect(sources.stdout).toContain("SENTRY_AUTH_TOKEN (required, secret)");
    expect(sources.stdout).toContain("github-issue");
    const json = JSON.parse((await runCli(["sources", "--json"], { cwd: repo })).stdout);
    expect(json.sources.map((source: { name: string }) => source.name)).toEqual(["manual", "posthog", "sentry", "github", "npm-downloads"]);
  });

  it("init sets up the agents it finds, keeps other settings, and is safe to re-run", async () => {
    const repo = await tempRepo({
      "AGENTS.md": "# Agents\n\nBe nice.\n",
      ".claude/settings.json": '{ "model": "opus" }',
      ".github/workflows/ci.yml": "name: ci\n",
    });
    const first = await runCli(["init", "--snippet", "AGENTS.md"], { cwd: repo });
    expect(first.code).toBe(0);
    expect(first.stdout).toContain("aftercheck init: Claude Code (detected)");
    expect(first.stdout).toMatch(/create\s+CLAUDE\.md/);
    expect(first.stdout).toMatch(/create\s+\.mcp\.json/);
    expect(first.stdout).toMatch(/create\s+\.github\/workflows\/aftercheck\.yml/);

    const second = await runCli(["init", "--snippet", "AGENTS.md", "--json"], { cwd: repo });
    const actions = JSON.parse(second.stdout).changes.map((item: { action: string }) => item.action);
    expect(new Set(actions)).toEqual(new Set(["unchanged"]));

    const settings = JSON.parse(await readFile(path.join(repo, ".claude/settings.json"), "utf8"));
    expect(settings.model).toBe("opus");
    expect(settings.hooks.SessionStart[0].hooks[0].command).toBe(
      '[ -d "$CLAUDE_PROJECT_DIR/.aftercheck" ] && npx --yes aftercheck@0 hook session-start || true',
    );
    expect(settings.hooks.Stop[0].hooks[0].command).toBe(
      '[ -f "$CLAUDE_PROJECT_DIR/.claude/hooks/aftercheck-guard.mjs" ] && node "$CLAUDE_PROJECT_DIR/.claude/hooks/aftercheck-guard.mjs" || true',
    );
    const guard = await readFile(path.join(repo, ".claude/hooks/aftercheck-guard.mjs"), "utf8");
    expect(guard).toMatch(/^\/\/ The aftercheck follow-up guard \(Claude Code Stop hook\), written by `aftercheck init`\./);
    expect(guard).toContain("export function stopGuard(");
    const agents = await readFile(path.join(repo, "AGENTS.md"), "utf8");
    expect(agents.startsWith("# Agents\n\nBe nice.\n\n<!-- aftercheck:start -->")).toBe(true);
    expect(agents.match(/aftercheck:start/g)).toHaveLength(1);
    expect(await readdir(path.join(repo, ".aftercheck"))).toEqual(["README.md"]);
  });

  it("init --dry-run writes nothing, and rejects unknown agents", async () => {
    const repo = await tempRepo({ ".cursor/rules/x.mdc": "x" });
    const dry = await runCli(["init", "--dry-run"], { cwd: repo });
    expect(dry.stdout).toContain("Cursor (Grok Build) (detected)  [dry run: nothing written]");
    expect(await readdir(repo)).toEqual([".cursor", ".git"]);
    const bad = await runCli(["init", "--agents", "claude,vim"], { cwd: repo });
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('Unknown agent "vim"');
  });

  describe("hook session-start", () => {
    it("tells the person and the agent what is due", async () => {
      const repo = await tempRepo({ ".aftercheck/2026-12-04-photos.yml": DUE_FILE });
      const result = await runCli(["hook", "session-start"], { cwd: "/", now: NOW, env: { CLAUDE_PROJECT_DIR: repo } });
      const output = JSON.parse(result.stdout);
      expect(output.systemMessage).toBe('aftercheck: 1 follow-up is due: "Photos still load" (due today)');
      expect(output.hookSpecificOutput.hookEventName).toBe("SessionStart");
      expect(output.hookSpecificOutput.additionalContext).toContain('- 2026-12-04-photos: "Photos still load", due today; checks: sentry, manual; owner @octocat');
      expect(output.hookSpecificOutput.additionalContext).toContain("npx aftercheck run <id>");

      const text = await runCli(["hook", "session-start", "--format", "text"], { cwd: repo, now: NOW });
      expect(text.stdout).toMatch(/^aftercheck: 1 follow-up is due in this repo \(today is 2026-12-06\):/);
    });

    it("hook stop asks Claude to record a deferred check, and explains itself with --verbose", async () => {
      const repo = await tempRepo({ ".aftercheck/README.md": "x" });
      const stdin = JSON.stringify({ stop_hook_active: false, last_assistant_message: "Done. Check the funnel in 5 days.", cwd: repo });
      const blocked = await runCli(["hook", "stop", "--verbose"], { cwd: repo, now: NOW, stdin });
      expect(blocked.code).toBe(0);
      expect(JSON.parse(blocked.stdout)).toMatchObject({ decision: "block" });
      expect(blocked.stderr).toBe('aftercheck guard: asked Claude to record "Check the funnel in 5 days."\n');
      const quiet = await runCli(["hook", "stop", "--verbose"], { cwd: repo, now: NOW, stdin: "{oops" });
      expect(quiet).toEqual({ code: 0, stdout: "", stderr: "aftercheck guard: no deferred check in the last message\n" });
    });

    it("stays silent when nothing is due or there is no folder, and never fails", async () => {
      const empty = await tempRepo();
      expect(await runCli(["hook", "session-start"], { cwd: empty, now: NOW })).toEqual({ code: 0, stdout: "", stderr: "" });
      const later = await tempRepo({ ".aftercheck/2026-12-04-photos.yml": DUE_FILE.replace("2026-12-06", "2026-12-30") });
      expect((await runCli(["hook", "session-start"], { cwd: later, now: NOW })).stdout).toBe("");
      const broken = await tempRepo({ ".aftercheck/2026-12-04-x.yml": "{{{{" });
      const result = await runCli(["hook", "session-start"], { cwd: broken, now: NOW });
      expect(result.code).toBe(0);
    });
  });
});
