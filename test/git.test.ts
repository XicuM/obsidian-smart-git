import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, unlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { git, parseStatus, parseLog, parseSubmodules, rebaseWith, partialPatch, diffRows, parseConflicts, conflictText, logRows, LOG_FORMAT, LOG_GRAPH } from "../src/git";

const w = (root: string, args: string[]) => git(root, args, { write: true });
async function repo() {
  const root = mkdtempSync(join(tmpdir(), "smart-git-"));
  await w(root, ["init", "-q", "-b", "main"]);
  await w(root, ["config", "user.name", "T"]); await w(root, ["config", "user.email", "t@t"]);
  await w(root, ["config", "protocol.file.allow", "always"]);
  return root;
}
async function commit(root: string, file: string, text: string, msg: string) {
  writeFileSync(join(root, file), text); await w(root, ["add", "--", file]); await w(root, ["commit", "-q", "-m", msg]);
}

describe("git", () => {
  let root: string;
  beforeEach(async () => { root = await repo(); await commit(root, "a.md", "one\ntwo\nthree\n", "first"); });

  it("reads status: staged, unstaged, untracked", async () => {
    writeFileSync(join(root, "a.md"), "one\nTWO\nthree\n"); writeFileSync(join(root, "año.md"), "x\n");
    const s = parseStatus(await git(root, ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all"]));
    expect(s.head.branch).toBe("main");
    expect(s.files.map((f) => [f.path, f.staged, f.unstaged])).toEqual([["a.md", false, true], ["año.md", false, true]]);
  });

  it("stages single lines through partialPatch", async () => {
    writeFileSync(join(root, "a.md"), "ONE\ntwo\nTHREE\n");
    const text = await git(root, ["diff", "--src-prefix=a/", "--dst-prefix=b/", "--", "a.md"]);
    const { rows } = diffRows(text);
    const first = rows.filter((r) => r.kind === "-" || r.kind === "+").slice(0, 2).map((r) => r.raw);
    await git(root, ["apply", "--cached", "--recount", "-"], { write: true, input: partialPatch(text, (i) => first.includes(i), false) });
    expect(await git(root, ["show", ":a.md"])).toBe("ONE\ntwo\nthree\n");
  });

  it("takes some lines out of a new file, leaving the file", async () => {
    await commit(root, "c.md", "c1\nc2\n", "add c");
    const text = await git(root, ["show", "--format=", "--src-prefix=a/", "--dst-prefix=b/", "HEAD"]);
    const raw = text.split("\n").indexOf("+c2");
    await git(root, ["apply", "--recount", "-R", "--index", "-"], { write: true, input: partialPatch(text, (i) => i === raw, true) });
    expect(readFileSync(join(root, "c.md"), "utf8")).toBe("c1\n");
  });

  it("stages some removals of a deleted file, leaving the file", async () => {
    unlinkSync(join(root, "a.md"));
    const text = await git(root, ["diff", "--src-prefix=a/", "--dst-prefix=b/", "--", "a.md"]);
    const raw = text.split("\n").indexOf("-two");
    await git(root, ["apply", "--cached", "--recount", "-"], { write: true, input: partialPatch(text, (i) => i === raw, false) });
    expect(await git(root, ["show", ":a.md"])).toBe("one\nthree\n");
  });

  it("marks the changed words of a paired line", () => {
    const { rows } = diffRows("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-hello old world\n+hello new world\n");
    expect(rows.find((r) => r.kind === "+").hl).toEqual([6, 9]);
  });

  it("rewrites history: drop and squash", async () => {
    await commit(root, "b.md", "b\n", "second"); await commit(root, "c.md", "c\n", "third");
    const log = () => git(root, ["log", `--format=${LOG_FORMAT}`]).then(parseLog);
    const second = (await log())[1].hash;
    await rebaseWith(root, second, (t) => { t[0].action = "drop"; });
    expect((await log()).map((c) => c.subject)).toEqual(["third", "first"]);
    const third = (await log())[0].hash;
    await rebaseWith(root, `${third}^`, (t) => { t.find((x) => x.rest.startsWith(third)).action = "fixup"; });
    expect((await log()).map((c) => c.subject)).toEqual(["first"]);
  });

  it("splits and rebuilds conflict markers", () => {
    const text = "a\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> x\nb";
    const parts = parseConflicts(text);
    expect(parts.length).toBe(3);
    expect(conflictText(parts)).toBe(text);
  });

  it("lays out merges on lanes", async () => {
    await w(root, ["checkout", "-q", "-b", "side"]); await commit(root, "s.md", "s\n", "side");
    await w(root, ["checkout", "-q", "main"]); await commit(root, "m.md", "m\n", "main");
    await w(root, ["merge", "-q", "--no-edit", "side"]);
    const rows = logRows(await git(root, ["log", "--date-order", "--decorate=full", `--format=${LOG_GRAPH}`, "--all"]));
    expect(rows[0].parents.length).toBe(2);
    expect(rows[0].lanes).toBe(2);
    expect(rows[0].refs[0]).toMatchObject({ tone: "head", name: "main" });
  });

  it("lists submodules and records a submodule conflict side", async () => {
    const lib = await repo(); await commit(lib, "l.md", "1\n", "l1");
    await w(root, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib"]); await w(root, ["commit", "-q", "-m", "add lib"]);
    const subs = parseSubmodules(await git(root, ["submodule", "status", "--recursive"]), await git(root, ["config", "-z", "--file", ".gitmodules", "--get-regexp", "^submodule\\."]));
    expect(subs).toMatchObject([{ path: "lib", name: "lib", state: " ", parent: "" }]);
    // Two branches move lib to different commits: the conflict is resolved by recording one side.
    const sub = join(root, "lib");
    await w(root, ["checkout", "-q", "-b", "other"]);
    await commit(sub, "l.md", "2\n", "l2"); await w(root, ["commit", "-qam", "lib 2"]);
    await w(root, ["checkout", "-q", "main"]); await w(root, ["submodule", "update", "-q"]);
    await commit(sub, "l.md", "3\n", "l3"); await w(root, ["commit", "-qam", "lib 3"]);
    await w(root, ["merge", "-q", "other"]).catch(() => null);
    const f = parseStatus(await git(root, ["status", "--porcelain=v2", "-z"])).files.find((x) => x.path === "lib");
    expect(f).toMatchObject({ conflict: true, whole: true });
    await w(root, ["update-index", "--cacheinfo", `160000,${f.theirs},lib`]);
    expect(parseStatus(await git(root, ["status", "--porcelain=v2", "-z"])).files.find((x) => x.path === "lib").conflict).toBe(false);
    expect(readFileSync(join(root, ".gitmodules"), "utf8")).toContain("path = lib");
  });
});
