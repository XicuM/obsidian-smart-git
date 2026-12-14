// The diff view: what the git panel selected. A file's unstaged and staged changes (lines to
// stage, unstage or discard), a commit (lines to move out of it), a stash, two refs compared,
// a file's conflicts (picked one by one), or a branch's log as a graph.
// Ported from smart-git's diff.js, and drawn like it.
import { ItemView, Menu, setIcon, WorkspaceLeaf } from "obsidian";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { git, diffRows, splitRows, logRows, parseConflicts, conflictText, partialPatch, rebaseWith, LOG_GRAPH, Row, ConflictPart, Conflict, LogRow } from "./git";
import { ask, input } from "./ask";
import { keyOf } from "./sidebar";
import type SmartGit from "./main";
import type { Spec } from "./main";

export const VIEW_DIFF = "smart-git-diff";
const LOGS = ["branch", "remote", "status"];
const LANE = 12, ROW = 24, CONTEXT = 3;

// A row as drawn: a diff row with the section it's in (`src`, an index of `texts`), its hunk,
// and for a gap the key that opens it.
interface Item extends Row { src?: number; hunk?: number; gap?: string; adds?: number; dels?: number }
interface Line { row: Item; els: HTMLElement[] }

// The git commands whose output the view shows, each under a label (null: none).
function sources(s: Spec): [string, string[]][] {
  // a/ and b/ whatever the user's config (diff.mnemonicPrefix, diff.noprefix): rows parse paths.
  const flags = ["--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--submodule=log", `-U${CONTEXT}`];
  if (s.kind === "file") {
    const out: [string, string[]][] = [], path = ["--", s.path];
    if (s.unstaged) out.push(["Unstaged changes", s.untracked ? ["diff", "--no-index", ...flags, "--", "/dev/null", s.path] : ["diff", ...flags, ...path]]);
    for (const p of s.news ?? []) out.push(["Untracked files", ["diff", "--no-index", ...flags, "--", "/dev/null", p]]);
    if (s.staged) out.push(["Staged changes", ["diff", "--cached", ...flags, ...path]]);
    return out;
  }
  // A meta line (hash, refs, author, when) the view draws as one row, then the message.
  if (s.kind === "commit") return [[null, ["show", ...flags, "--format=\x1e%h%x1f%D%x1f%an%x1f%ar%n%B", s.hash]]];
  if (s.kind === "range") return [[null, ["diff", ...flags, s.from, s.to]]];
  if (s.kind === "stash") return [[null, ["stash", "show", "-p", ...flags, "--include-untracked", s.ref]]];
  // Children before parents, as the lanes need; a stash's index commit isn't history.
  const log = ["log", "--date-order", "--no-color", "--decorate=full", `--format=${LOG_GRAPH}`, "-n", "500"];
  if (s.kind === "branch") return [[null, [...log, s.name, "--"]]];
  if (s.kind === "remote") return [[null, [...log, `--remotes=${s.name}`]]];
  return [[null, [...log, "--exclude=refs/stash", "--all"]]];
}

export class DiffView extends ItemView {
  shown: Spec = null; texts: { label: string; text: string }[] = []; items: Item[] = []; lines: Line[] = []; cur = 0; anchor: number = null;
  conflict: ConflictPart[] = null; graph: LogRow[] = null; ci = 0; undo: string[] = []; back: Spec = null; gaps = new Set<string>();
  error: string = null; failed: string = null; gen = 0; barEl: HTMLElement; bodyEl: HTMLElement; footEl: HTMLElement;
  // What a commit, stash or range changes, file by file: their headers in the diff, the list
  // (a panel beside the diff when wide, else dropped from the pinned bar) and the file at the top.
  files: Item[] = []; fileEls: HTMLElement[] = []; listEl: HTMLElement; pinEl: HTMLElement; at = -1; drop = false; panel = false;
  dx = 0; maxDx = 0;

  constructor(leaf: WorkspaceLeaf, public plugin: SmartGit) { super(leaf); }
  getViewType() { return VIEW_DIFF; }
  getDisplayText() { return this.shown?.title ?? "Git diff"; }
  getIcon() { return "file-diff"; }

  async onOpen() {
    const el = this.contentEl;
    el.empty(); el.addClass("smart-git-diff"); el.tabIndex = -1;
    this.barEl = el.createDiv("smart-git-bar");
    const main = el.createDiv("smart-git-diff-main");
    this.listEl = main.createDiv("smart-git-files");
    this.bodyEl = main.createDiv("smart-git-diff-body");
    this.registerDomEvent(this.bodyEl, "scroll", () => this.spy());
    this.registerDomEvent(this.bodyEl, "wheel", (e) => {
      if (!this.split || this.plugin.settings.wrap) return;
      const d = e.shiftKey ? (e.deltaY || e.deltaX) : Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : 0;
      if (d && this.maxDx > 0) { e.preventDefault(); this.scrollX(d); }
    }, { passive: false });
    this.footEl = el.createDiv("smart-git-hints");
    this.registerDomEvent(el, "keydown", (e) => { if (this.key(keyOf(e))) { e.preventDefault(); e.stopPropagation(); } });
    this.load();
  }

  get s() { return this.plugin.spec; }

  load() {
    const s = this.s;
    if (!this.bodyEl) return;
    if (!s) { this.bodyEl.empty(); this.bodyEl.createDiv({ cls: "pane-empty", text: "Select something in the git panel." }); return; }
    const gen = ++this.gen;
    // The same thing again (changed on disk, or a line staged): keep the place.
    const same = s.kind === this.shown?.kind && s.title === this.shown?.title;
    if (!same) { this.gaps = new Set(); this.dx = 0; }
    const whole = this.plugin.settings.wholeFile;
    void (async () => {
      const texts: { label: string; text: string }[] = [], items: Item[] = [];
      let conflict: ConflictPart[] = null, graph: LogRow[] = null, error: string = null;
      try {
        if (s.kind === "conflict" && !s.whole) conflict = parseConflicts(readFileSync(join(s.root, s.path), "utf8"));
        else if (LOGS.includes(s.kind)) graph = logRows(await git(s.root, sources(s)[0][1]));
        else if (s.kind !== "conflict") for (const [label, args] of sources(s)) {
          const text = await git(s.root, args);
          if (label && !text.trim()) continue;
          const src = texts.push({ label, text }) - 1;
          if (label && label !== texts[src - 1]?.label) items.push({ kind: "s", text: label });
          // A file's lines on the new side, for the gaps that are open.
          const files = new Map<string, string[]>();
          const newSide = async (path: string) => {
            if (!files.has(path)) {
              const spec = label === "Unstaged changes" || label === "Untracked files" ? null : label === "Staged changes" ? `:${path}`
                : s.kind === "commit" ? `${s.hash}:${path}` : s.kind === "range" ? `${s.to}:${path}` : `${s.ref}:${path}`;
              let t: string = null;
              if (spec) t = await git(s.root, ["show", spec]).catch((): string => null);
              else try { t = readFileSync(join(s.root, path), "utf8"); } catch { t = null; }
              files.set(path, t?.split("\n") ?? null);
            }
            return files.get(path);
          };
          let hunk = 0, file: Item = null;
          for (const r of diffRows(text, CONTEXT).rows as Item[]) {
            r.src = src;
            if (r.kind === "f") { file = r; r.adds = r.dels = 0; }
            if (r.kind === "+" && file) file.adds++;
            if (r.kind === "-" && file) file.dels++;
            if (r.kind === "@") hunk++;
            r.hunk = hunk;
            if (r.kind !== "g") { items.push(r); continue; }
            // Whole file (f) opens every gap; a click flips one from how f has it.
            const gap = `${src}|${r.path}|${r.from}`, lines = whole !== this.gaps.has(gap) ? await newSide(r.path) : null;
            if (!lines) { items.push({ ...r, gap }); continue; }
            const to = r.to ?? lines.length - (lines.at(-1) === "" ? 1 : 0);
            for (let n = r.from; n <= to; n++) items.push({ kind: " ", old: r.old + n - r.from, new: n, text: lines[n - 1] ?? "", src, hunk });
            if (to >= r.from && !whole) items.push({ kind: "g", gap, src, text: "hide unchanged lines", hunk });
          }
        }
      } catch (e) { error = String((e as Error).message ?? e); }
      if (gen !== this.gen) return;
      // An action's failure survives the reload it triggers.
      error ??= this.failed; this.failed = null;
      if (!same) { this.cur = 0; this.ci = 0; this.undo = []; }
      if (s.kind !== "commit") this.back = null;
      this.anchor = null; this.shown = s; this.texts = texts; this.items = items; this.conflict = conflict; this.graph = graph; this.error = error;
      (this.leaf as WorkspaceLeaf & { updateHeader?: () => void }).updateHeader?.();
      try { this.render(); } catch (e) { this.bodyEl.createDiv({ cls: "smart-git-note is-error", text: String((e as Error).stack ?? e) }); }
    })();
  }

  // Runs a change, then has the panel reload (which reloads this).
  act(work: () => unknown) {
    void (async () => {
      try { await work(); }
      catch (e) { this.failed = String((e as Error).message ?? e); }
      const p = this.plugin.panel;
      if (p) { p.raw = ""; await p.refresh(); }
      this.load();
    })();
  }

  // --- Drawing ---
  split = false;
  sideBySide() {
    const l = this.plugin.settings.layout;
    return l === "split" || (l === "auto" && this.contentEl.clientWidth >= 900);
  }

  // In "auto", the layout follows the pane's width.
  onResize() {
    if (!this.graph && !this.conflict && this.items.length && (this.sideBySide() !== this.split || this.hasPanel() !== this.panel)) this.render();
    else if (this.split && !this.plugin.settings.wrap) this.measureX();
  }

  scrollX(delta: number) {
    this.dx = Math.max(0, Math.min(this.maxDx, this.dx + delta));
    this.bodyEl.setCssProps({ "--smart-git-dx": `${this.dx}px` });
  }

  measureX() {
    this.bodyEl.setCssProps({ "--smart-git-dx": "0px" });
    if (this.split && !this.plugin.settings.wrap) {
      let max = 0;
      this.bodyEl.querySelectorAll<HTMLElement>(".smart-git-pair .smart-git-text").forEach((el) => {
        max = Math.max(max, el.scrollWidth - el.clientWidth);
      });
      this.maxDx = max;
    } else this.maxDx = 0;
    this.scrollX(0);
  }

  // Side by side outranks the panel: it shows only when the diff keeps the room it needs beside it.
  hasPanel() { return this.files.length > 0 && this.contentEl.clientWidth - 241 >= (this.sideBySide() ? 902 : 520); }

  render() {
    const s = this.shown, bar = this.barEl, body = this.bodyEl, settings = this.plugin.settings;
    const top = body.scrollTop;
    bar.empty(); body.empty(); this.lines = [];
    body.toggleClass("is-wrap", settings.wrap);
    const title = bar.createDiv("smart-git-bar-title");
    if (this.back) { const b = title.createSpan({ text: "‹ Graph", cls: "smart-git-crumb" }); b.onclick = () => { const to = this.back; this.back = null; this.plugin.show(to, false); }; }
    title.createSpan({ text: s.title, cls: "smart-git-title" });
    const tools = title.createDiv("smart-git-tools");
    const tool = (icon: string, label: string, on: boolean, run: () => void) => {
      const b = tools.createDiv({ cls: "clickable-icon" + (on ? " is-active" : ""), attr: { "aria-label": label } });
      setIcon(b, icon); b.onclick = run;
    };
    if (!this.graph) {
      if (!this.conflict) tool("unfold-vertical", "Whole file (f)", settings.wholeFile, () => this.key("f"));
      tool("wrap-text", "Wrap long lines (w)", settings.wrap, () => this.key("w"));
      if (!this.conflict) tool("columns-2", `Layout: ${settings.layout === "auto" ? "side by side when wide" : settings.layout === "split" ? "side by side" : "unified"} (s)`, settings.layout !== "auto" && this.sideBySide(), () => this.key("s"));
    }
    // How much changed, for a commit, a stash or two refs: the pinned bar, and the file list.
    this.files = ["commit", "stash", "range"].includes(s.kind) && !this.graph ? this.items.filter((r) => r.kind === "f" && r.adds !== undefined) : [];
    this.fileEls = []; this.at = -1; this.panel = this.hasPanel();
    if (!this.files.length) this.drop = false;
    this.pinEl = this.files.length ? bar.createDiv("smart-git-stat") : null;
    this.pinEl?.toggleClass("is-clickable", !this.panel);
    if (this.pinEl) this.pinEl.onclick = () => { if (!this.panel) { this.drop = !this.drop; this.paintList(); } };
    this.paintList();
    if (this.error) body.createDiv({ cls: "smart-git-note is-error", text: this.error });
    if (this.graph) this.renderGraph(this.graph);
    else if (this.conflict) this.renderConflict();
    else if (s.kind === "conflict") body.createDiv({ cls: "pane-empty", text: `${s.path} has no markers to pick from (a submodule, or one side deleted it): enter on it in the panel keeps one side.` });
    else if (!this.items.length) body.createDiv({ cls: "pane-empty", text: "No changes" });
    else this.renderDiff(this.split = this.sideBySide());
    this.measureX();
    this.paintFoot();
    body.scrollTop = top;
  }

  renderDiff(split: boolean) {
    const body = this.bodyEl;
    // A commit's message: its lines, drawn as one block before its first file.
    let header = this.shown.kind === "commit", message: string[] = [];
    const endMessage = () => {
      const text = message.join("\n").trim();
      if (text) body.createDiv({ cls: "smart-git-message", text });
      message = []; header = false;
    };
    const num = (el: HTMLElement, n: number) => el.createSpan({ text: n ? String(n) : "", cls: "smart-git-num" });
    const sign = (el: HTMLElement, r: Row) => el.createSpan({ text: r?.kind === "+" ? "+" : r?.kind === "-" ? "-" : "", cls: "smart-git-sign" });
    const text = (el: HTMLElement, r: Row) => {
      const t = el.createSpan("smart-git-text");
      if (!r) return;
      if (r.hl) { t.appendText(r.text.slice(0, r.hl[0])); t.createSpan({ text: r.text.slice(r.hl[0], r.hl[1]), cls: "smart-git-hl" }); t.appendText(r.text.slice(r.hl[1])); }
      else t.setText(r.text);
    };
    const kind = (r: Row) => !r ? "none" : r.kind === "+" ? "add" : r.kind === "-" ? "del" : "ctx";
    // A changed line can be picked: click, shift-click for a range, right-click for its menu.
    const pickable = (el: HTMLElement, r: Item) => {
      if (r?.raw === undefined) return;
      let l = this.lines.find((x) => x.row === r);
      if (!l) { l = { row: r, els: [] }; this.lines.push(l); }
      l.els.push(el);
      const line = l;
      el.onclick = (e) => { const n = this.lines.indexOf(line); if (e.shiftKey) this.anchor ??= this.cur; else this.anchor = null; this.cur = n; this.paint(); this.contentEl.focus(); };
      el.oncontextmenu = (e) => { e.preventDefault(); if (!this.selected().includes(line)) { this.cur = this.lines.indexOf(line); this.anchor = null; } this.paint(); this.menu(e); };
    };
    const rows = split ? splitRows(this.items) : this.items.map((r) => ({ kind: r.kind === "+" || r.kind === "-" ? "~" : r.kind, left: r, right: r }));
    for (const p of rows) {
      const r = (p.left ?? p.right) as Item;
      if (p.kind === "s") { body.createDiv({ cls: "smart-git-label", text: r.text }); continue; }
      if (p.kind === "f") {
        endMessage();
        const f = body.createDiv("smart-git-file");
        if (this.files.includes(r)) this.fileEls.push(f);
        f.createSpan({ text: r.text, cls: "smart-git-file-name" });
        if (r.adds !== undefined) { f.createSpan({ text: `+${r.adds}`, cls: "smart-git-ahead" }); f.createSpan({ text: `-${r.dels}`, cls: "smart-git-behind" }); }
        for (const n of r.notes ?? []) f.createSpan({ text: n, cls: "smart-git-faint" });
        continue;
      }
      if (p.kind === "g") {
        const g = body.createDiv({ cls: "smart-git-gap", text: `⋯ ${r.text}` });
        g.onclick = () => { if (!this.gaps.delete(r.gap)) this.gaps.add(r.gap); this.load(); };
        continue;
      }
      if (p.kind === "@") { body.createDiv({ cls: "smart-git-hunk", text: `L${r.line}${r.text ? "  " + r.text : ""}` }); continue; }
      if (p.kind === "h") {
        // A commit's meta line, then its message, before its first file.
        if (r.text.startsWith("\x1e")) {
          const [hash, refs, author, when] = r.text.slice(1).split("\x1f"), m = body.createDiv("smart-git-meta");
          m.createSpan({ text: hash, cls: "smart-git-hash" });
          for (const ref of refs ? refs.split(", ") : []) if (ref !== "HEAD") m.createSpan({ text: ref.replace("HEAD -> ", "").replace("tag: ", ""), cls: "smart-git-ref" });
          m.createSpan({ text: author, cls: "smart-git-author" });
          m.createSpan({ text: when, cls: "smart-git-faint" });
          continue;
        }
        if (header) { message.push(r.text); continue; }
        body.createDiv({ cls: "smart-git-line kind-head" + (r.tone ? ` kind-${r.tone === "+" ? "add" : "del"}` : ""), text: r.text || " " });
        continue;
      }
      if (!split) {
        const el = body.createDiv(`smart-git-line kind-${kind(r)}`);
        num(el, r.old); num(el, r.new); sign(el, r); text(el, r);
        pickable(el, r);
        continue;
      }
      const pair = body.createDiv("smart-git-pair");
      for (const [side, x] of [["left", p.left], ["right", p.right]] as const) {
        const el = pair.createDiv(`smart-git-line kind-${kind(x)}`);
        num(el, side === "left" ? x?.old : x?.new); sign(el, x); text(el, x);
        pickable(el, x);
      }
    }
    endMessage();
    // Room after the last file, so its header can reach the top.
    if (this.fileEls.length) body.createDiv("smart-git-diff-pad");
    this.paint();
  }

  // A file's status letter, as git's --name-status.
  letter(f: Item) {
    const has = (w: string) => f.notes?.some((n) => n.startsWith(w));
    return has("new file") ? "A" : has("deleted") ? "D" : has("renamed") ? "R" : has("copied") ? "C" : "M";
  }

  // The file whose header is at or above the top of the diff (-1: above the first).
  spy() {
    const top = this.bodyEl.scrollTop + 1;
    let at = -1;
    this.fileEls.forEach((el, n) => { if (el.offsetTop <= top) at = n; });
    if (at !== this.at) { this.at = at; this.paintList(); }
  }

  // The pinned bar names the file at the top (or how much changed); the list marks it.
  paintList() {
    const files = this.files, list = this.listEl, pin = this.pinEl;
    const counts = (el: HTMLElement, add: number, del: number) => {
      el.createSpan({ text: `+${add}`, cls: "smart-git-ahead" }); el.createSpan({ text: `-${del}`, cls: "smart-git-behind" });
    };
    const letter = (el: HTMLElement, f: Item) => { const l = this.letter(f); el.createSpan({ text: l, cls: `smart-git-letter is-${l}` }); };
    const split = (f: Item) => { const n = f.text.lastIndexOf("/") + 1; return [f.text.slice(0, n), f.text.slice(n)]; };
    if (pin) {
      pin.empty();
      const cur = files[this.at];
      if (cur) {
        const [dir, base] = split(cur);
        letter(pin, cur); pin.createSpan({ text: dir, cls: "smart-git-faint smart-git-dir" }); pin.createSpan({ text: base, cls: "smart-git-file-name" }); counts(pin, cur.adds, cur.dels);
        pin.createSpan({ text: `${this.at + 1}/${files.length}`, cls: "smart-git-faint smart-git-of" });
      } else {
        pin.createSpan({ text: `${files.length} file${files.length > 1 ? "s" : ""} changed` });
        counts(pin, files.reduce((n, f) => n + f.adds, 0), files.reduce((n, f) => n + f.dels, 0));
        pin.createSpan("smart-git-of");
      }
      if (!this.panel) setIcon(pin.createSpan("smart-git-chevron"), this.drop ? "chevron-down" : "chevron-right");
    }
    list.empty();
    list.toggleClass("is-panel", this.panel);
    list.toggleClass("is-drop", !this.panel && this.drop);
    if (!this.panel && !this.drop) return;
    if (this.panel) { const h = list.createDiv("smart-git-files-head"); h.createSpan({ text: `${files.length} file${files.length > 1 ? "s" : ""}` }); counts(h, files.reduce((n, f) => n + f.adds, 0), files.reduce((n, f) => n + f.dels, 0)); }
    const rows = list.createDiv("smart-git-files-rows");
    files.forEach((f, n) => {
      const [dir, base] = split(f), row = rows.createDiv("smart-git-files-row" + (n === this.at ? " is-selected" : ""));
      row.setAttr("aria-label", f.text);
      letter(row, f); row.createSpan({ text: base, cls: "smart-git-base" }); row.createSpan({ text: dir, cls: "smart-git-faint smart-git-dir" }); counts(row, f.adds, f.dels);
      row.onclick = () => { this.drop = false; this.toFile(n); this.contentEl.focus(); };
    });
    rows.querySelector(".is-selected")?.scrollIntoView({ block: "nearest" });
  }

  // A file picked in the list: its header at the top, the cursor on its first change.
  toFile(n: number) {
    const el = this.fileEls[n];
    if (!el) return;
    const after = (a: HTMLElement, b: HTMLElement) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    const c = this.lines.findIndex((l) => after(el, l.els[0]));
    const next = this.fileEls[n + 1];
    if (c >= 0 && !(next && after(next, this.lines[c].els[0]))) { this.cur = c; this.anchor = null; this.paint(); }
    this.bodyEl.scrollTop = el.offsetTop;
    this.spy(); this.paintList();
  }

  renderGraph(rows: LogRow[]) {
    const body = this.bodyEl;
    for (const r of rows) {
      const el = body.createDiv("smart-git-graph-row");
      const w = r.lanes * LANE, svg = el.createSvg("svg", { attr: { width: w, height: ROW, viewBox: `0 0 ${w} ${ROW}` }, cls: "smart-git-lanes" });
      const x = (lane: number) => lane * LANE + LANE / 2;
      for (const [a, ay, b, by, color] of r.segments) {
        const d = a === b ? `M${x(a)} ${ay * ROW}L${x(b)} ${by * ROW}` : `M${x(a)} ${ay * ROW}C${x(a)} ${(ay + by) / 2 * ROW} ${x(b)} ${(ay + by) / 2 * ROW} ${x(b)} ${by * ROW}`;
        svg.createSvg("path", { attr: { d }, cls: `lane-${color % 6}` });
      }
      svg.createSvg("circle", { attr: { cx: x(r.lane), cy: ROW / 2, r: 3.5 }, cls: [`lane-${r.lane % 6}`, ...(r.refs[0]?.tone === "head" ? ["is-head"] : [])] });
      el.createSpan({ text: r.short, cls: "smart-git-hash" });
      for (const l of r.refs) el.createSpan({ text: l.name + (l.remotes?.length ? ` | ${l.remotes.join(" ")}` : ""), cls: `smart-git-ref is-${l.tone}` });
      el.createSpan({ text: r.subject, cls: "smart-git-subject" });
      el.createSpan({ text: `${r.author}, ${r.when}`, cls: "smart-git-faint" });
      el.onclick = () => { this.back = this.shown; this.plugin.show({ root: this.shown.root, kind: "commit", hash: r.hash, title: `${r.short} ${r.subject}` }, false); };
    }
  }

  renderConflict() {
    const body = this.bodyEl, parts = this.conflict;
    const conflicts = parts.filter((p) => !Array.isArray(p)) as Conflict[];
    if (!conflicts.length) body.createDiv({ cls: "smart-git-note", text: "No conflict markers left: stage the file (space in the panel) to mark it resolved." });
    let c = 0, line = 1;
    const row = (parent: HTMLElement, cls: string, t: string) => { const el = parent.createDiv(`smart-git-line ${cls}`); el.createSpan({ text: String(line++), cls: "smart-git-num" }); el.createSpan("smart-git-sign"); el.createSpan({ text: t || " ", cls: "smart-git-text" }); };
    for (const p of parts) {
      if (Array.isArray(p)) { for (const t of p) row(body, "kind-ctx", t); continue; }
      const n = c++, box = body.createDiv("smart-git-conflict" + (n === this.ci ? " is-selected" : ""));
      const links = box.createDiv("smart-git-conflict-links");
      for (const [how, label] of [["ours", "Keep ours"], ["theirs", "Keep theirs"], ["both", "Keep both"], ...(p.base ? [["base", "Keep base"]] : [])]) {
        const a = links.createEl("a", { text: label }); a.onclick = () => { this.ci = n; this.resolve(how); };
      }
      row(box, "kind-marker", p.head);
      for (const t of p.ours) row(box, "kind-ours", t);
      if (p.base) { row(box, "kind-marker", p.mid); for (const t of p.base) row(box, "kind-base", t); }
      row(box, "kind-marker", "=======");
      for (const t of p.theirs) row(box, "kind-theirs", t);
      row(box, "kind-marker", p.tail);
    }
    body.querySelectorAll(".smart-git-conflict")[this.ci]?.scrollIntoView({ block: "nearest" });
  }

  // The keys that work here, as the panel's footer shows its own.
  paintFoot() {
    const s = this.shown, label = this.texts[this.lines[this.cur]?.row.src]?.label;
    const hints = this.conflict ? ["j/k conflict", "o ours", "t theirs", "b both", "u undo"]
      : this.graph ? ["click a commit to open it"]
      : ["j/k line", "v range", "a hunk", ...(s.kind === "commit" ? ["space move out of commit"] : s.kind === "file" ? [label === "Staged changes" ? "space unstage" : "space stage", "d discard"] : []), "f full file", "w wrap", "s layout"];
    this.footEl.setText([...hints, "esc back"].join(" · "));
  }

  // The selected changed lines: the range from the anchor (v, shift-click) in one section, or the cursor's.
  selected() {
    const cur = this.lines[this.cur];
    if (!cur) return [];
    if (this.anchor === null) return [cur];
    const [a, b] = [Math.min(this.anchor, this.cur), Math.max(this.anchor, this.cur)];
    return this.lines.slice(a, b + 1).filter((l) => l.row.src === cur.row.src);
  }

  paint() {
    const sel = new Set(this.selected());
    this.lines.forEach((l, n) => l.els.forEach((el) => { el.toggleClass("is-selected", sel.has(l)); el.toggleClass("is-cursor", n === this.cur); }));
    this.lines[this.cur]?.els[0]?.scrollIntoView({ block: "nearest" });
    if (this.footEl && this.shown) this.paintFoot();
  }

  menu(e: MouseEvent) {
    const m = new Menu(), s = this.shown, label = this.texts[this.lines[this.cur]?.row.src]?.label;
    if (s.kind === "file") {
      m.addItem((i) => i.setTitle(label === "Staged changes" ? "Unstage selected lines" : "Stage selected lines").setIcon(label === "Staged changes" ? "minus" : "plus").onClick(() => this.stageLines()));
      if (label === "Unstaged changes") m.addItem((i) => i.setTitle("Discard selected lines").setIcon("trash-2").setWarning(true).onClick(() => this.discardLines()));
      m.addItem((i) => i.setTitle("Select hunk").setIcon("brackets").onClick(() => this.key("a")));
    }
    if (s.kind === "commit") m.addItem((i) => i.setTitle("Move selected lines out of the commit…").setIcon("scissors").onClick(() => this.commitPatch()));
    m.showAtMouseEvent(e);
  }

  key(k: string) {
    const s = this.shown, settings = this.plugin.settings;
    const conflicts = this.conflict?.filter((p) => !Array.isArray(p)).length ?? 0;
    const keys: Record<string, () => unknown> = this.conflict ? {
      j: () => { this.ci = Math.min(this.ci + 1, conflicts - 1); this.render(); },
      k: () => { this.ci = Math.max(this.ci - 1, 0); this.render(); },
      o: () => this.resolve("ours"), t: () => this.resolve("theirs"), b: () => this.resolve("both"),
      u: () => { const text = this.undo.pop(); if (text !== undefined) this.act(() => writeFileSync(join(s.root, s.path), text)); },
    } : {
      j: () => { this.cur = Math.min(this.cur + 1, this.lines.length - 1); this.paint(); },
      k: () => { this.cur = Math.max(this.cur - 1, 0); this.paint(); },
      v: () => { this.anchor = this.anchor === null ? this.cur : null; this.paint(); },
      // The cursor's hunk.
      a: () => {
        const l = this.lines[this.cur]; if (!l) return;
        const same = this.lines.map((x, n) => [x, n] as const).filter(([x]) => x.row.hunk === l.row.hunk && x.row.src === l.row.src).map(([, n]) => n);
        this.anchor = same[0]; this.cur = same[same.length - 1]; this.paint();
      },
      space: () => s?.kind === "commit" ? this.commitPatch() : s?.kind === "file" && this.stageLines(),
      d: () => s?.kind === "file" && this.discardLines(),
      s: () => { settings.layout = ({ auto: "split", split: "unified", unified: "auto" } as const)[settings.layout]; void this.plugin.saveSettings(); this.render(); },
      f: () => { settings.wholeFile = !settings.wholeFile; this.gaps = new Set(); void this.plugin.saveSettings(); this.load(); },
      H: () => this.scrollX(-64),
      L: () => this.scrollX(64),
    };
    keys.down = keys.j; keys.up = keys.k;
    keys.w = () => { settings.wrap = !settings.wrap; void this.plugin.saveSettings(); this.render(); };
    keys.esc = () => { void this.plugin.openPanel(); };
    const run = keys[k];
    if (!run) return false;
    run();
    return true;
  }

  // A patch of the selected lines and the section they're in.
  patch(reverse: boolean) {
    const sel = this.selected();
    if (!sel.length) throw new Error("No changed line selected (click one; shift-click or v selects a range, a a hunk)");
    const src = this.texts[sel[0].row.src], raws = new Set(sel.map((l) => l.row.raw));
    return { text: partialPatch(src.text, (i) => raws.has(i), reverse), label: src.label, count: sel.length };
  }

  apply(text: string, args: string[]) { return git(this.shown.root, ["apply", "--recount", ...args, "-"], { write: true, input: text }); }

  // Stages the selected unstaged lines, or unstages the selected staged ones.
  stageLines() {
    const s = this.shown;
    this.act(async () => {
      const staged = this.texts[this.lines[this.cur]?.row.src]?.label === "Staged changes";
      if (!staged && s.untracked) {
        // Git can only take part of a file it knows: mark it intended, then lines can be picked.
        await git(s.root, ["add", "--intent-to-add", "--", s.path], { write: true });
        throw new Error("The file is tracked now: pick its lines again");
      }
      const p = this.patch(staged);
      await this.apply(p.text, staged ? ["--cached", "-R"] : ["--cached"]);
    });
  }

  discardLines() {
    const s = this.shown;
    this.act(async () => {
      if (this.texts[this.lines[this.cur]?.row.src]?.label !== "Unstaged changes" || s.untracked) throw new Error("Only unstaged lines of a tracked file can be discarded here (d in the panel discards whole files)");
      const p = this.patch(true);
      if (!await ask(this.app, `Discard ${p.count} line${p.count > 1 ? "s" : ""}?`, [{ key: "enter", label: "Discard", value: true, danger: true }], s.path)) return;
      await this.apply(p.text, ["-R"]);
    });
  }

  // Lazygit's custom patch: the selected lines of a commit, moved out of it.
  commitPatch() {
    const s = this.shown;
    this.act(async () => {
      const p = this.patch(true), short = s.hash.slice(0, 7);
      const r = await ask(this.app, `${p.count} line${p.count > 1 ? "s" : ""} of ${short}`, [
        { key: "d", label: "Remove them from the commit", value: "remove", danger: true },
        { key: "n", label: "Move them into a new commit after it", value: "new" },
        { key: "i", label: "Move them out to the working tree (staged)", value: "index" },
        { key: "c", label: "Copy them as a patch", value: "copy" },
      ]);
      if (!r) return;
      if (r === "copy") return navigator.clipboard.writeText(this.patch(false).text);
      let msg: { text: string } = null;
      if (r === "new") {
        msg = await input(this.app, "New commit", { value: `${s.title.slice(8)} (split)` });
        if (!msg?.text.trim()) return;
      }
      // Stop at the commit (any work stashed), take the lines out, amend, and go on.
      await rebaseWith(s.root, s.hash, (t) => { t[0].action = "edit"; });
      await this.apply(p.text, ["-R", "--index"]);
      await git(s.root, ["commit", "--amend", "--no-edit", "--allow-empty", "--no-verify"], { write: true });
      if (msg) {
        await this.apply(p.text, ["--index"]);
        await git(s.root, ["commit", "--no-verify", "-m", msg.text.trim()], { write: true });
      }
      await git(s.root, ["rebase", "--continue"], { write: true, timeout: 120000 });
      if (r === "index") await this.apply(p.text, ["--index"]).catch(() => this.apply(p.text, []));
    });
  }

  // Picks a side of the selected conflict and writes the file; the last one picked stages it.
  resolve(how: string) {
    const s = this.shown, parts = this.conflict;
    const conflicts = parts?.filter((p) => !Array.isArray(p)) as Conflict[] ?? [], c = conflicts[this.ci];
    if (!c) return;
    this.act(async () => {
      this.undo.push(conflictText(parts));
      parts[parts.indexOf(c)] = how === "both" ? [...c.ours, ...c.theirs] : c[how as "ours"];
      writeFileSync(join(s.root, s.path), conflictText(parts));
      this.ci = Math.min(this.ci, conflicts.length - 2);
      if (conflicts.length === 1) await git(s.root, ["add", "--", s.path], { write: true });
    });
  }
}
