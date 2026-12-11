import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { followupJsonSchema } from "../../src/core/json-schema.js";
import { parseFollowup } from "../../src/core/store.js";

function fixture(name: string): string {
  return readFileSync(new URL(`../fixtures/followups/${name}`, import.meta.url), "utf8");
}

const ajv = new Ajv({ allErrors: true, strict: false, validateFormats: false });
const validate = ajv.compile(followupJsonSchema());

describe("follow-up schema", () => {
  it("accepts a full follow-up with every source", () => {
    const result = parseFollowup(fixture("valid-full.yml"), "/repo/.aftercheck/2026-12-06-welcome-copy.yml");
    expect(result.problems).toEqual([]);
    expect(result.followup?.checks.map((check) => check.source)).toEqual(["posthog", "sentry", "manual"]);
    expect(result.followup?.status).toBe("open");
  });

  it("fills in defaults for a minimal one", () => {
    const result = parseFollowup(fixture("valid-minimal.yml"), "/repo/.aftercheck/2026-12-06-ask-reviewer.yml");
    expect(result.followup).toMatchObject({ checks: [], notify: [], status: "open" });
  });

  it("points at the exact field that is wrong", () => {
    const result = parseFollowup(fixture("invalid-fields.yml"), "/repo/.aftercheck/2026-12-06-bad.yml");
    expect(result.problems).toEqual(
      expect.arrayContaining([
        "due: Use a date like 2026-12-11",
        "Unknown field(s): colour",
        "checks[0].window: Use a duration like 12h, 5d or 2w",
        expect.stringMatching(/^checks\[0\]\.pass: Invalid pass expression/),
        expect.stringMatching(/^checks\[0\]: A PostHog check needs either funnel/),
      ]),
    );
  });

  it("names unknown sources", () => {
    const result = parseFollowup(fixture("invalid-unknown-source.yml"), "/repo/.aftercheck/2026-12-06-x.yml");
    expect(result.problems).toEqual(["checks[0].source: Invalid discriminator value. Expected 'manual' | 'posthog' | 'sentry' | 'github'"]);
  });

  it("rejects unknown notifiers and files without a date", () => {
    const text = "title: t\ndue: 2026-12-08\nexpect: e\nnotify: [carrier-pigeon]\n";
    expect(parseFollowup(text, "/repo/.aftercheck/2026-12-06-x.yml").problems).toEqual(['notify: unknown notifier "carrier-pigeon"']);
    expect(parseFollowup("title: t\ndue: 2026-12-08\nexpect: e\n", "/repo/.aftercheck/no-date.yml").problems).toEqual([
      "The file name should start with a date (YYYY-MM-DD-…), or set created:",
    ]);
  });

  it("treats null (YAML ~) as not set", () => {
    const result = parseFollowup("title: t\ndue: 2026-12-08\nexpect: e\nowner: ~\nchange: { pr: ~, summary: s }\n", "/x/2026-12-06-a.yml");
    expect(result.problems).toEqual([]);
    expect(result.followup?.change).toEqual({ summary: "s" });
  });

  it.each(["2026-02-30T09:30:00Z", "2026-12-04T09:30:00"])(
    "rejects invalid or ambiguous shipped timestamps: %s", (shipped) => {
      const text = `title: t\ndue: 2026-12-08\nexpect: e\nchange: { shipped: "${shipped}" }\n`;
      expect(parseFollowup(text, "/x/2026-12-06-a.yml").problems).toEqual([
        expect.stringMatching(/^change\.shipped:/),
      ]);
    },
  );

  it("reports YAML syntax errors", () => {
    expect(parseFollowup("title: [unclosed\n", "/x/2026-12-06-a.yml").problems[0]).toMatch(/^YAML:/);
  });

  describe("JSON Schema (editor hints)", () => {
    it("agrees with the zod schema on the fixtures", () => {
      for (const [name, valid] of [
        ["valid-full.yml", true],
        ["valid-minimal.yml", true],
        ["invalid-unknown-source.yml", false],
        ["invalid-fields.yml", false],
      ] as const) {
        expect({ name, valid: validate(parse(fixture(name))) }).toEqual({ name, valid });
      }
    });

    it("offers the sources and notifiers as choices", () => {
      const text = JSON.stringify(followupJsonSchema());
      for (const source of ["manual", "posthog", "sentry", "github"]) expect(text).toContain(`"const":"${source}"`);
      expect(text).toContain('"enum":["github-issue","telegram"]');
    });

    it("is up to date in schema/followup.schema.json (run npm run build)", () => {
      const committed = readFileSync(new URL("../../schema/followup.schema.json", import.meta.url), "utf8");
      expect(JSON.parse(committed)).toEqual(followupJsonSchema());
    });
  });
});
