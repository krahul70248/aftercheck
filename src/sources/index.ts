/**
 * The source registry. To add a source: create `src/sources/<name>.ts`
 * (copy `template.ts`), then add it to SOURCES and to `checkSchema` below.
 */
import { z } from "zod";
import { githubSchema, githubSource } from "./github.js";
import { npmDownloadsSchema, npmDownloadsSource } from "./npm-downloads.js";
import { manualSchema, manualSource } from "./manual.js";
import { posthogSchema, posthogSource } from "./posthog.js";
import { sentrySchema, sentrySource } from "./sentry.js";
import type { Source } from "./source.js";

export const SOURCES: readonly Source[] = [manualSource, posthogSource, sentrySource, githubSource, npmDownloadsSource];

export const checkSchema = z.discriminatedUnion("source", [manualSchema, posthogSchema, sentrySchema, githubSchema, npmDownloadsSchema]);

export type CheckConfig = z.output<typeof checkSchema>;

export function getSource(name: string): Source | undefined {
  return SOURCES.find((source) => source.name === name);
}
