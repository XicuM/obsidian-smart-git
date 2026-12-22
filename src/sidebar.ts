// The git panel: lazygit's side panels as one Obsidian sidebar view. Ported from smart-git's
// main.js Sidebar: the same lists, tabs and keys (lazygit's defaults), drawn with the DOM.
import { ItemView, Menu, Modal, Notice, setIcon, TFile, WorkspaceLeaf } from "obsidian";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "fs";
import { relative, join } from "path";
import { homedir } from "os";
import {
  git, findRoot, rebaseWith, parseStatus, parseLog, parseBranches, parseStash, parseSubmodules, parseWorktrees, parseRemotes, parseRefs, parseReflog,
  LOG_FORMAT, BRANCH_FORMAT, REF_FORMAT, REFLOG_FORMAT, File, Head, Submodule, Todo,
} from "./git";
import { ask, input, confirm, cancelAsks } from "./ask";
import type SmartGit from "./main";
import type { Spec } from "./main";

export const VIEW_GIT = "smart-git";

const PANELS = [
  { id: "files", tabs: [["files", "Files"], ["worktrees", "Worktrees"], ["submodules", "Submodules"]] },
  { id: "branches", tabs: [["branches", "Branches"], ["remotes", "Remotes"], ["tags", "Tags"]] },
  { id: "commits", tabs: [["commits", "Commits"], ["reflog", "Reflog"]] },
  { id: "stash", tabs: [["stash", "Stash"]] },
];
// What a repository in the middle of something is doing, by the file git keeps for it.
const OPS: Record<string, string> = { "rebase-merge": "Rebasing", "rebase-apply": "Rebasing", MERGE_HEAD: "Merging", CHERRY_PICK_HEAD: "Cherry-picking", REVERT_HEAD: "Reverting", BISECT_LOG: "Bisecting" };

// A key as the tables name it: "j", "J", "space", "enter", "esc", "ctrl-j".
export const keyOf = (e: KeyboardEvent) => {
  const k = e.key === " " ? "space" : e.key === "Enter" ? "enter" : e.key === "Escape" ? "esc" : e.key === "ArrowDown" ? "down" : e.key === "ArrowUp" ? "up" : e.key;
  return (e.ctrlKey || e.metaKey ? "ctrl-" : "") + (e.ctrlKey || e.metaKey ? k.toLowerCase() : k);
};

type Action = [string, () => unknown] | (() => unknown) | null;
interface RowData {
  id: string; text: string; file?: File; dir?: string; files?: File[]; depth?: number; name?: string; sub?: Submodule;
  branch?: ReturnType<typeof parseBranches>[number]; remote?: { name: string; url: string }; rbranch?: ReturnType<typeof parseRefs>[number];
  tag?: ReturnType<typeof parseRefs>[number]; reflog?: ReturnType<typeof parseReflog>[number]; stash?: ReturnType<typeof parseStash>[number];
  commit?: ReturnType<typeof parseLog>[number]; todo?: Todo; n?: number; worktree?: ReturnType<typeof parseWorktrees>[number];
  // A commit: on no remote (unpushed), pushed, or already in main/master (merged), as lazygit colours them.
  tone?: "unpushed" | "pushed" | "merged";
}

export class GitView extends ItemView {
  stack: string[] = [];
  head: Head = { oid: "", branch: "", upstream: "", ahead: 0, behind: 0 };
  files: File[] = []; branches: ReturnType<typeof parseBranches> = []; commits: ReturnType<typeof parseLog> = []; stash: ReturnType<typeof parseStash> = [];
  submodules: Submodule[] = []; remotes: ReturnType<typeof parseRemotes> = []; remoteBranches: ReturnType<typeof parseRefs> = []; tags: ReturnType<typeof parseRefs> = [];
  reflog: ReturnType<typeof parseReflog> = []; worktrees: ReturnType<typeof parseWorktrees> = [];
  ops: string[] = []; todo: Todo[] = []; gitDir = ""; unpushed = new Set<string>(); unmerged = new Set<string>(); raw = ""; stamp = 0;
  panel = "files"; sel: Record<string, number> = {}; inRemote: string = null; copied: string[] = []; collapsed = new Set<string>();
  filterView: string = null; filterText = ""; diffBase: string = null;
  busy: string = null; acts = 0; note: string = null; error: string = null; loading = false; again = false;
  subject: HTMLInputElement; body: HTMLTextAreaElement; listEls: Record<string, HTMLElement> = {}; rowEls: Record<string, HTMLElement[]> = {};
  headerEl: HTMLElement; bannersEl: HTMLElement; noteEl: HTMLElement; sectionsEl: HTMLElement; hintsEl: HTMLElement; writing: () => void;

  constructor(leaf: WorkspaceLeaf, public plugin: SmartGit) { super(leaf); }
  getViewType() { return VIEW_GIT; }
  getDisplayText() { return "Git"; }
  getIcon() { return "git-branch"; }

  get repo() { return this.stack[this.stack.length - 1] ?? null; }
  get tabs() { return this.plugin.settings.tabs; }
  viewOf(panel: string) { const v = this.tabs[panel] ?? panel; return v === "remotes" && this.inRemote ? "remote-branches" : v; }
  get view() { return this.viewOf(this.panel); }

  async onOpen() {
    const el = this.contentEl;
    el.empty(); el.addClass("smart-git");
    // herdr's own "blocked" colour (partly staged, a rebase under way), so the two panels match.
    try { const c = (JSON.parse(readFileSync(join(homedir(), ".config", "herdr-app", "settings.json"), "utf8")) as { colors?: { blocked?: string } }).colors?.blocked; if (c) el.setCssProps({ "--smart-git-blocked": c }); } catch { /* no herdr: the theme's orange */ }
    el.tabIndex = -1;
    this.headerEl = el.createDiv("smart-git-header");
    // The commit box: a subject line, and a description while writing.
    const box = el.createDiv("smart-git-commit");
    const line = box.createDiv("smart-git-commit-line");
    this.subject = line.createEl("input", { type: "text", placeholder: "Commit message" });
    const ok = line.createDiv({ cls: "clickable-icon", attr: { "aria-label": "Commit (enter)" } });
    setIcon(ok, "check");
    ok.onclick = () => this.act("Committing…", () => this.commit());
    this.body = box.createEl("textarea", { placeholder: "Description (ctrl-enter commits)" });
    this.body.rows = 3;
    const writing = () => box.toggleClass("is-writing", box.contains(document.activeElement) || Boolean(this.subject.value || this.body.value));
    box.addEventListener("focusin", writing); box.addEventListener("focusout", () => window.setTimeout(writing, 0)); this.subject.addEventListener("input", writing);
    this.writing = writing;
    for (const f of [this.subject, this.body] as HTMLElement[]) f.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey || f === this.subject)) { e.preventDefault(); this.act("Committing…", () => this.commit()); }
      else if (e.key === "Escape") { e.preventDefault(); el.focus(); }
    });
    this.bannersEl = el.createDiv("smart-git-banners");
    this.noteEl = el.createDiv("smart-git-note");
    this.sectionsEl = el.createDiv("smart-git-sections");
    this.hintsEl = el.createDiv("smart-git-hints");
    this.registerDomEvent(el, "keydown", (e) => {
      const t = e.target as HTMLElement;
      if (t.tagName === "INPUT" || t.tagName === "TEXTAREA") return;
      if (this.key(keyOf(e))) { e.preventDefault(); e.stopPropagation(); }
    });
    await this.locate();
  }

  // The vault's repository (the vault may be a folder inside one).
  async locate() {
    const base = this.plugin.basePath, root = await findRoot(base);
    this.stack = root ? [root] : [];
    this.clear();
    void this.refresh();
  }

  clear() {
    this.files = []; this.branches = []; this.commits = []; this.stash = []; this.submodules = []; this.remotes = []; this.remoteBranches = [];
    this.tags = []; this.reflog = []; this.worktrees = []; this.unpushed = new Set(); this.unmerged = new Set(); this.ops = []; this.todo = []; this.raw = ""; this.sel = {}; this.inRemote = null; this.diffBase = null;
    this.head = { oid: "", branch: "", upstream: "", ahead: 0, behind: 0 };
  }

  go(stack: string[]) { this.stack = stack; this.clear(); void this.refresh(); }

  async refresh() {
    const root = this.repo;
    if (!root) { this.error = "This vault isn't in a git repository"; return this.render(); }
    if (this.loading) { this.again = true; return; }
    this.loading = true; this.again = false;
    const soft = (p: Promise<string>) => p.catch(() => "");
    const subsShown = this.tabs.files === "submodules";
    try {
      const [status, branches, log, stash, subs, subConfig, worktrees, remotes, remoteBranches, tags, reflog, gitDir, unpushed, unmerged] = await Promise.all([
        git(root, ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all"]),
        git(root, ["for-each-ref", "--sort=-committerdate", `--format=${BRANCH_FORMAT}`, "refs/heads"]),
        soft(git(root, ["log", `--format=${LOG_FORMAT}`, "-n", "300", "HEAD"])),
        git(root, ["stash", "list", "--format=%gd%x1f%cr%x1f%gs"]),
        subsShown ? soft(git(root, ["submodule", "status", "--recursive"])) : null,
        subsShown ? soft(git(root, ["config", "-z", "--file", ".gitmodules", "--get-regexp", "^submodule\\."])) : null,
        soft(git(root, ["worktree", "list", "--porcelain"])),
        git(root, ["remote", "-v"]),
        git(root, ["for-each-ref", "--sort=-committerdate", `--format=${REF_FORMAT}`, "refs/remotes"]),
        git(root, ["for-each-ref", "--sort=-creatordate", `--format=${REF_FORMAT}`, "refs/tags"]),
        soft(git(root, ["reflog", `--format=${REFLOG_FORMAT}`, "-n", "300"])),
        git(root, ["rev-parse", "--absolute-git-dir"]),
        // Commits on no remote, and commits not yet in main or master (here or on a remote).
        soft(git(root, ["rev-list", "-n", "300", "HEAD", "--not", "--remotes"])),
        soft(git(root, ["rev-list", "-n", "300", "HEAD", "--not", ...["main", "master"].flatMap((b) => [`--glob=refs/heads/${b}`, `--glob=refs/remotes/*/${b}`])])),
      ]);
      if (root !== this.repo) return;
      this.gitDir = gitDir.trim();
      const ops = Object.keys(OPS).filter((f) => existsSync(join(this.gitDir, f)));
      const todoFile = join(this.gitDir, "rebase-merge", "git-rebase-todo"), todoText = existsSync(todoFile) ? readFileSync(todoFile, "utf8") : "";
      const raw = [status, branches, log, stash, subs, subConfig, worktrees, remotes, remoteBranches, tags, reflog, ops.join(), todoText].join("\0\x1e");
      if (raw === this.raw && !this.error) return;
      this.raw = raw; this.error = null;
      const s = parseStatus(status), before = this.files.filter((f) => f.conflict).length;
      this.head = s.head; this.files = s.files; this.branches = parseBranches(branches);
      this.commits = parseLog(log); this.stash = parseStash(stash); if (subs !== null) this.submodules = parseSubmodules(subs, subConfig);
      this.remotes = parseRemotes(remotes); this.remoteBranches = parseRefs(remoteBranches); this.tags = parseRefs(tags); this.reflog = parseReflog(reflog);
      this.worktrees = parseWorktrees(worktrees);
      // With no remote branches every commit is "unpushed", which says nothing: those stay unmarked.
      this.unpushed = new Set(this.remoteBranches.length ? unpushed.split("\n").filter(Boolean) : []);
      this.unmerged = new Set(unmerged.split("\n").filter(Boolean));
      this.ops = ops;
      this.todo = todoText.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
        .map((l) => { const m = /^(\S+)\s*(.*)$/.exec(l); return { action: m[1], rest: m[2] }; });
      let h = 0;
      for (let i = 0; i < status.length; i++) h = (h * 31 + status.charCodeAt(i)) | 0;
      this.stamp = h;
      // The last conflict resolved: ask what next, as lazygit does.
      const left = this.files.filter((f) => f.conflict).length, op = this.ops.find((o) => o !== "BISECT_LOG");
      if (before && !left && op) this.act("…", () => this.opMenu(op, "All conflicts resolved"));
    } catch (e) {
      if (root === this.repo) this.error = String((e as Error).message ?? e);
    } finally {
      this.loading = false;
      if (this.again) void this.refresh();
    }
    this.render();
    this.show(false);
  }

  // The rows of a list, as drawn and as acted on; `text` is what the filter matches.
  rows(view: string): RowData[] {
    const q = view === this.filterView ? this.filterText.toLowerCase() : "";
    const keep = (r: RowData) => !q || r.text.toLowerCase().includes(q);
    if (view === "worktrees") return this.worktrees.map((w) => ({ id: w.path, worktree: w, text: `${w.branch} ${w.path}` })).filter(keep);
    if (view === "submodules") return this.submodules.map((s) => ({ id: s.path, sub: s, text: `${s.name} ${s.path}` })).filter(keep);
    if (view === "branches") return this.branches.map((b) => ({ id: b.name, branch: b, text: b.name })).filter(keep);
    if (view === "remotes") return this.remotes.map((r) => ({ id: r.name, remote: r, text: `${r.name} ${r.url}` })).filter(keep);
    if (view === "remote-branches") return this.remoteBranches.filter((b) => b.name.startsWith(this.inRemote + "/")).map((b) => ({ id: b.name, rbranch: b, text: b.name })).filter(keep);
    if (view === "tags") return this.tags.map((t) => ({ id: t.name, tag: t, text: `${t.name} ${t.subject}` })).filter(keep);
    if (view === "reflog") return this.reflog.map((r) => ({ id: r.ref, reflog: r, text: `${r.short} ${r.subject}` })).filter(keep);
    if (view === "stash") return this.stash.map((s) => ({ id: s.ref, stash: s, text: s.subject })).filter(keep);
    if (view === "commits") {
      // A rebase's todo comes first, the last to be applied on top, as lazygit shows it.
      const todo = this.todo.map((t, n) => ({ id: `todo-${n}`, todo: t, n, text: t.rest })).reverse();
      return [...todo, ...this.commits.map((c) => ({ id: c.hash, commit: c, text: `${c.short} ${c.subject}`,
        tone: this.unpushed.has(c.hash) ? "unpushed" as const : this.unmerged.has(c.hash) ? "pushed" as const : "merged" as const }))].filter(keep);
    }
    return this.fileTree(q);
  }

  fileTree(q: string): RowData[] {
    const files = this.files.filter((f) => !q || f.path.toLowerCase().includes(q));
    if (!this.plugin.settings.tree) return files.map((f) => ({ id: f.untracked ? f.path + "?" : f.path, file: f, depth: 0, name: f.path, text: f.path }));
    // The tree: a folder row before its files, folders with a single child folder joined.
    type Node = { dirs: Map<string, Node>; files: File[] };
    const root: Node = { dirs: new Map(), files: [] };
    for (const f of files) {
      let node = root;
      for (const p of f.path.split("/").slice(0, -1)) { if (!node.dirs.has(p)) node.dirs.set(p, { dirs: new Map(), files: [] }); node = node.dirs.get(p); }
      node.files.push(f);
    }
    const out: RowData[] = [];
    const walk = (node: Node, prefix: string, depth: number) => {
      for (const [name, sub] of [...node.dirs].sort(([a], [b]) => a.localeCompare(b))) {
        let label = name, path = prefix + name, n = sub;
        while (n.dirs.size === 1 && !n.files.length) { const [[k, v]] = n.dirs; label += "/" + k; path += "/" + k; n = v; }
        out.push({ id: path + "/", dir: path, depth, name: label, files: files.filter((f) => f.path.startsWith(path + "/")), text: path });
        if (!this.collapsed.has(path)) walk(n, path + "/", depth + 1);
      }
      for (const f of node.files.sort((a, b) => a.path.localeCompare(b.path))) out.push({ id: f.untracked ? f.path + "?" : f.path, file: f, depth, name: f.path.slice(prefix.length), text: f.path });
    };
    walk(root, "", 0);
    return out;
  }

  current(view = this.view) {
    const rows = this.rows(view), i = Math.min(this.sel[view] ?? 0, rows.length - 1);
    return i < 0 ? null : rows[i];
  }

  // The commit or ref a row stands for, if any.
  refOf(row: RowData) {
    if (!row) return null;
    const todoHash = row.todo && /^[0-9a-f]{7,40}$/.test(row.todo.rest.split(" ")[0]) ? row.todo.rest.split(" ")[0] : null;
    return row.commit?.hash ?? row.reflog?.hash ?? row.branch?.name ?? row.rbranch?.name ?? row.tag?.name ?? todoHash;
  }

  // Tells the diff view what's selected; `open` opens it when it isn't.
  show(open: boolean) {
    const row = this.current() ?? ({} as RowData), root = this.repo;
    if (!root) return;
    const files = row.file ? [row.file] : row.files, ref = this.refOf(row);
    const short = (r: string) => /^[0-9a-f]{40}$/.test(r) ? r.slice(0, 7) : r;
    let s: Spec;
    if (row.file?.conflict) s = { kind: "conflict", path: row.file.path, whole: row.file.whole, title: `Conflicts in ${row.file.path}` };
    else if (files) s = { kind: "file", path: row.file?.path ?? row.dir, untracked: row.file?.untracked, staged: files.some((f) => f.staged), unstaged: files.some((f) => f.unstaged), title: row.file?.path ?? row.dir + "/",
      news: row.dir ? files.filter((f) => f.untracked).map((f) => f.path).slice(0, 50) : undefined };
    else if (this.diffBase && ref) s = { kind: "range", from: this.diffBase, to: ref, title: `${short(this.diffBase)} → ${short(ref)}` };
    else if (row.commit || row.reflog || (row.todo && ref)) {
      const c = row.commit ?? row.reflog ?? { short: short(ref), subject: row.todo.rest.split(" ").slice(1).join(" ") };
      s = { kind: "commit", hash: ref, title: `${c.short} ${c.subject}` };
    }
    else if (row.stash) s = { kind: "stash", ref: row.stash.ref, title: `${row.stash.ref}: ${row.stash.subject}` };
    else if (ref) s = { kind: "branch", name: ref, title: `Log of ${ref}` };
    else if (row.remote) s = { kind: "remote", name: row.remote.name, title: `Branches of ${row.remote.name}` };
    else if (row.worktree) s = { kind: "branch", name: row.worktree.head, title: `${row.worktree.branch || "(detached)"} at ${row.worktree.path}` };
    else if (row.sub && row.sub.state !== "-") s = { kind: "status", title: `${row.sub.path}: all branches`, root: join(root, row.sub.path) };
    else s = { kind: "status", title: "All branches" };
    this.plugin.show({ root, stamp: this.stamp, ...s }, open);
  }

  select(panel: string, index: number, open = false) {
    this.panel = panel;
    const view = this.view, rows = this.rows(view);
    this.sel[view] = Math.max(0, Math.min(index, rows.length - 1));
    const folded = this.plugin.settings.folded;
    if (folded.includes(panel)) { folded.remove(panel); void this.plugin.saveSettings(); this.render(); }
    this.paintSelection();
    this.show(open);
  }

  setTab(panel: string, tab: string) {
    if (tab !== "remotes") this.inRemote = null;
    this.tabs[panel] = tab; void this.plugin.saveSettings();
    if (tab === "submodules") { this.raw = ""; void this.refresh(); }
    this.render();
    this.select(panel, this.sel[this.viewOf(panel)] ?? 0);
  }

  // Runs one change, shows what failed, and reloads.
  act(label: string, work: () => unknown) {
    // An action only waiting on a dialog doesn't block: its dialog closes, as dismissed.
    if (!cancelAsks() && this.busy && this.busy !== "…") { new Notice(`Still ${this.busy}`); return; }
    const n = ++this.acts;
    this.busy = label; this.note = null; this.paintNote();
    void (async () => {
      try { await work(); }
      catch (e) { this.note = String((e as Error).message ?? e); }
      finally { if (this.acts === n) this.busy = null; this.raw = ""; await this.refresh(); this.paintNote(); this.plugin.reloadDiff(); }
    })();
  }

  w(args: string[], timeout = 30000) { return git(this.repo, args, { write: true, timeout }); }

  // Commands that talk to a remote can't prompt here: say how to get past a password.
  async remote(args: string[]) {
    try { await this.w(args, 300000); }
    catch (e) {
      const text = String((e as Error).message ?? e);
      if (/could not read|terminal prompts disabled|Permission denied|passphrase|Authentication failed|Host key/i.test(text))
        throw new Error(`git ${args[0]} needs a password or passphrase it can't ask for here. Load your key into ssh-agent or set up a credential helper, then try again.\n\n${text}`);
      throw e;
    }
  }

  // --- Files ---
  async toggleStage(row: RowData) {
    const files = row.file ? [row.file] : row.files, paths = files.map((f) => f.path);
    const conflicted = files.filter((f) => f.conflict && !f.whole).map((f) => f.path);
    if (conflicted.length) {
      const out = await git(this.repo, ["diff", "--check", "--", ...conflicted]).then(() => "", (e: Error) => e.message);
      if (/leftover conflict marker/.test(out) && !await confirm(this.app, "Conflict markers left", "Staging marks the file resolved with the markers still in it.", "Stage anyway", false)) return;
    }
    if (files.some((f) => f.unstaged)) return this.w(["add", "--", ...paths]);
    if (this.commits.length) return this.w(["restore", "--staged", "--", ...paths]);
    return this.w(["rm", "--cached", "-r", "-q", "--", ...paths]);
  }

  async discard(row: RowData, unstagedOnly: boolean) {
    const files = row.file ? [row.file] : row.files;
    const untracked = files.filter((f) => f.untracked).map((f) => f.path);
    const added = files.filter((f) => !f.untracked && f.x === "A").map((f) => f.path);
    const tracked = files.filter((f) => !f.untracked && f.x !== "A").map((f) => f.path);
    if (untracked.length) await this.w(["clean", "-f", "--", ...untracked]);
    if (unstagedOnly) { if (tracked.length || added.length) await this.w(["restore", "--worktree", "--", ...tracked, ...added]); return; }
    if (added.length) await this.w(["rm", "-f", "-q", "--", ...added]);
    if (tracked.length) await this.w(["restore", "--source=HEAD", "--staged", "--worktree", "--", ...tracked]);
  }

  // Commits with the box's subject and description; with nothing staged, everything (after asking).
  async commit(noVerify = false) {
    const subject = this.subject.value.trim(), body = this.body.value.trim();
    if (!subject) return this.subject.focus();
    if (!this.files.some((f) => f.staged)) {
      if (!this.files.length) throw new Error("Nothing to commit");
      if (!await confirm(this.app, "No files staged", "Stage all files and commit?", "Stage all and commit", false)) return;
      await this.w(["add", "-A"]);
    }
    await this.w(["commit", "-m", subject, ...(body ? ["-m", body] : []), ...(noVerify ? ["--no-verify"] : [])], 120000);
    this.subject.value = ""; this.body.value = ""; this.contentEl.focus(); this.writing();
  }

  // The file in Obsidian, when it's inside the vault.
  openNote(path: string) {
    const rel = relative(this.plugin.basePath, join(this.repo, path)).split("\\").join("/");
    const f = this.app.vault.getAbstractFileByPath(rel);
    if (!(f instanceof TFile)) throw new Error(`${path} isn't a note in this vault`);
    return this.app.workspace.getLeaf(false).openFile(f);
  }

  // --- Submodules ---
  // The repo a submodule is recorded in (its parent for a nested one); act on `sub.rel` there.
  subRepo(s: Submodule) { return s.parent ? join(this.repo, s.parent) : this.repo; }

  // Goes into a submodule, through every submodule it's nested in.
  enter(path: string) {
    const s = this.submodules.find((o) => o.path === path);
    if (s?.state === "-") throw new Error(`${path} isn't checked out yet: u updates it`);
    const chain = this.submodules.filter((o) => path.startsWith(o.path + "/")).sort((a, b) => a.path.length - b.path.length).map((o) => o.path);
    this.go([...this.stack, ...[...chain, path].map((p) => join(this.repo, p))]);
  }

  async resetSub(path: string) {
    if (!await confirm(this.app, `Reset submodule ${path}?`, "Its uncommitted changes are stashed (in the submodule), and it goes back to the commit this repo records.", "Reset submodule")) return;
    await git(join(this.repo, path), ["stash", "push", "--include-untracked", "-m", "smart-git: submodule reset"], { write: true });
    await this.w(["submodule", "update", "--init", "--force", "--recursive", "--", path], 300000);
  }

  // A conflicted file kept whole from one side. A side that deleted it is kept with `git rm`; a
  // submodule records that side's commit (checkout --ours/--theirs does nothing to one) and moves to it.
  async resolveFile(f: File) {
    const p = f.path, sub = join(this.repo, p);
    const what = async (sha: string) => !sha ? "deleted" : f.sub ? (await git(sub, ["log", "-1", "--format=%h %s", sha]).catch(() => sha.slice(0, 7))).trim() : null;
    const [ours, theirs] = await Promise.all([what(f.ours), what(f.theirs)]);
    const r = await ask(this.app, `Resolve ${p}`, [
      { key: "o", label: `Keep ours (the checked out side)${ours ? `: ${ours}` : ""}`, value: "ours" },
      { key: "t", label: `Keep theirs (the incoming side)${theirs ? `: ${theirs}` : ""}`, value: "theirs" },
      ...(f.sub ? [{ key: "c", label: "Keep the commit checked out in the submodule", value: "checked" }] : []),
    ], f.whole ? null : "Or pick conflict by conflict in the diff view.");
    if (!r) return;
    if (r === "checked") return this.w(["add", "--", p]);
    const sha = r === "ours" ? f.ours : f.theirs;
    if (!sha) return this.w(["rm", "-q", "--", p]);
    if (!f.sub) { await this.w(["checkout", `--${r}`, "--", p]); return this.w(["add", "--", p]); }
    await this.w(["update-index", "--cacheinfo", `160000,${sha},${p}`]);
    await this.w(["submodule", "update", "--", p], 300000);
  }

  // What to do with a merge, rebase, cherry-pick or revert in progress (`op`, its file in .git).
  async opMenu(op: string, title = OPS[op]) {
    const cmd = !op ? null : op.startsWith("rebase") ? "rebase" : op === "MERGE_HEAD" ? "merge" : op === "CHERRY_PICK_HEAD" ? "cherry-pick" : op === "REVERT_HEAD" ? "revert" : null;
    if (!cmd) throw new Error("Nothing in progress");
    const r = await ask(this.app, title, [
      { key: "c", label: "Continue", value: "--continue" },
      { key: "a", label: `Abort the ${cmd}`, value: "--abort", danger: true, hint: `Throws away the ${cmd} and every resolution so far.` },
      ...(cmd !== "merge" ? [{ key: "s", label: "Skip this commit", value: "--skip", danger: true }] : []),
    ], this.files.some((f) => f.conflict) ? "There are still conflicts." : null);
    if (!r) return;
    if (r === "--continue" && this.files.some((f) => f.unstaged && !f.untracked && !f.conflict)
      && await confirm(this.app, "Stage all changes first?", "Unstaged changes aren't part of what continuing commits.", "Stage all and continue", false))
      await this.w(["add", "-u"]);
    await git(this.repo, [cmd, r], { write: true, timeout: 120000, env: { GIT_EDITOR: "true" } });
  }

  // --- Remote ---
  async push(force = false) {
    let args = ["push", ...(force ? ["--force-with-lease"] : [])];
    if (!this.head.upstream) {
      const r = await input(this.app, "Push to (remote branch)", { value: `${this.remotes[0]?.name ?? "origin"} ${this.head.branch}` });
      if (!r?.text.trim()) return;
      args = ["push", "--set-upstream", ...r.text.trim().split(/\s+/)];
    }
    try { await this.remote(args); }
    catch (e) {
      if (force || !/rejected|non-fast-forward|fetch first/.test(String((e as Error).message))) throw e;
      if (await confirm(this.app, "Push rejected", "The remote has commits you don't. Force push with lease?", "Force push (--force-with-lease)")) await this.push(true);
    }
  }

  // --- History ---
  async newBranch(from: string, label = from) {
    const r = await input(this.app, `New branch from ${label}`, { placeholder: "Branch name" });
    if (r?.text.trim()) await this.w(["checkout", "-b", r.text.trim().replace(/\s+/g, "-"), from]);
  }

  async tagAt(ref: string, label: string) {
    const r = await input(this.app, `Tag ${label}`, { placeholder: "Tag name", description: "" });
    if (!r?.text.trim()) return;
    await this.w(["tag", ...(r.description.trim() ? ["-a", "-m", r.description.trim()] : []), r.text.trim(), ref]);
  }

  async resetTo(hash: string, short: string, subject: string) {
    const r = await ask(this.app, `Reset ${this.head.branch || "HEAD"} to ${short}`, [
      { key: "s", label: "Soft: keep changes staged", value: "--soft" },
      { key: "m", label: "Mixed: keep changes unstaged", value: "--mixed" },
      { key: "h", label: "Hard: discard all changes", value: "--hard", danger: true },
    ], subject);
    if (r === "--hard" && this.files.some((f) => !f.sub) && !await confirm(this.app, "Hard reset", "This discards all uncommitted changes (staged and unstaged), which can't be undone.", "Hard reset")) return;
    if (r) await this.w(["reset", r, "-q", hash]);
  }

  // History rewriting starts only from a quiet repo, on commits of the checked out branch.
  async rewrite(hash: string, change: ((t: Todo[]) => void) | null, opts?: { autosquash?: boolean }) {
    const op = this.ops.find((o) => o !== "BISECT_LOG");
    if (op) throw new Error(`Finish the ${OPS[op].toLowerCase()} first (m)`);
    await rebaseWith(this.repo, hash, change, opts);
  }
  static at(todo: Todo[], hash: string) { const t = todo.find((x) => x.rest.startsWith(hash)); if (!t) throw new Error("That commit isn't on the checked out branch"); return t; }

  // Rewrites the todo of the rebase in progress.
  editTodo(change: (t: Todo[]) => void) {
    const todo = this.todo.map((t) => ({ ...t }));
    change(todo);
    writeFileSync(join(this.gitDir, "rebase-merge", "git-rebase-todo"), todo.map((t) => `${t.action} ${t.rest}`.trim()).join("\n") + "\n");
  }

  async undo() {
    if (this.ops.some((o) => o.startsWith("rebase"))) throw new Error("A rebase is in progress: m aborts it");
    const log = parseReflog(await git(this.repo, ["reflog", `--format=${REFLOG_FORMAT}`, "-n", "100"]));
    if (log.length < 2) throw new Error("Nothing to undo");
    const m = /^checkout: moving from (\S+) to (\S+)$/.exec(log[0].subject);
    if (m) { if (await confirm(this.app, `Undo: check out ${m[1]} again?`, log[0].subject, "Check out", false)) await this.w(["checkout", m[1]]); return; }
    // A rebase is one step (its picks and fixups too): back to before it started.
    let to = 1;
    if (/^rebase/.test(log[0].subject)) { const start = log.findIndex((e) => /^rebase.*\(start\)/.test(e.subject)); if (start >= 0 && log[start + 1]) to = start + 1; }
    const what = to > 1 ? "the rebase" : `"${log[0].subject}"`;
    // --keep keeps uncommitted changes, and refuses if they'd be lost.
    if (await confirm(this.app, `Undo ${what}?`, `Moves ${this.head.branch || "HEAD"} back to ${log[to].short}: ${log[to].subject}. z again redoes it.`, "Undo"))
      await this.w(["reset", "--keep", "-q", log[to].hash]);
  }

  async paste() {
    if (!this.copied.length) throw new Error("Nothing copied: C copies a commit");
    if (!await confirm(this.app, `Cherry-pick ${this.copied.length} commit${this.copied.length > 1 ? "s" : ""}?`, "They're applied on top of the current branch as new commits.", "Cherry-pick", false)) return;
    // Oldest first, as they were made.
    const order = this.commits.map((c) => c.hash).concat(this.reflog.map((r) => r.hash));
    const picks = [...this.copied].sort((a, b) => order.indexOf(b) - order.indexOf(a));
    await this.w(["cherry-pick", ...picks], 120000);
    this.copied = [];
  }

  mergeInto(ref: string) {
    this.act(`Merging ${ref}…`, async () => {
      const r = await ask(this.app, `Merge ${ref} into ${this.head.branch}`, [
        { key: "m", label: "Merge (fast-forward when it can)", value: "merge" },
        { key: "n", label: "Merge commit, even when it could fast-forward (--no-ff)", value: "--no-ff" },
        { key: "f", label: "Fast-forward only (--ff-only)", value: "--ff-only" },
        { key: "s", label: "Squash, leave the changes staged", value: "--squash" },
      ], `${ref} itself doesn't change. Conflicts stop the merge for you to fix; m then continues or aborts it.`);
      if (r) await this.w(["merge", "--no-edit", ...(r === "merge" ? [] : [r]), ref], 120000);
    });
  }

  rebaseOnto(ref: string) {
    this.act(`Rebasing onto ${ref}…`, async () => {
      if (await confirm(this.app, `Rebase ${this.head.branch} onto ${ref}?`, `Your commits on ${this.head.branch} are replayed on top of ${ref}. Conflicts stop it; m then continues, skips or aborts.`, "Rebase", false))
        await git(this.repo, ["rebase", "--autostash", ref], { write: true, timeout: 120000 });
    });
  }

  // Every key, list first (lazygit's defaults). A labelled one is also in the right-click menu and ?.
  // Keys starting with "|" are separators.
  actions(view = this.view, row = this.current()): Record<string, Action> {
    const rows = this.rows(view), i = this.sel[view] ?? 0;
    const act = (label: string, work: () => unknown) => () => this.act(label, work);
    const changed = row?.file ? [row.file] : row?.files ?? [];
    const stages = changed.some((f) => f.unstaged), stagesAll = this.files.some((f) => f.unstaged);
    const ref = this.refOf(row), short = row?.commit?.short ?? row?.reflog?.short ?? ref;
    const remoteOf = (name: string) => [name.slice(0, name.indexOf("/")), name.slice(name.indexOf("/") + 1)];
    const copy: Action = ["Copy name", () => ref && navigator.clipboard.writeText(ref)];
    const diffAgainst: Action = ["Diff against this (W again to stop)", () => { if (ref) { this.diffBase = this.diffBase === ref ? null : ref; this.render(); this.show(true); } }];
    const mergeRebase: Record<string, Action> = { M: ["Merge into the current branch", () => ref && this.mergeInto(ref)], r: ["Rebase the current branch onto this", () => ref && this.rebaseOnto(ref)] };
    const setTodo = (action: string) => act("Updating rebase…", () => this.editTodo((t) => { t[row.n].action = action; }));
    const panelKeys: Record<string, Record<string, Action>> = {
      files: {
        space: [stages ? "Stage" : "Unstage", () => row && this.act(stages ? "Staging…" : "Unstaging…", () => this.toggleStage(row))],
        enter: [row?.file?.whole ? "Resolve conflict…" : row?.file?.sub ? "Open submodule" : row?.dir ? "Fold folder" : "View diff (stage lines)", () => {
          if (row?.file?.whole) this.act("Resolving…", () => this.resolveFile(row.file));
          else if (row?.dir) { if (!this.collapsed.delete(row.dir)) this.collapsed.add(row.dir); this.render(); }
          else if (row?.file?.sub) this.act("Opening…", () => this.enter(row.file.path));
          else void this.plugin.focusDiff();
        }],
        a: [stagesAll ? "Stage all" : "Unstage all", act(stagesAll ? "Staging all…" : "Unstaging all…", () => stagesAll ? this.w(["add", "-A"]) : this.w(["reset", "-q"]))],
        "|1": null,
        c: ["Write commit message", () => this.subject.focus()],
        w: ["Commit without hooks", act("Committing…", () => this.commit(true))],
        A: ["Amend last commit with staged changes", act("Amending…", async () => {
          if (await confirm(this.app, "Amend the last commit?", this.commits[0]?.subject ?? "", "Amend", false)) await this.w(["commit", "--amend", "--no-edit", "--no-verify"]);
        })],
        "|2": null,
        d: [row?.file?.sub ? "Reset submodule" : "Discard…", () => row && this.act("Discarding…", async () => {
          if (row.file?.sub) return this.resetSub(row.file.path);
          const files = row.file ? [row.file] : row.files, items = [{ key: "x", label: "Discard all changes", value: "all", danger: true }];
          if (files.some((f) => f.staged) && files.some((f) => f.unstaged && !f.untracked)) items.push({ key: "u", label: "Discard unstaged changes", value: "unstaged", danger: true });
          const r = await ask(this.app, `Discard ${row.file?.path ?? row.dir + "/"}`, items);
          if (r) await this.discard(row, r === "unstaged");
        })],
        D: ["Reset…", act("Resetting…", async () => {
          const up = this.head.upstream;
          const r = await ask(this.app, "Reset", [
            { key: "x", label: "Nuke working tree (reset --hard, clean -fd)", value: "nuke", danger: true },
            { key: "u", label: "Discard unstaged changes", value: "unstaged", danger: true },
            { key: "c", label: "Discard untracked files", value: "untracked", danger: true },
            { key: "S", label: "Unstage everything", value: "unstage" },
            ...(up ? [{ key: "h", label: `Hard reset to ${up}`, value: "--hard", danger: true }] : []),
          ]);
          if ((r === "nuke" || r === "--hard") && !await confirm(this.app, "Are you sure?", "This discards uncommitted changes, which can't be undone.", r === "nuke" ? "Nuke working tree" : "Hard reset")) return;
          if (r === "nuke") { await this.w(["reset", "--hard", "-q"]); await this.w(["clean", "-fd"]); }
          else if (r === "unstaged") await this.w(["checkout", "--", "."]);
          else if (r === "untracked") await this.w(["clean", "-fd"]);
          else if (r === "unstage") await this.w(["reset", "-q"]);
          else if (r) await this.w(["reset", r, "-q", up]);
        })],
        ...(row?.file?.conflict ? { M: ["Resolve conflict…", act("Resolving…", () => this.resolveFile(row.file))] as Action } : {}),
        "|3": null,
        s: ["Stash all changes…", act("Stashing…", async () => {
          const r = await input(this.app, "Stash all changes", { placeholder: "Stash message (optional)" });
          if (r) await this.w(["stash", "push", "--include-untracked", ...(r.text.trim() ? ["-m", r.text.trim()] : [])]);
        })],
        S: ["Stash staged changes…", act("Stashing…", async () => {
          const r = await input(this.app, "Stash staged changes", { placeholder: "Stash message (optional)" });
          if (r) await this.w(["stash", "push", "--staged", ...(r.text.trim() ? ["-m", r.text.trim()] : [])]);
        })],
        "|4": null,
        ...(row?.file && !row.file.sub ? { e: ["Open the note", act("Opening…", () => this.openNote(row.file.path))] as Action } : {}),
        i: ["Add to .gitignore", () => row && this.act("Ignoring…", async () => {
          const path = "/" + (row.file?.path ?? row.dir + "/");
          const where = await ask(this.app, `Ignore ${path}`, [{ key: "i", label: "Add to .gitignore", value: join(this.repo, ".gitignore") }, { key: "e", label: "Add to .git/info/exclude", value: join(this.gitDir, "info", "exclude") }]);
          if (where) appendFileSync(where, path + "\n");
        })],
        "`": [this.plugin.settings.tree ? "Show as a flat list" : "Show as a tree", () => { this.plugin.settings.tree = !this.plugin.settings.tree; void this.plugin.saveSettings(); this.render(); this.select("files", 0); }],
      },
      worktrees: {
        enter: ["Switch to this worktree", () => row && this.go([row.id])],
        space: () => row && this.go([row.id]),
        "|11": null,
        n: ["New worktree", act("Creating worktree…", async () => {
          const r = await input(this.app, "New worktree", { placeholder: "Branch (an existing one, or a new one from HEAD)" });
          const b = r?.text.trim();
          if (!b) return;
          const main = this.worktrees[0]?.path ?? this.repo;
          const p = await input(this.app, "Worktree folder", { value: `${main}-${b.replace(/\//g, "-")}` });
          if (!p?.text.trim()) return;
          await this.w(["worktree", "add", ...(this.branches.some((x) => x.name === b) ? [p.text.trim(), b] : ["-b", b, p.text.trim()])]);
        })],
        d: ["Remove worktree", () => row && this.act("Removing worktree…", async () => {
          if (row.id === this.worktrees[0]?.path) throw new Error("That's the main worktree");
          if (!await confirm(this.app, `Remove worktree ${row.id}?`, row.worktree.branch, "Remove")) return;
          try { await this.w(["worktree", "remove", row.id]); }
          catch (e) {
            if (!/modified or untracked|locked/.test(String((e as Error).message))) throw e;
            if (await confirm(this.app, "It has uncommitted changes", String((e as Error).message), "Remove anyway (--force)")) await this.w(["worktree", "remove", "--force", row.id]);
          }
        })],
        y: ["Copy path", () => row && navigator.clipboard.writeText(row.id)],
      },
      submodules: {
        enter: ["Open submodule", () => row && this.act("Opening…", () => this.enter(row.id))],
        u: ["Update (check out the recorded commit)", () => row && this.act("Updating…", () => git(this.subRepo(row.sub), ["submodule", "update", "--init", "--recursive", "--", row.sub.rel], { write: true, timeout: 300000 }))],
        i: ["Init", () => row && this.act("Initializing…", () => git(this.subRepo(row.sub), ["submodule", "init", "--", row.sub.rel], { write: true }))],
        b: ["All submodules…", act("Updating submodules…", async () => {
          const r = await ask(this.app, "All submodules", [
            { key: "i", label: "Init all", value: ["submodule", "init"] },
            { key: "u", label: "Update all (recursively)", value: ["submodule", "update", "--init", "--recursive"] },
            { key: "s", label: "Sync URLs (recursively)", value: ["submodule", "sync", "--recursive"] },
          ]);
          if (r) await this.remote(r);
        })],
        "|13": null,
        n: ["Add submodule", act("Adding submodule…", async () => {
          const u = await input(this.app, "Add submodule", { placeholder: "Repository URL" });
          if (!u?.text.trim()) return;
          const p = await input(this.app, "Submodule path", { value: u.text.trim().replace(/\/$/, "").split(/[/:]/).pop().replace(/\.git$/, "") });
          if (p?.text.trim()) await this.remote(["submodule", "add", "--", u.text.trim(), p.text.trim()]);
        })],
        e: ["Edit URL", () => row && this.act("Updating URL…", async () => {
          const r = await input(this.app, `URL of ${row.sub.rel}`, { value: row.sub.url });
          if (!r?.text.trim() || r.text.trim() === row.sub.url) return;
          const repo = this.subRepo(row.sub);
          await git(repo, ["config", "--file", ".gitmodules", `submodule.${row.sub.name}.url`, r.text.trim()], { write: true });
          await git(repo, ["submodule", "sync", "--", row.sub.rel], { write: true });
        })],
        y: ["Copy path", () => row && navigator.clipboard.writeText(row.id)],
      },
      branches: {
        space: ["Check out", () => row && !row.branch.current && this.act(`Checking out ${row.id}…`, () => this.w(["checkout", row.id]))],
        enter: ["View log", () => this.plugin.focusDiff()],
        c: ["Check out by name", act("Checking out…", async () => {
          const r = await input(this.app, "Check out", { placeholder: "Branch, tag or commit" });
          if (r?.text.trim()) await this.w(["checkout", r.text.trim()]);
        })],
        "-": ["Check out previous", act("Checking out previous…", () => this.w(["checkout", "-"]))],
        "|16": null,
        n: ["New branch from here", act("Creating branch…", () => this.newBranch(row?.branch.name ?? "HEAD"))],
        d: ["Delete", () => row && !row.branch.current && this.act(`Deleting ${row.id}…`, async () => {
          if (!await confirm(this.app, `Delete branch ${row.id}?`, row.branch.subject, "Delete")) return;
          try { await this.w(["branch", "-d", row.id]); }
          catch (e) {
            if (!/not fully merged/.test(String((e as Error).message))) throw e;
            if (await confirm(this.app, `${row.id} is not fully merged`, "Its commits are on no other branch. Delete anyway?", "Force delete (-D)")) await this.w(["branch", "-D", row.id]);
          }
        })],
        R: ["Rename", () => row && this.act("Renaming…", async () => {
          const r = await input(this.app, `Rename ${row.id}`, { value: row.id });
          if (r?.text.trim() && r.text.trim() !== row.id) await this.w(["branch", "-m", row.id, r.text.trim().replace(/\s+/g, "-")]);
        })],
        "|17": null,
        ...(row?.branch?.current ? {} : mergeRebase),
        "|18": null,
        u: ["Set upstream…", () => row && this.act("Setting upstream…", async () => {
          const t = await input(this.app, `Upstream of ${row.id}`, { value: row.branch.upstream || `${this.remotes[0]?.name ?? "origin"}/${row.id}` });
          if (t?.text.trim()) await this.w(["branch", "--set-upstream-to", t.text.trim(), row.id]);
        })],
        f: ["Fast-forward from upstream", () => row && this.act(`Fast-forwarding ${row.id}…`, async () => {
          const up = row.branch.upstream;
          if (!up) throw new Error(`${row.id} has no upstream (u sets one)`);
          if (row.branch.current) return this.remote(["pull", "--ff-only"]);
          const [remote, branch] = remoteOf(up);
          await this.remote(["fetch", remote, `${branch}:${row.id}`]);
        })],
        "|19": null,
        y: copy,
        W: diffAgainst,
      },
      remotes: {
        enter: ["Show its branches", () => { if (row) { this.inRemote = row.id; this.render(); this.select("branches", 0); } }],
        f: ["Fetch", () => row && this.act(`Fetching ${row.id}…`, () => this.remote(["fetch", row.id]))],
        "|20": null,
        n: ["Add remote", act("Adding remote…", async () => {
          const n = await input(this.app, "New remote", { placeholder: "Name", value: this.remotes.length ? "" : "origin" });
          if (!n?.text.trim()) return;
          const u = await input(this.app, `URL of ${n.text.trim()}`, { placeholder: "URL" });
          if (!u?.text.trim()) return;
          await this.w(["remote", "add", n.text.trim(), u.text.trim()]);
          await this.remote(["fetch", n.text.trim()]);
        })],
        e: ["Edit URL", () => row && this.act("Updating URL…", async () => {
          const r = await input(this.app, `URL of ${row.id}`, { value: row.remote.url });
          if (r?.text.trim() && r.text.trim() !== row.remote.url) await this.w(["remote", "set-url", row.id, r.text.trim()]);
        })],
        d: ["Remove", () => row && this.act("Removing remote…", async () => {
          if (await confirm(this.app, `Remove remote ${row.id}?`, row.remote.url, "Remove")) await this.w(["remote", "remove", row.id]);
        })],
      },
      "remote-branches": {
        esc: () => { this.inRemote = null; this.render(); this.select("branches", 0); },
        space: ["Check out", () => row && this.act(`Checking out ${row.id}…`, async () => {
          const local = remoteOf(row.id)[1];
          await this.w(this.branches.some((b) => b.name === local) ? ["checkout", local] : ["checkout", "-b", local, "--track", row.id]);
        })],
        enter: ["View log", () => this.plugin.focusDiff()],
        "|21": null,
        n: ["New branch from here", act("Creating branch…", () => this.newBranch(row?.id ?? "HEAD"))],
        ...mergeRebase,
        u: ["Set as upstream of the current branch", () => row && this.act("Setting upstream…", () => this.w(["branch", "--set-upstream-to", row.id]))],
        d: ["Delete on the remote", () => row && this.act(`Deleting ${row.id}…`, async () => {
          const [remote, branch] = remoteOf(row.id);
          if (await confirm(this.app, `Delete ${branch} on ${remote}?`, row.rbranch.subject, "Delete remote branch")) await this.remote(["push", remote, "--delete", branch]);
        })],
        y: copy,
        W: diffAgainst,
      },
      tags: {
        space: ["Check out", () => row && this.act(`Checking out ${row.id}…`, async () => {
          if (await confirm(this.app, `Check out ${row.id}?`, "You'll be on a detached HEAD.", "Check out", false)) await this.w(["checkout", "--detach", row.id]);
        })],
        enter: ["View log", () => this.plugin.focusDiff()],
        "|25": null,
        n: ["New tag at HEAD", act("Tagging…", () => this.tagAt("HEAD", "HEAD"))],
        d: ["Delete", () => row && this.act(`Deleting ${row.id}…`, async () => {
          const r = await ask(this.app, `Delete tag ${row.id}`, [
            { key: "l", label: "Delete locally", value: "local", danger: true },
            ...this.remotes.map((rm, n) => ({ key: String(n + 1), label: `Delete locally and on ${rm.name}`, value: rm.name, danger: true })),
          ]);
          if (!r) return;
          if (r !== "local") await this.remote(["push", r, "--delete", `refs/tags/${row.id}`]);
          await this.w(["tag", "-d", row.id]);
        })],
        P: ["Push tag", () => row && this.act(`Pushing ${row.id}…`, async () => {
          const r = this.remotes.length < 2 ? this.remotes[0]?.name
            : await ask(this.app, `Push ${row.id} to`, this.remotes.map((rm, n) => ({ key: String(n + 1), label: rm.name, value: rm.name })));
          if (r) await this.remote(["push", r, `refs/tags/${row.id}`]);
        })],
        y: copy,
        W: diffAgainst,
      },
      commits: row?.todo ? {
        // A rebase in progress: change what's still to come.
        enter: ["View commit", () => this.plugin.focusDiff()],
        "|29": null,
        p: ["Pick", setTodo("pick")],
        s: ["Squash into the one below", setTodo("squash")],
        f: ["Fixup into the one below", setTodo("fixup")],
        e: ["Edit (stop there)", setTodo("edit")],
        d: ["Drop", act("Dropping…", () => this.editTodo((t) => t.splice(row.n, 1)))],
        // The list shows the todo upside down: down is earlier in it.
        "ctrl-j": ["Move down", () => row.n > 0 && this.act("Moving…", () => { this.editTodo((t) => { [t[row.n - 1], t[row.n]] = [t[row.n], t[row.n - 1]]; }); this.sel.commits = i + 1; })],
        "ctrl-k": ["Move up", () => row.n < this.todo.length - 1 && this.act("Moving…", () => { this.editTodo((t) => { [t[row.n + 1], t[row.n]] = [t[row.n], t[row.n + 1]]; }); this.sel.commits = i - 1; })],
      } : {
        enter: ["View commit (select lines to move)", () => this.plugin.focusDiff()],
        space: ["Check out", () => row && this.act(`Checking out ${short}…`, async () => {
          if (await confirm(this.app, `Check out ${short}?`, "You'll be on a detached HEAD.", "Check out", false)) await this.w(["checkout", "--detach", row.id]);
        })],
        g: ["Reset to this commit…", () => row && this.act("Resetting…", () => this.resetTo(row.id, short, row.commit.subject))],
        "|30": null,
        r: ["Reword", () => row && this.act("Rewording…", async () => {
          const body = (await git(this.repo, ["log", "-1", "--format=%b", row.id])).trim();
          const m = await input(this.app, `Reword ${short}`, { value: row.commit.subject, description: body });
          if (!m?.text.trim()) return;
          const text = m.text.trim() + (m.description.trim() ? "\n\n" + m.description.trim() : "") + "\n";
          if (row.id === this.head.oid) return git(this.repo, ["commit", "--amend", "--only", "--no-verify", "-F", "-"], { write: true, input: text });
          const file = join(this.gitDir, "smart-git-msg");
          writeFileSync(file, text);
          await this.rewrite(row.id, (t) => t.splice(1, 0, { action: "exec", rest: `git commit --amend --only --no-verify -F '${file.replace(/'/g, "'\\''")}'` }));
        })],
        s: ["Squash into the one below", () => row?.commit && this.act("Squashing…", async () => {
          if (await confirm(this.app, `Squash ${short} into the commit below?`, row.commit.subject, "Squash")) await this.rewrite(`${row.id}^`, (t) => { GitView.at(t, row.id).action = "squash"; });
        })],
        f: ["Fixup into the one below", () => row?.commit && this.act("Fixing up…", async () => {
          if (await confirm(this.app, `Fixup ${short} into the commit below?`, `${row.commit.subject}\n\nIts message is discarded.`, "Fixup")) await this.rewrite(`${row.id}^`, (t) => { GitView.at(t, row.id).action = "fixup"; });
        })],
        d: ["Drop", () => row?.commit && this.act("Dropping…", async () => {
          if (await confirm(this.app, `Drop ${short}?`, row.commit.subject, "Drop commit")) await this.rewrite(row.id, (t) => { t[0].action = "drop"; });
        })],
        e: ["Edit (stop at it)", () => row?.commit && this.act("Starting rebase…", () => this.rewrite(row.id, (t) => { t[0].action = "edit"; }))],
        "|32": null,
        "ctrl-j": ["Move down", () => row?.commit && this.act("Moving…", async () => {
          await this.rewrite(`${row.id}^`, (t) => { if (t.length < 2) throw new Error("Nothing below to move past"); [t[0], t[1]] = [t[1], t[0]]; });
          this.sel.commits = i + 1;
        })],
        "ctrl-k": ["Move up", () => row?.commit && this.act("Moving…", async () => {
          await this.rewrite(row.id, (t) => { if (t.length < 2) throw new Error("Already the newest"); [t[0], t[1]] = [t[1], t[0]]; });
          this.sel.commits = Math.max(0, i - 1);
        })],
        "|33": null,
        A: ["Amend with staged changes", () => row?.commit && this.act("Amending…", async () => {
          if (!this.files.some((f) => f.staged)) throw new Error("Stage the changes to amend with first");
          if (row.id === this.head.oid) return this.w(["commit", "--amend", "--no-edit", "--no-verify"]);
          if (!await confirm(this.app, `Amend ${short} with the staged changes?`, row.commit.subject, "Amend", false)) return;
          await this.w(["commit", "--no-verify", `--fixup=${row.id}`]);
          await this.rewrite(row.id, null, { autosquash: true });
        })],
        F: ["Create fixup commit", () => row && this.act("Committing…", () => this.w(["commit", "--no-verify", `--fixup=${row.id}`]))],
        S: ["Squash fixups onto this", () => row?.commit && this.act("Squashing…", () => this.rewrite(row.id, null, { autosquash: true }))],
        t: ["Revert", () => row && this.act("Reverting…", async () => {
          if (await confirm(this.app, `Revert ${short}?`, `${row.commit.subject}\n\nAdds a new commit that undoes it.`, "Revert", false)) await this.w(["revert", "--no-edit", row.id], 120000);
        })],
        "|35": null,
        C: ["Copy for cherry-pick", () => row && this.toggleCopy(row.id)],
        V: ["Paste (cherry-pick) copied commits", act("Cherry-picking…", () => this.paste())],
        "|36": null,
        n: ["New branch from here", () => row && this.act("Creating branch…", () => this.newBranch(row.id, short))],
        T: ["Tag", () => row && this.act("Tagging…", () => this.tagAt(row.id, short))],
        y: ["Copy hash", () => row && navigator.clipboard.writeText(row.id)],
        W: diffAgainst,
      },
      reflog: {
        enter: ["View commit", () => this.plugin.focusDiff()],
        space: ["Check out", () => row && this.act(`Checking out ${short}…`, () => this.w(["checkout", "--detach", row.reflog.hash]))],
        g: ["Reset to this…", () => row && this.act("Resetting…", () => this.resetTo(row.reflog.hash, short, row.reflog.subject))],
        "|40": null,
        C: ["Copy for cherry-pick", () => row && this.toggleCopy(row.reflog.hash)],
        V: ["Paste (cherry-pick) copied commits", act("Cherry-picking…", () => this.paste())],
        n: ["New branch from here", () => row && this.act("Creating branch…", () => this.newBranch(row.reflog.hash, short))],
        y: ["Copy hash", () => row && navigator.clipboard.writeText(row.reflog.hash)],
      },
      stash: {
        space: ["Apply", () => row && this.act("Applying…", () => this.w(["stash", "apply", row.id]))],
        g: ["Pop", () => row && this.act("Popping…", () => this.w(["stash", "pop", row.id]))],
        d: ["Drop", () => row && this.act("Dropping…", async () => {
          if (await confirm(this.app, `Drop ${row.id}?`, row.stash.subject, "Drop")) await this.w(["stash", "drop", row.id]);
        })],
        n: ["New branch from it", () => row && this.act("Creating branch…", async () => {
          const r = await input(this.app, `New branch from ${row.id}`, { placeholder: "Branch name" });
          if (r?.text.trim()) await this.w(["stash", "branch", r.text.trim(), row.id]);
        })],
        R: ["Rename", () => row && this.act("Renaming…", async () => {
          const r = await input(this.app, `Rename ${row.id}`, { value: row.stash.subject });
          if (!r?.text.trim()) return;
          const hash = (await git(this.repo, ["rev-parse", row.id])).trim();
          await this.w(["stash", "drop", row.id]);
          await this.w(["stash", "store", "-m", r.text.trim(), hash]);
        })],
      },
    };
    const op = this.ops.find((o) => o !== "BISECT_LOG");
    const global: Record<string, Action> = {
      "|g": null,
      p: ["Pull", () => this.run("pull")],
      P: ["Push", () => this.run("push")],
      ...(view === "files" ? { f: ["Fetch", () => this.run("fetch")] as Action } : {}),
      ...(op ? { m: [`${OPS[op]}: continue / abort…`, act("…", () => this.opMenu(op))] as Action } : {}),
      z: ["Undo (from the reflog)", () => this.run("undo")],
      R: () => this.run("refresh"),
      "/": ["Filter the list", () => this.startFilter()],
      "?": ["All keys", () => this.help()],
      // Moving and switching lists.
      j: () => this.select(this.panel, i + 1), down: () => this.select(this.panel, i + 1),
      k: () => this.select(this.panel, i - 1), up: () => this.select(this.panel, i - 1),
      g: () => this.select(this.panel, 0), G: () => this.select(this.panel, rows.length - 1),
      h: () => this.select(PANELS[(PANELS.findIndex((p) => p.id === this.panel) + PANELS.length - 1) % PANELS.length].id, 0),
      l: () => this.select(PANELS[(PANELS.findIndex((p) => p.id === this.panel) + 1) % PANELS.length].id, 0),
      "[": () => this.cycleTab(-1), "]": () => this.cycleTab(1),
      ...Object.fromEntries(PANELS.map((p, n) => [String(n + 1), () => this.select(p.id, this.sel[this.viewOf(p.id)] ?? 0)])),
      // Out of a submodule.
      esc: () => {
        if (this.filterView) this.stopFilter();
        else if (this.diffBase) { this.diffBase = null; this.render(); this.show(false); }
        else if (this.copied.length) { this.copied = []; this.render(); }
        else if (this.stack.length > 1) this.go(this.stack.slice(0, -1));
      },
    };
    const own = panelKeys[view] ?? {};
    // A list's own key wins over the global one (g in commits resets, elsewhere goes to the top);
    // its keys come first, so menus and hints stop at "|g".
    return { ...own, ...Object.fromEntries(Object.entries(global).filter(([k]) => !(k in own))) };
  }

  // The panel's own commands, whatever list has the keyboard (the header's buttons, the command palette).
  run(name: string) {
    if (name === "pull") this.act("Pulling…", () => this.remote(["pull", "--no-edit", ...(this.plugin.settings.rebasePull ? ["--rebase", "--autostash"] : [])]));
    else if (name === "push") this.act("Pushing…", () => this.push());
    else if (name === "sync") this.act("Syncing…", async () => {
      await this.remote(["pull", "--no-edit", ...(this.plugin.settings.rebasePull ? ["--rebase", "--autostash"] : [])]);
      await this.push();
    });
    else if (name === "fetch") this.act("Fetching…", () => this.remote(["fetch", "--all", "--prune"]));
    else if (name === "undo") this.act("Undoing…", () => this.undo());
    else if (name === "refresh") { this.raw = ""; void this.refresh(); }
  }

  key(k: string) {
    const a = this.actions()[k];
    if (!a) return false;
    if (typeof a === "function") a(); else a[1]();
    return true;
  }

  toggleCopy(hash: string) {
    this.copied = this.copied.includes(hash) ? this.copied.filter((h) => h !== hash) : [...this.copied, hash];
    this.render();
  }

  cycleTab(d: number) {
    const p = PANELS.find((x) => x.id === this.panel), n = p.tabs.findIndex(([t]) => t === this.tabs[p.id]);
    this.setTab(p.id, p.tabs[(Math.max(0, n) + d + p.tabs.length) % p.tabs.length][0]);
  }

  startFilter() {
    this.filterView = this.view; this.filterText = ""; this.render();
    this.sectionsEl.querySelector<HTMLInputElement>(".smart-git-filter")?.focus();
  }
  stopFilter() { this.filterView = null; this.filterText = ""; this.render(); this.contentEl.focus(); }

  // The labelled actions as a menu, separators where the table has them.
  menu(e: MouseEvent, view: string, row: RowData) {
    const m = new Menu();
    let sep = false;
    for (const [k, a] of Object.entries(this.actions(view, row))) {
      if (k === "|g") break;
      if (k.startsWith("|")) { sep = true; continue; }
      if (!Array.isArray(a)) continue;
      if (sep) { m.addSeparator(); sep = false; }
      m.addItem((it) => it.setTitle(`${a[0]}`).setSection(k).onClick(() => a[1]()));
    }
    m.showAtMouseEvent(e);
  }

  help() {
    const acts = Object.entries(this.actions()).filter(([, a]) => Array.isArray(a)) as [string, [string, () => unknown]][];
    const modal = new Modal(this.app);
    modal.setTitle(`Keys: ${this.view}`);
    const list = modal.contentEl.createDiv("smart-git-help");
    for (const [k, [label, run]] of acts) {
      const b = list.createEl("button", { cls: "smart-git-choice" });
      b.createSpan({ text: k, cls: "smart-git-key" }); b.createSpan({ text: label });
      b.onclick = () => { modal.close(); run(); };
    }
    list.createEl("p", { cls: "smart-git-detail", text: "Also: j/k move, h/l or 1–4 change list, [ ] change tab, shift-r refresh, esc leaves a submodule." });
    modal.open();
  }

  // --- Drawing ---
  // Built from Obsidian's own pieces (the file explorer's nav header, tree items and flair),
  // so the theme styles them.
  render() {
    if (!this.headerEl) return;
    this.renderHeader();
    this.renderBanners();
    this.paintNote();
    const el = this.sectionsEl;
    el.empty(); this.listEls = {}; this.rowEls = {};
    if (!this.repo) {
      const p = el.createDiv("pane-empty");
      p.createDiv({ text: this.error ?? "No repository" });
      const b = p.createEl("button", { text: "Initialize a repository here" });
      b.onclick = () => this.act("Initializing…", async () => { await git(this.plugin.basePath, ["init"], { write: true }); await this.locate(); });
      return;
    }
    PANELS.forEach((p, n) => this.renderSection(p, n));
    this.paintSelection();
  }

  renderHeader() {
    const h = this.headerEl;
    h.empty();
    const crumbs = h.createDiv("smart-git-crumbs");
    this.stack.forEach((root, n) => {
      if (n) crumbs.createSpan({ text: "/", cls: "smart-git-faint" });
      const name = n ? relative(this.stack[n - 1], root) : root.split(/[\\/]/).pop();
      const c = crumbs.createSpan({ text: name, cls: "smart-git-crumb" + (n === this.stack.length - 1 ? " is-current" : "") });
      if (n < this.stack.length - 1) { c.onclick = () => this.go(this.stack.slice(0, n + 1)); c.setAttr("aria-label", "Back to this repository (esc)"); }
    });
    // The branch: its menu has the remote commands; the counts push and pull.
    const hd = this.head, branch = h.createDiv("smart-git-branch");
    const chip = branch.createSpan({ cls: "smart-git-chip", attr: { "aria-label": "Fetch, pull, push" } });
    setIcon(chip.createSpan("smart-git-branch-icon"), "git-branch");
    chip.createSpan({ text: hd.branch === "(detached)" ? hd.oid.slice(0, 7) : hd.branch || "…" });
    chip.onclick = () => {
      const m = new Menu(), at = chip.getBoundingClientRect();
      for (const [name, title, icon] of [["fetch", "Fetch", "download"], ["pull", "Pull", "arrow-down-to-line"], ["push", "Push", "arrow-up-from-line"], ["refresh", "Refresh", "refresh-cw"]])
        m.addItem((it) => it.setTitle(title).setIcon(icon).onClick(() => this.run(name)));
      m.showAtPosition({ x: at.left, y: at.bottom });
    };
    const syncing = Boolean(this.busy) && ["Pulling…", "Pushing…", "Fetching…", "Syncing…"].includes(this.busy);
    const ahead = hd.upstream ? hd.ahead : (hd.branch && hd.branch !== "(detached)" && this.remotes.length ? this.unpushed.size : 0);
    const behind = hd.behind || 0;
    if (syncing || ahead > 0 || behind > 0) {
      const tip = syncing ? this.busy : behind && ahead ? `Sync: pull ${behind}, push ${ahead}` : behind ? `Pull ${behind} commit${behind > 1 ? "s" : ""} (p)` : `Push ${ahead} commit${ahead > 1 ? "s" : ""} (P)`;
      const btn = branch.createSpan({ cls: "smart-git-chip smart-git-sync" + (syncing ? " is-syncing" : ""), attr: { "aria-label": tip } });
      if (syncing) {
        setIcon(btn.createSpan("smart-git-sync-spin"), "refresh-cw");
      } else {
        if (behind > 0) btn.createSpan({ text: `↓${behind}`, cls: "smart-git-behind" });
        if (ahead > 0) btn.createSpan({ text: `↑${ahead}`, cls: "smart-git-ahead" });
        btn.onclick = () => this.run(behind > 0 && ahead > 0 ? "sync" : behind > 0 ? "pull" : "push");
      }
    }
  }

  // What the repo is in the middle of, and the modes that change what lists show; a click does what the hint says.
  renderBanners() {
    const el = this.bannersEl;
    el.empty();
    const conflicts = this.files.filter((f) => f.conflict).length;
    const banner = (text: string, hint: string, cls: string, click: () => void) => {
      const b = el.createDiv("smart-git-banner " + cls);
      b.createSpan({ text, cls: "smart-git-banner-text" }); b.createSpan({ text: hint, cls: "smart-git-faint" });
      b.onclick = click;
    };
    for (const op of new Set(this.ops)) {
      if (op === "BISECT_LOG") banner("Bisecting", "", "is-amber", () => {});
      else banner(OPS[op] + (conflicts ? ` · ${conflicts} conflicted` : ""), "m continue / abort", "is-amber", () => this.act("…", () => this.opMenu(op)));
    }
    if (this.copied.length) banner(`${this.copied.length} copied for cherry-pick`, "V paste · esc clear", "is-accent", () => this.act("Cherry-picking…", () => this.paste()));
    if (this.diffBase) banner(`Diffing against ${/^[0-9a-f]{40}$/.test(this.diffBase) ? this.diffBase.slice(0, 7) : this.diffBase}`, "W or esc to stop", "is-accent", () => { this.diffBase = null; this.render(); this.show(false); });
  }

  paintNote() {
    if (!this.noteEl) return;
    if (this.headerEl) this.renderHeader();
    const text = this.busy && this.busy !== "…" ? this.busy : this.note ?? (this.error && this.repo ? this.error : null);
    this.noteEl.toggleClass("is-error", Boolean(!this.busy && (this.note || this.error)));
    this.noteEl.toggle(Boolean(text));
    this.noteEl.setText(text ?? "");
    this.noteEl.onclick = () => { this.note = null; this.paintNote(); };
    this.paintHints();
  }

  // The keys of the selected row's list, shortest first, as herdr's Smart Git shows them.
  paintHints() {
    if (!this.hintsEl) return;
    const stop = new Set(["into", "the", "to", "from", "with", "on", "as", "a", "by", "in", "of"]);
    const short = (label: string) => {
      const words = label.replace(/\(.*?\)|…/g, "").trim().toLowerCase().split(/\s+/);
      let out = words[0];
      for (const w of words.slice(1)) { if (stop.has(w) || out.length + w.length > 12) break; out += " " + w; }
      return out;
    };
    const hints: string[] = [];
    for (const [k, a] of Object.entries(this.actions())) {
      if (k === "|g") break;
      if (Array.isArray(a) && hints.length < 6) hints.push(`${k} ${short(a[0])}`);
    }
    this.hintsEl.setText([...hints, "? all"].join(" · "));
  }

  renderSection(p: (typeof PANELS)[number], index: number) {
    const folded = this.plugin.settings.folded.includes(p.id);
    // Only a long list gives up height to the others; a short one keeps all its rows.
    const long = this.rows(this.viewOf(p.id)).length > 4;
    const sec = this.sectionsEl.createDiv("smart-git-section" + (folded ? " is-folded" : "") + (long ? " is-long" : ""));
    const head = sec.createDiv("smart-git-section-head");
    for (const [id, label] of p.tabs) {
      const on = (this.tabs[p.id] ?? p.id) === id;
      const t = head.createSpan({ text: label, cls: "smart-git-tab" + (on ? " is-active" : "") });
      if (on && this.count(id) !== null) head.createSpan({ text: String(this.count(id)), cls: "smart-git-faint" });
      t.onclick = (e) => { e.stopPropagation(); this.setTab(p.id, id); };
    }
    const view = this.viewOf(p.id);
    if (view === "remote-branches") {
      const back = head.createSpan({ text: `‹ ${this.inRemote}`, cls: "smart-git-crumb" });
      back.onclick = (e) => { e.stopPropagation(); this.inRemote = null; this.render(); this.select("branches", 0); };
    }
    // Folded, the section still says what's selected in it.
    if (folded) { const row = this.current(view); head.createSpan({ text: row?.name ?? row?.text ?? "", cls: "smart-git-summary" }); }
    const end = head.createDiv("smart-git-section-end");
    if (p.id === "files" && view === "files") {
      const t = end.createDiv({ cls: "clickable-icon", attr: { "aria-label": this.plugin.settings.tree ? "Show as a list (`)" : "Show as a tree (`)" } });
      setIcon(t, this.plugin.settings.tree ? "list-tree" : "list");
      t.onclick = (e) => { e.stopPropagation(); this.key("`"); };
    }
    end.createSpan({ text: String(index + 1), cls: "smart-git-faint smart-git-number" });
    const fold = end.createDiv("collapse-icon" + (folded ? " is-collapsed" : ""));
    setIcon(fold, "right-triangle");
    head.onclick = () => {
      const f = this.plugin.settings.folded;
      if (f.includes(p.id)) f.remove(p.id); else f.push(p.id);
      void this.plugin.saveSettings(); this.render();
    };
    if (folded) return;
    if (this.filterView === view) {
      const f = sec.createDiv("search-input-container").createEl("input", { type: "search", placeholder: "Filter…", value: this.filterText });
      f.addClass("smart-git-filter");
      f.oninput = () => { this.filterText = f.value; this.sel[view] = 0; this.renderList(list, view, p.id); this.paintSelection(); };
      f.onkeydown = (e) => { if (e.key === "Escape") { e.preventDefault(); this.stopFilter(); } else if (e.key === "Enter") { e.preventDefault(); this.contentEl.focus(); } };
    }
    const list = sec.createDiv("smart-git-list");
    this.renderList(list, view, p.id);
  }

  // The number beside a list's name (lazygit's counts); null for none.
  count(view: string) {
    const n: Record<string, number> = { files: this.files.length, worktrees: this.worktrees.length, submodules: this.submodules.length, branches: this.branches.length, commits: this.commits.length, stash: this.stash.length, tags: this.tags.length, remotes: this.remotes.length };
    return n[view] ?? null;
  }

  renderList(list: HTMLElement, view: string, panel: string) {
    list.empty();
    this.listEls[panel] = list;
    const rows = this.rows(view), els: HTMLElement[] = [];
    this.rowEls[panel] = els;
    if (!rows.length) list.createDiv({ cls: "smart-git-empty", text: { files: "No changes", worktrees: "No worktrees", submodules: "No submodules", stash: "No stashes", commits: "No commits", tags: "No tags", remotes: "No remotes" }[view] ?? "None" });
    rows.forEach((r, n) => {
      const el = list.createDiv("tree-item-self is-clickable smart-git-row");
      this.drawRow(el, r);
      // One click selects (a folder also folds); two stage a file, check out a branch, switch worktree, or open the rest.
      el.onclick = (e) => { this.contentEl.focus(); this.select(panel, n, !r.dir); if (r.dir && e.detail === 1) this.key("enter"); };
      el.ondblclick = () => { if (r.dir) return; this.select(panel, n); this.key(["files", "branches", "worktrees"].includes(view) ? "space" : "enter"); };
      el.oncontextmenu = (e) => { e.preventDefault(); this.select(panel, n); this.menu(e, view, r); };
      els.push(el);
    });
  }

  drawRow(el: HTMLElement, r: RowData) {
    const lead = (text: string, cls: string) => el.createSpan({ text, cls: "smart-git-lead " + cls });
    const inner = (text: string, cls = "") => el.createDiv({ cls: "tree-item-inner " + cls }).createSpan({ text, cls: "tree-item-inner-text" });
    const flair = (text: string, cls = "") => { if (text) el.createDiv("tree-item-flair-outer").createSpan({ text, cls: "tree-item-flair " + cls }); };
    if (r.depth) el.setCssProps({ "--smart-git-depth": String(r.depth) });
    // A file's name says what space would do: green staged, red untracked or conflicted. A folder's:
    // green all staged, amber some, muted none.
    if (r.dir || r.file) {
      const f = r.file, files = f ? [f] : r.files;
      const staged = files.every((x) => x.staged && !x.unstaged), some = files.some((x) => x.staged);
      const tone = f ? (f.conflict || f.untracked ? "is-red" : staged ? "is-green" : "") : staged ? "is-green" : some ? "is-amber" : "is-muted";
      if (r.dir) {
        el.addClass("mod-collapsible");
        setIcon(el.createDiv(`tree-item-icon collapse-icon ${tone}` + (this.collapsed.has(r.dir) ? " is-collapsed" : "")), "right-triangle");
        inner(r.name + "/", tone);
        const done = files.filter((x) => x.staged && !x.unstaged).length;
        if (done && !staged) flair(`${done}/${files.length} staged`);
        return;
      }
      // lazygit's two status letters: the index's (green) and the work tree's (red).
      const xy = el.createSpan("smart-git-lead smart-git-xy");
      xy.createSpan({ text: f.x === "." ? " " : f.x, cls: f.untracked ? "is-red" : "is-green" });
      xy.createSpan({ text: f.y === "." ? " " : f.y, cls: "is-red" });
      inner(r.name, tone);
      // A submodule only says when its commit moved: that's what space stages here.
      flair(f.sub ? `submodule${f.sub[1] === "C" ? ": new commit" : ""}` : f.from ? `← ${f.from}` : "");
    } else if (r.worktree) {
      const here = r.worktree.path === this.repo;
      lead(here ? "*" : "", "is-head");
      inner(r.worktree.branch || "(detached)", here ? "is-head" : "");
      flair(r.worktree.path.replace(/^\/home\/[^/]+/, "~"));
    } else if (r.sub) {
      lead(r.sub.state.trim(), r.sub.state === "+" ? "is-amber" : r.sub.state === "U" ? "is-red" : "");
      inner(r.sub.name, r.sub.state === "-" ? "is-faint" : "");
      flair(r.sub.state === "-" ? "not checked out" : "");
    } else if (r.branch) {
      const b = r.branch, ahead = /ahead (\d+)/.exec(b.track || ""), behind = /behind (\d+)/.exec(b.track || "");
      lead(b.current ? "*" : "", "is-head");
      inner(b.name, b.current ? "is-head" : "");
      if (ahead) el.createSpan({ text: `↑${ahead[1]}`, cls: "smart-git-lead is-green" });
      if (behind) el.createSpan({ text: `↓${behind[1]}`, cls: "smart-git-lead is-red" });
      flair(b.when.replace(/ ago$/, ""));
    } else if (r.remote) {
      inner(r.remote.name); flair(r.remote.url);
    } else if (r.rbranch) {
      inner(r.rbranch.name.slice(this.inRemote.length + 1)); flair(r.rbranch.when.replace(/ ago$/, ""));
    } else if (r.tag) {
      inner(r.tag.name); flair([r.tag.subject, r.tag.when.replace(/ ago$/, "")].filter(Boolean).join("  "));
    } else if (r.todo) {
      const [hash, ...subject] = r.todo.rest.split(" "), isHash = /^[0-9a-f]{7,40}$/.test(hash), a = r.todo.action;
      lead(a, "smart-git-todo " + (a === "drop" ? "is-red" : a === "pick" ? "is-green" : "is-amber"));
      if (isHash) lead(hash.slice(0, 7), "smart-git-hash is-faint");
      inner(isHash ? subject.join(" ") : r.todo.rest, "is-muted");
    } else if (r.commit) {
      // Red: on no remote yet. Yellow: pushed. Green: already in main or master.
      const copied = this.copied.includes(r.id);
      lead(r.commit.short, "smart-git-hash " + (copied ? "is-copied" : `is-${r.tone}`));
      if (copied) lead("◆", "is-copied");
      inner(r.commit.subject);
      flair(r.commit.refs.replace("HEAD -> ", "").replace(/tag: /g, ""), "smart-git-refs");
    } else if (r.reflog) {
      lead(r.reflog.short, "smart-git-hash" + (this.copied.includes(r.reflog.hash) ? " is-copied" : ""));
      inner(r.reflog.subject); flair(r.reflog.when.replace(/ ago$/, ""));
    } else if (r.stash) {
      lead(r.stash.ref.replace("stash@", ""), "is-faint");
      inner(r.stash.subject);
    }
  }

  // The selected row of the list that has the keyboard, as Obsidian marks the open file.
  paintSelection() {
    for (const p of PANELS) {
      const els = this.rowEls[p.id] ?? [], i = this.sel[this.viewOf(p.id)] ?? 0, here = p.id === this.panel;
      els.forEach((el, n) => el.toggleClass("is-active", here && n === i));
      if (here) els[i]?.scrollIntoView({ block: "nearest" });
    }
    this.sectionsEl.querySelectorAll(".smart-git-section").forEach((s, n) => s.toggleClass("is-current", PANELS[n]?.id === this.panel));
    this.paintHints();
  }
}
