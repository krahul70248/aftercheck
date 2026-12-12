import { z } from "zod";
import { MS } from "../core/dates.js";
import { requestJson } from "../core/http.js";
import { defineSource, metricFields, SourceError } from "./source.js";
import type { SourceContext, SourceResult, TimeRange } from "./source.js";

export const npmDownloadsSchema = z
  .strictObject({
    source: z.literal("npm-downloads"),
    ...metricFields,
    package: z
      .string()
      .max(214)
      .regex(/^(?:@[a-zA-Z0-9][a-zA-Z0-9._-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._-]*$/, {
        message: "Use a single npm package name, e.g. aftercheck or @scope/name",
      })
      .describe("The public npm package to measure, including its scope if any."),
  })
  .describe("Public npm downloads per complete UTC day after the change, compared with the baseline.");

const countSchema = z.looseObject({
  downloads: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  start: z.string(),
  end: z.string(),
  package: z.string(),
});

interface DayRange {
  start: string;
  end: string;
  days: number;
}

function dateOf(day: number): string {
  return new Date(day * MS.day).toISOString().slice(0, 10);
}

/** Convert the runner's half-open window to npm's inclusive date interval.
 * Only count complete UTC days, so the day a midday change ships cannot
 * appear in both comparisons, and today's unpublished counts are not zeros.
 */
function completeDays(range: TimeRange, now: Date): DayRange | undefined {
  const first = Math.ceil(range.from.getTime() / MS.day);
  const endExclusive = Math.floor(Math.min(range.to.getTime(), now.getTime()) / MS.day);
  const days = endExclusive - first;
  if (days <= 0) return undefined;
  // npm accepts at most 18 months per query; 540 days is safely within that limit.
  if (days > 540) throw new SourceError("Use npm download windows of 540 complete days or less.");
  return { start: dateOf(first), end: dateOf(endExclusive - 1), days };
}

async function count(context: SourceContext, packageName: string, range: DayRange): Promise<number> {
  const url = `https://api.npmjs.org/downloads/point/${range.start}:${range.end}/${encodeURIComponent(packageName)}`;
  const response = await requestJson(url, {}, { service: "npm downloads", fetch: context.fetch, secrets: context.secrets });
  const parsed = countSchema.safeParse(response.body);
  if (!parsed.success) throw new SourceError("npm downloads returned an unexpected response.");
  const data = parsed.data;
  // npm can return fewer days because data retention or processing lag limits
  // the available dates. Comparing against an invented denominator is unsafe.
  if (data.start !== range.start || data.end !== range.end || data.package !== packageName) {
    throw new SourceError("npm download data does not cover the requested package and complete date range; try again later or shorten the window.");
  }
  return data.downloads;
}

export const npmDownloadsSource = defineSource({
  name: "npm-downloads",
  kind: "metric",
  description: "Compares public npm package downloads per complete UTC day before and after a release. No API key.",
  schema: npmDownloadsSchema,
  env: [],
  defaultPass: "after >= baseline",
  values: {
    after: "Downloads per complete UTC day after the change",
    baseline: "Downloads per complete UTC day before the change",
    after_total: "Total downloads in the after window's complete UTC days",
    baseline_total: "Total downloads in the baseline window's complete UTC days",
  },
  example: { source: "npm-downloads", package: "aftercheck", window: "7d", baseline: "7d" },
  label: (config) => config.name ?? `npm downloads: ${config.package}`,
  run: async (config, context): Promise<SourceResult> => {
    const afterRange = completeDays(context.windows.after, context.now);
    const baselineRange = completeDays(context.windows.baseline, context.now);
    if (!baselineRange) throw new SourceError("The npm baseline needs at least one complete UTC day; use a longer baseline.");
    if (!afterRange) {
      if (context.windows.isComplete) throw new SourceError("The npm window needs at least one complete UTC day; use a longer window.");
      return { status: "pending", values: {}, summary: "Waiting for a complete UTC day of npm download data." };
    }
    const afterTotal = await count(context, config.package, afterRange);
    const baselineTotal = await count(context, config.package, baselineRange);
    const after = afterTotal / afterRange.days;
    const baseline = baselineTotal / baselineRange.days;
    const afterEndsToday = dateOf(Math.floor(context.windows.after.to.getTime() / MS.day)) ===
      dateOf(Math.floor(context.now.getTime() / MS.day));
    return {
      values: { after, baseline, after_total: afterTotal, baseline_total: baselineTotal },
      summary: `${after.toFixed(1)} downloads/day after vs ${baseline.toFixed(1)} before${afterEndsToday ? "; today's UTC data is incomplete and excluded" : ""}`,
      details: [
        `After: ${afterRange.start} to ${afterRange.end} (${afterRange.days} complete UTC days)`,
        `Baseline: ${baselineRange.start} to ${baselineRange.end} (${baselineRange.days} complete UTC days)`,
      ],
    };
  },
});
