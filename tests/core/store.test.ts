import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  dateFromId,
  editFollowup,
  findFollowup,
  loadFollowups,
  renderFollowup,
  resolveStore,
  slugify,
  writeNewFollowup,
} from "../../src/core/store.js";
import type { LoadedFollowup } from "../../src/core/types.js";
import { tempRepo } from "../helpers/temp.js";

const MINIMAL = "title: T\ndue: 2026-12-08\nexpect: E\n";

describe("store", () => {
  it("finds .aftercheck by walking up to the git root", async () => {
    const repo = await tempRepo({ ".aftercheck/2026-12-06-a.yml": MINIMAL, "src/deep/file.ts": "" });
    const store = await resolveStore({ cwd: path.join(repo, "src/deep") });
    expect(store).toEqual({ dir: path.join(repo, ".aftercheck"), root: repo, exists: true });
  });

  it("points at <git root>/.aftercheck when there is none yet", async () => {
    const repo = await tempRepo({ "src/file.ts": "" });
    const store = await resolveStore({ cwd: path.join(repo, "src") });
    expect(store).toEqual({ dir: path.join(repo, ".aftercheck"), root: repo, exists: false });
    expect(await loadFollowups(store)).toEqual({ followups: [], problems: [] });
  });

  it("honours an explicit --dir", async () => {
    const repo = await tempRepo({ "ops/checks/2026-12-06-a.yml": MINIMAL });
    const store = await resolveStore({ cwd: repo, dir: "ops/checks" });
    expect(store.exists).toBe(true);
    expect((await loadFollowups(store)).followups.map((item) => item.id)).toEqual(["2026-12-06-a"]);
  });

  it("loads valid files sorted by due date and reports invalid ones", async () => {
    const repo = await tempRepo({
      ".aftercheck/2026-12-01-later.yml": "title: Later\ndue: 2026-12-20\nexpect: E\n",
      ".aftercheck/2026-12-02-sooner.yml": "title: Sooner\ndue: 2026-12-07\nexpect: E\n",
      ".aftercheck/2026-12-03-broken.yml": "title: Broken\n",
      ".aftercheck/README.md": "# not a follow-up",
    });
    const { followups, problems } = await loadFollowups(await resolveStore({ cwd: repo }));
    expect(followups.map((item) => item.id)).toEqual(["2026-12-02-sooner", "2026-12-01-later"]);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.path).toMatch(/2026-12-03-broken\.yml$/);
  });

  it("reports an impossible date prefix instead of accepting an unusable anchor", async () => {
    const repo = await tempRepo({
      ".aftercheck/2026-02-30-broken.yml": MINIMAL,
      ".aftercheck/2026-02-28-valid.yml": MINIMAL,
      ".aftercheck/2026-02-30-explicit.yml": MINIMAL + "created: 2026-02-28\n",
    });
    const { followups, problems } = await loadFollowups(await resolveStore({ cwd: repo }));
    expect(dateFromId("2026-02-30-broken")).toBeUndefined();
    expect(followups.map((item) => item.id)).toEqual(["2026-02-28-valid", "2026-02-30-explicit"]);
    expect(problems).toHaveLength(1);
  });

  it("continues loading when another YAML path is a directory or a circular alias", async () => {
    const repo = await tempRepo({
      ".aftercheck/2026-12-06-valid.yml": MINIMAL,
      ".aftercheck/2026-12-06-cycle.yml": "x: &loop [*loop]\n" + MINIMAL,
      ".aftercheck/2026-12-06-directory.yml/readme.txt": "not a file",
    });
    const { followups, problems } = await loadFollowups(await resolveStore({ cwd: repo }));
    expect(followups.map((item) => item.id)).toEqual(["2026-12-06-valid"]);
    expect(problems).toHaveLength(2);
  });

  it("does not reuse a .yaml id and handles concurrent creation", async () => {
    const repo = await tempRepo({ ".aftercheck/2026-12-08-example.yaml": MINIMAL });
    const store = await resolveStore({ cwd: repo });
    const [existing] = (await loadFollowups(store)).followups;
    if (!existing) throw new Error("Missing fixture follow-up");
    const data = existing.data;
    const content = { title: "T", due: "2026-12-08", expect: "E" };
    const results = await Promise.all([
      writeNewFollowup(store, data, content, "example"),
      writeNewFollowup(store, data, content, "example"),
    ]);
    expect(results.map((result) => result.id).toSorted()).toEqual(["2026-12-08-example-2", "2026-12-08-example-3"]);
    expect((await loadFollowups(store)).followups).toHaveLength(3);
  });

  describe("findFollowup", () => {
    const followups = ["2026-12-01-photos-load", "2026-12-02-photos-load-fast", "2026-12-03-signup-rate"].map(
      (id): LoadedFollowup => ({ id, path: `${id}.yml`, data: { title: id, due: "2026-12-10", expect: "e", checks: [], notify: [], status: "open" } }),
    );

    it("matches the full id, the slug, or a unique prefix", () => {
      expect(findFollowup(followups, "2026-12-03-signup-rate").id).toBe("2026-12-03-signup-rate");
      expect(findFollowup(followups, "signup-rate.yml").id).toBe("2026-12-03-signup-rate");
      expect(findFollowup(followups, "photos-load").id).toBe("2026-12-01-photos-load");
      expect(findFollowup(followups, "sign").id).toBe("2026-12-03-signup-rate");
      expect(findFollowup(followups, "2026-12-02").id).toBe("2026-12-02-photos-load-fast");
    });

    it("explains ambiguous and missing references", () => {
      expect(() => findFollowup(followups, "photos")).toThrow(/matches several follow-ups/);
      expect(() => findFollowup(followups, "nope")).toThrow(/No follow-up "nope"/);
    });
  });

  it("slugifies titles", () => {
    expect(slugify("Photos still load after the media Worker resizes them!")).toBe("photos-still-load-after-the-media");
    expect(slugify("Ünïcode & symbols — ok")).toBe("unicode-symbols-ok");
    expect(slugify("???")).toBe("follow-up");
    expect(dateFromId("2026-12-06-x")).toBe("2026-12-06");
    expect(dateFromId("x")).toBeUndefined();
  });

  it("renders new files with a schema hint, in a readable order", () => {
    const text = renderFollowup(
      { status: "open", checks: [{ source: "posthog", funnel: ["a", "b"] }], expect: "E", due: "2026-12-11", title: "T", notify: [] },
      "2026-12-06-t",
    );
    expect(text).toMatch(/^# yaml-language-server: \$schema=https:\/\/unpkg\.com\/aftercheck@0\/schema\/followup\.schema\.json\n/);
    expect(text).toContain("npx aftercheck done 2026-12-06-t");
    expect(text.split("\n").filter((line) => /^\w/.test(line))).toEqual(["title: T", "due: 2026-12-11", "expect: E", "checks:", "status: open"]);
    expect(text).toContain("funnel: [a, b]");
  });

  it("edits files in place and keeps comments", async () => {
    const repo = await tempRepo();
    const file = path.join(repo, "2026-12-06-t.yml");
    await mkdir(repo, { recursive: true });
    await writeFile(file, "# keep me\ntitle: T # inline\ndue: 2026-12-08\nexpect: E\n");
    await editFollowup(file, (doc) => doc.set("status", "done"));
    const text = await readFile(file, "utf8");
    expect(text).toContain("# keep me");
    expect(text).toContain("title: T # inline");
    expect(text).toContain("status: done");
  });

  it("refuses edits that would make the file invalid", async () => {
    const repo = await tempRepo({ "2026-12-06-t.yml": MINIMAL });
    const file = path.join(repo, "2026-12-06-t.yml");
    await expect(editFollowup(file, (doc) => doc.set("due", "someday"))).rejects.toThrow(/would make 2026-12-06-t.yml invalid/);
    expect(await readFile(file, "utf8")).toBe(MINIMAL);
  });
});
