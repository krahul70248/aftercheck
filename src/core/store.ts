import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Document, isMap, isScalar, parseDocument, visit } from "yaml";
import { getNotifier } from "../notifiers/index.js";
import { isValidDate } from "./dates.js";
import { errorMessage } from "./redact.js";
import { followupSchema, formatIssues, withoutNulls } from "./schema.js";
import type { Followup } from "./schema.js";
import type { LoadedFollowup } from "./types.js";

export const FOLLOWUP_DIR = ".aftercheck";
export const SCHEMA_URL = "https://unpkg.com/aftercheck@0/schema/followup.schema.json";

export interface Store {
  /** The `.aftercheck` folder. */
  dir: string;
  /** The folder that holds it (usually the repo root). */
  root: string;
  exists: boolean;
}

export interface FileProblem {
  path: string;
  problems: string[];
}

export interface LoadResult {
  followups: LoadedFollowup[];
  problems: FileProblem[];
}

export class FollowupNotFoundError extends Error {
  override readonly name = "FollowupNotFoundError";
}

async function isDirectory(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isDirectory();
  } catch {
    return false;
  }
}

async function exists(candidate: string): Promise<boolean> {
  try {
    await stat(candidate);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds the `.aftercheck` folder: an explicit `dir`, else the nearest one
 * walking up from `cwd` (stopping at the git root). When there is none, it
 * points at `<git root or cwd>/.aftercheck`, created on the first `add`.
 */
export async function resolveStore(options: { cwd: string; dir?: string }): Promise<Store> {
  if (options.dir) {
    const dir = path.resolve(options.cwd, options.dir);
    return { dir, root: path.dirname(dir), exists: await isDirectory(dir) };
  }
  let current = path.resolve(options.cwd);
  for (;;) {
    const candidate = path.join(current, FOLLOWUP_DIR);
    if (await isDirectory(candidate)) return { dir: candidate, root: current, exists: true };
    const isGitRoot = await exists(path.join(current, ".git"));
    const parent = path.dirname(current);
    if (isGitRoot || parent === current) {
      const root = isGitRoot ? current : path.resolve(options.cwd);
      return { dir: path.join(root, FOLLOWUP_DIR), root, exists: false };
    }
    current = parent;
  }
}

function idFromPath(file: string): string {
  return path.basename(file).replace(/\.ya?ml$/, "");
}

/** The date at the start of an id like `2026-12-06-photos-load`. */
export function dateFromId(id: string): string | undefined {
  const prefix = id.slice(0, 10);
  return isValidDate(prefix) ? prefix : undefined;
}

export function parseFollowup(text: string, file: string): { followup?: Followup; problems: string[] } {
  const doc = parseDocument(text, { prettyErrors: true });
  if (doc.errors.length > 0) {
    return { problems: doc.errors.map((error) => `YAML: ${error.message.split("\n")[0] ?? error.message}`) };
  }
  let value: unknown;
  try {
    value = withoutNulls(doc.toJS());
  } catch (error) {
    return { problems: [`YAML: ${errorMessage(error)}`] };
  }
  const parsed = followupSchema.safeParse(value);
  if (!parsed.success) return { problems: formatIssues(parsed.error) };
  const problems = parsed.data.notify
    .filter((name) => !getNotifier(name))
    .map((name) => `notify: unknown notifier "${name}"`);
  if (!dateFromId(idFromPath(file)) && !parsed.data.created) {
    problems.push("The file name should start with a date (YYYY-MM-DD-…), or set created:");
  }
  return problems.length > 0 ? { problems } : { followup: parsed.data, problems: [] };
}

export async function loadFollowups(store: Store): Promise<LoadResult> {
  if (!store.exists) return { followups: [], problems: [] };
  const names = (await readdir(store.dir)).filter((name) => /\.ya?ml$/.test(name)).toSorted();
  const followups: LoadedFollowup[] = [];
  const problems: FileProblem[] = [];
  for (const name of names) {
    const file = path.join(store.dir, name);
    try {
      if (!(await stat(file)).isFile()) {
        problems.push({ path: file, problems: ["Not a regular file"] });
        continue;
      }
      const result = parseFollowup(await readFile(file, "utf8"), file);
      if (result.followup) followups.push({ id: idFromPath(file), path: file, data: result.followup });
      else problems.push({ path: file, problems: result.problems });
    } catch (error) {
      problems.push({ path: file, problems: [`Could not read follow-up: ${errorMessage(error)}`] });
    }
  }
  followups.sort((a, b) => a.data.due.localeCompare(b.data.due) || a.id.localeCompare(b.id));
  return { followups, problems };
}

function slugOf(id: string): string {
  return dateFromId(id) ? id.slice(11) : id;
}

/** Finds a follow-up by full id, by the part after the date, or by a unique prefix of either. */
export function findFollowup(followups: readonly LoadedFollowup[], ref: string): LoadedFollowup {
  const wanted = ref.trim().replace(/\.ya?ml$/, "");
  const exact = followups.find((item) => item.id === wanted);
  if (exact) return exact;
  const bySlug = followups.filter((item) => slugOf(item.id) === wanted);
  const matches =
    bySlug.length > 0
      ? bySlug
      : followups.filter((item) => item.id.startsWith(wanted) || slugOf(item.id).startsWith(wanted));
  if (matches.length === 1 && matches[0]) return matches[0];
  if (matches.length > 1) {
    throw new FollowupNotFoundError(`"${ref}" matches several follow-ups: ${matches.map((item) => item.id).join(", ")}`);
  }
  throw new FollowupNotFoundError(`No follow-up "${ref}". Run \`aftercheck list --all\` to see them.`);
}

export function slugify(title: string): string {
  const words = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/[\s-]+/)
    .filter(Boolean)
    .slice(0, 6);
  return words.join("-").slice(0, 48).replace(/-+$/, "") || "follow-up";
}

const KEY_ORDER = ["title", "due", "owner", "expect", "change", "checks", "notify", "status", "created", "closed", "note"];

function keyRank(key: string): number {
  return KEY_ORDER.includes(key) ? KEY_ORDER.indexOf(key) : KEY_ORDER.length;
}

function ordered(content: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const entries = Object.entries(content).filter(
    ([, value]) => value !== undefined && !(Array.isArray(value) && value.length === 0),
  );
  return Object.fromEntries(entries.toSorted(([a], [b]) => keyRank(a) - keyRank(b)));
}

/** Short lists of single words read better inline: `funnel: [a, b]`. Sentences stay one per line. */
function compactShortLists(doc: Document): void {
  visit(doc, {
    Seq(_key, node) {
      const isWords = node.items.every((item) => isScalar(item) && /^[^\s,[\]{}]{1,40}$/.test(String(item.value)));
      if (isWords && node.items.length > 0 && node.items.length <= 8) node.flow = true;
    },
  });
}

/** YAML for a new follow-up file. `content` is what the author wrote (defaults are not filled in). */
export function renderFollowup(content: Readonly<Record<string, unknown>>, id: string): string {
  const doc = new Document(ordered(content));
  compactShortLists(doc);
  const header = [
    `# yaml-language-server: $schema=${SCHEMA_URL}`,
    `# aftercheck follow-up. Run its checks: npx aftercheck run ${id}`,
    `# Close it: npx aftercheck done ${id} --note "what happened"`,
  ].join("\n");
  return `${header}\n${doc.toString({ lineWidth: 0, flowCollectionPadding: false })}`;
}

export async function writeNewFollowup(
  store: Store,
  followup: Followup,
  content: Readonly<Record<string, unknown>>,
  slug: string,
): Promise<LoadedFollowup> {
  await mkdir(store.dir, { recursive: true });
  const created = followup.created ?? followup.due;
  const base = `${created}-${slug}`;
  for (let attempt = 1; ; attempt += 1) {
    const id = attempt === 1 ? base : `${base}-${attempt}`;
    const file = path.join(store.dir, `${id}.yml`);
    // Both supported extensions share one id namespace.
    if (await exists(path.join(store.dir, `${id}.yaml`))) continue;
    try {
      await writeFile(file, renderFollowup(content, id), { flag: "wx" });
      return { id, path: file, data: followup };
    } catch (error) {
      // A simultaneous writer may have reserved this id after the check.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

/**
 * Edits a follow-up file in place, keeping its comments and layout, and
 * re-validates it before writing.
 */
export async function editFollowup(file: string, edit: (doc: Document) => void): Promise<Followup> {
  const doc = parseDocument(await readFile(file, "utf8"));
  if (!isMap(doc.contents)) throw new Error(`${file} is not a YAML mapping`);
  edit(doc);
  const text = doc.toString({ lineWidth: 0, flowCollectionPadding: false });
  const result = parseFollowup(text, file);
  if (!result.followup) throw new Error(`The edit would make ${path.basename(file)} invalid: ${result.problems.join("; ")}`);
  await writeFile(file, text);
  return result.followup;
}
