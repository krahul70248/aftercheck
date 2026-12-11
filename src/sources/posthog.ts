import { z } from "zod";
import { MS, parseDuration } from "../core/dates.js";
import { requestJson } from "../core/http.js";
import { defineSource, durationSchema, formatRate, metricFields, requireEnv, SourceError } from "./source.js";
import type { SourceContext, TimeRange } from "./source.js";

export const posthogSchema = z
  .strictObject({
    source: z.literal("posthog"),
    ...metricFields,
    funnel: z
      .array(z.string().min(1))
      .min(2)
      .optional()
      .describe("Event names in order. `after` and `baseline` are the conversion from the first step to the last (0 to 1)."),
    event: z
      .string()
      .min(1)
      .optional()
      .describe("One event, for a trend. `after` and `baseline` are its daily average."),
    math: z
      .enum(["total", "dau"])
      .default("total")
      .describe("For a trend: count every event (total) or unique users per day (dau)."),
    conversion_window: durationSchema
      .optional()
      .describe("For a funnel: how long a person has to finish it. Default 14d."),
    project: z
      .union([z.number().int().positive(), z.string().regex(/^\d+$/)])
      .optional()
      .describe("PostHog project ID. Default: the POSTHOG_PROJECT_ID variable."),
  })
  .superRefine((check, ctx) => {
    if ((check.funnel === undefined) === (check.event === undefined)) {
      ctx.addIssue({ code: "custom", message: "A PostHog check needs either funnel: (2+ events) or event:, not both." });
    }
  })
  .describe("A PostHog funnel conversion or event trend, after the change vs before it.");

export type PosthogCheck = z.output<typeof posthogSchema>;

const stepSchema = z.looseObject({ count: z.number(), name: z.string().optional() });
const funnelResponseSchema = z.looseObject({
  results: z.union([z.array(stepSchema), z.array(z.array(stepSchema))]),
});
const trendResponseSchema = z.looseObject({
  results: z.array(z.looseObject({ count: z.number().optional(), data: z.array(z.number()).default([]) })),
});

interface FunnelNumbers {
  entered: number;
  converted: number;
  rate: number;
}

interface TrendNumbers {
  total: number;
  perDay: number;
}

/** The app host serves the query API; the `.i.` host only takes events. */
export function queryHost(raw: string | undefined): string {
  const host = (raw ?? "https://us.posthog.com").replace(/\/+$/, "");
  return host.replace(/^https:\/\/(us|eu)\.i\.posthog\.com$/, "https://$1.posthog.com");
}

function dateRange(range: TimeRange): Record<string, unknown> {
  return { date_from: range.from.toISOString(), date_to: range.to.toISOString(), explicitDate: true };
}

function windowInterval(duration: string | undefined): Record<string, unknown> {
  if (!duration) return { funnelWindowInterval: 14, funnelWindowIntervalUnit: "day" };
  const ms = parseDuration(duration);
  return ms % MS.day === 0
    ? { funnelWindowInterval: ms / MS.day, funnelWindowIntervalUnit: "day" }
    : { funnelWindowInterval: Math.round(ms / MS.hour), funnelWindowIntervalUnit: "hour" };
}

interface PosthogApi {
  url: string;
  key: string;
  context: SourceContext;
}

async function runQuery(api: PosthogApi, query: Record<string, unknown>): Promise<unknown> {
  const response = await requestJson(
    api.url,
    {
      method: "POST",
      headers: { authorization: `Bearer ${api.key}` },
      body: { query, name: `aftercheck ${api.context.followup.id}` },
    },
    { service: "PostHog", fetch: api.context.fetch, secrets: api.context.secrets },
  );
  return response.body;
}

async function funnel(api: PosthogApi, check: PosthogCheck, range: TimeRange): Promise<FunnelNumbers> {
  const body = await runQuery(api, {
    kind: "FunnelsQuery",
    series: (check.funnel ?? []).map((event) => ({ kind: "EventsNode", event })),
    dateRange: dateRange(range),
    funnelsFilter: { funnelVizType: "steps", ...windowInterval(check.conversion_window) },
  });
  const parsed = funnelResponseSchema.safeParse(body);
  if (!parsed.success) throw new SourceError("PostHog's funnel result had an unexpected shape.");
  // With a breakdown, results is one list of steps per group: add the groups up.
  const results = parsed.data.results;
  const groups = results.every((group) => Array.isArray(group)) ? z.array(z.array(stepSchema)).parse(results) : [z.array(stepSchema).parse(results)];
  if (groups.some((steps) => steps.length !== (check.funnel?.length ?? 0))) {
    throw new SourceError("PostHog returned incomplete funnel steps; retry the check.");
  }
  const entered = groups.reduce((sum, steps) => sum + (steps[0]?.count ?? 0), 0);
  const converted = groups.reduce((sum, steps) => sum + (steps[steps.length - 1]?.count ?? 0), 0);
  return { entered, converted, rate: entered > 0 ? converted / entered : 0 };
}

async function trend(api: PosthogApi, check: PosthogCheck, range: TimeRange): Promise<TrendNumbers> {
  const body = await runQuery(api, {
    kind: "TrendsQuery",
    series: [{ kind: "EventsNode", event: check.event, math: check.math }],
    interval: "day",
    dateRange: dateRange(range),
  });
  const parsed = trendResponseSchema.safeParse(body);
  if (!parsed.success) throw new SourceError("PostHog's trend result had an unexpected shape.");
  const series = parsed.data.results[0];
  const data = series?.data ?? [];
  const total = series?.count ?? data.reduce((sum, value) => sum + value, 0);
  // PostHog buckets days in the project's time zone, so a window has partial days at
  // its edges (a 7-day window can come back as 8 buckets). Dividing by the window's
  // real length keeps "per day" honest for both maths; for dau, total is the sum of
  // daily unique users.
  const days = Math.max((range.to.getTime() - range.from.getTime()) / MS.day, 1 / 24);
  return { total, perDay: total / days };
}

export const posthogSource = defineSource({
  name: "posthog",
  kind: "metric",
  description: "A PostHog funnel conversion or event trend, comparing the window after the change with the baseline before it.",
  schema: posthogSchema,
  env: [
    {
      name: "POSTHOG_API_KEY",
      description: "Personal API key (phx_…) with query:read",
      secret: true,
      required: true,
    },
    { name: "POSTHOG_PROJECT_ID", description: "Default project ID", secret: false, required: false },
    {
      name: "POSTHOG_HOST",
      description: "Default https://us.posthog.com (EU: https://eu.posthog.com, or self-hosted)",
      secret: false,
      required: false,
    },
  ],
  defaultPass: "after >= baseline * 0.95",
  values: {
    after: "Funnel: conversion after the change (0-1). Trend: per-day average after the change (dau: daily unique users)",
    baseline: "The same, for the baseline window before the change",
    change: "after - baseline",
    ratio: "after / baseline (left out when the baseline is 0)",
    after_entered: "Funnel: people who did the first step, after",
    after_converted: "Funnel: people who did the last step, after",
    baseline_entered: "Funnel: the same, baseline",
    baseline_converted: "Funnel: the same, baseline",
    after_total: "Trend: total in the after window",
    baseline_total: "Trend: total in the baseline window",
  },
  example: {
    source: "posthog",
    funnel: ["welcome_viewed", "account_created"],
    window: "5d",
    baseline: "7d",
    pass: "after >= baseline - 0.01",
  },
  label: (config) =>
    config.name ??
    (config.funnel ? `PostHog funnel: ${config.funnel.join(" → ")}` : `PostHog trend: ${config.event ?? ""} (${config.math})`),
  run: async (config, context) => {
    const key = requireEnv(context, "POSTHOG_API_KEY", "a PostHog personal API key with query:read");
    if (key.startsWith("phc_")) {
      throw new SourceError(
        "POSTHOG_API_KEY looks like a project key (phc_…), which only sends events. Use a personal API key (phx_…) with query:read.",
      );
    }
    const project = config.project ?? context.env.POSTHOG_PROJECT_ID;
    if (project === undefined || project === "") {
      throw new SourceError("Set project: in the check, or the POSTHOG_PROJECT_ID variable.");
    }
    const api: PosthogApi = {
      url: `${queryHost(context.env.POSTHOG_HOST)}/api/projects/${encodeURIComponent(String(project))}/query/`,
      key,
      context,
    };
    const { after, baseline } = context.windows;
    const values: Record<string, number> = {};
    let summary: string;
    if (config.funnel) {
      const now = await funnel(api, config, after);
      const before = await funnel(api, config, baseline);
      Object.assign(values, {
        after: now.rate,
        baseline: before.rate,
        after_entered: now.entered,
        after_converted: now.converted,
        baseline_entered: before.entered,
        baseline_converted: before.converted,
      });
      summary = `conversion ${formatRate(now.rate)} (${now.converted}/${now.entered}) vs ${formatRate(before.rate)} (${before.converted}/${before.entered}) before`;
    } else {
      const now = await trend(api, config, after);
      const before = await trend(api, config, baseline);
      Object.assign(values, {
        after: now.perDay,
        baseline: before.perDay,
        after_total: now.total,
        baseline_total: before.total,
      });
      const unit = config.math === "dau" ? "users/day" : "per day";
      summary = `${now.perDay.toFixed(1)} ${unit} vs ${before.perDay.toFixed(1)} before (${now.total} vs ${before.total} in total)`;
    }
    values.change = (values.after ?? 0) - (values.baseline ?? 0);
    if (values.baseline) values.ratio = (values.after ?? 0) / values.baseline;
    return { values, summary };
  },
});
