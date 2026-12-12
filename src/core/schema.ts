import { z } from "zod";
import { checkSchema } from "../sources/index.js";
import { isValidDate } from "./dates.js";

export const dateSchema = z
  .string()
  .refine(isValidDate, { message: "Use a date like 2026-12-11" })
  .meta({ format: "date", pattern: "^\\d{4}-\\d{2}-\\d{2}$" });

const instantSchema = z
  .string()
  .refine((value) => isValidDate(value) || (/^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value))), {
    message: "Use a date (2026-12-04) or an ISO datetime (2026-12-04T09:30:00Z)",
  })
  .meta({ examples: ["2026-12-04", "2026-12-04T09:30:00Z"] });

export const changeSchema = z
  .strictObject({
    summary: z.string().min(1).optional().describe("What changed, in a few words."),
    pr: z
      .union([z.number().int().positive(), z.string().min(1)])
      .optional()
      .describe("Pull request number or URL."),
    commit: z.string().min(1).optional().describe("Commit SHA."),
    release: z.string().min(1).optional().describe("App or package version that carries the change, e.g. 1.5.0."),
    shipped: instantSchema
      .optional()
      .describe("When the change went live. Windows are measured from here. Default: the follow-up's created date."),
  })
  .describe("The change this follow-up checks on.");

export const followupSchema = z
  .strictObject({
    title: z.string().min(1).describe("What to check, as a short sentence."),
    due: dateSchema.describe("The day the follow-up falls due (YYYY-MM-DD)."),
    expect: z
      .string()
      .min(1)
      .describe("What should be true if the change worked, with numbers when there are any."),
    owner: z.string().min(1).optional().describe('Who to tell, e.g. "@octocat". Mentioned in the GitHub issue.'),
    change: changeSchema.optional(),
    checks: z
      .array(checkSchema)
      .default([])
      .describe("Metric checks and checklists. Each has a source: manual, posthog, sentry, …"),
    notify: z
      .array(z.string().min(1))
      .default([])
      .describe("Where to report when it's due, e.g. [github-issue]."),
    status: z.enum(["open", "done"]).default("open").describe("open until someone runs `aftercheck done`."),
    created: dateSchema.optional().describe("When the follow-up was written. Default: the date in the file name."),
    closed: dateSchema.optional().describe("Set by `aftercheck done`."),
    note: z.string().optional().describe("The outcome, set by `aftercheck done --note`."),
  })
  .describe("An aftercheck follow-up: a check on a shipped change, due on a date.");

export type Followup = z.output<typeof followupSchema>;
export type FollowupInput = z.input<typeof followupSchema>;
export type Change = z.output<typeof changeSchema>;

/**
 * Optional fields left as null (an agent's `"pr": null`, YAML's `pr: ~`) mean "not set".
 * Removes null-valued keys from objects, recursively; arrays keep their items.
 */
export function withoutNulls(value: unknown): unknown {
  const ancestors = new Set<object>();
  function walk(item: unknown): unknown {
    if (typeof item !== "object" || item === null) return item;
    if (ancestors.has(item)) throw new Error("Circular YAML alias");
    ancestors.add(item);
    try {
      if (Array.isArray(item)) return item.map(walk);
      return Object.fromEntries(
        Object.entries(item)
          .filter(([, child]) => child !== null)
          .map(([key, child]) => [key, walk(child)]),
      );
    } finally {
      ancestors.delete(item);
    }
  }
  return walk(value);
}

function unionMessage(issue: z.core.$ZodIssueInvalidUnion): string {
  const expected = new Set<string>();
  for (const branch of issue.errors) {
    for (const sub of branch) if (sub.code === "invalid_type") expected.add(sub.expected);
  }
  return expected.size > 0 ? `Expected ${[...expected].join(" or ")}` : issue.message;
}

/** Turns zod issues into `path: message` lines that point at the YAML. */
export function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path
      .map((part, index) => (typeof part === "number" ? `[${part}]` : `${index === 0 ? "" : "."}${String(part)}`))
      .join("");
    let message = issue.message;
    if (issue.code === "unrecognized_keys") message = `Unknown field(s): ${issue.keys.join(", ")}`;
    if (issue.code === "invalid_type" && issue.message.endsWith("received undefined")) message = "Required";
    if (issue.code === "invalid_union") message = unionMessage(issue);
    return path ? `${path}: ${message}` : message;
  });
}
