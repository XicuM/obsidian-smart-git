import { debounce, FileSystemAdapter, Plugin, WorkspaceLeaf } from "obsidian";
import { GitView, VIEW_GIT } from "./sidebar";
import { DiffView, VIEW_DIFF } from "./diff";

// What the diff view shows: picked in the git panel.
export interface Spec {
  root?: string; stamp?: number; kind: string; title: string;
  path?: string; untracked?: boolean; staged?: boolean; unstaged?: boolean; news?: string[]; whole?: boolean;
  hash?: string; from?: string; to?: string; ref?: string; name?: string;
}

const DEFAULTS = {
  tabs: { files: "files", branches: "branches", commits: "commits", stash: "stash" } as Record<string, string>,
  folded: [] as string[],
  tree: true,
  // "auto" is side by side once the diff pane is 900px wide (VS Code's breakpoint), as in herdr.
  layout: "auto" as "auto" | "split" | "unified",
  wrap: true,
  wholeFile: false,
  rebasePull: false,
};

export default class SmartGit extends Plugin {
  settings = structuredClone(DEFAULTS);
  spec: Spec = null;

  get basePath() { return (this.app.vault.adapter as FileSystemAdapter).getBasePath(); }
  get panel() { return this.app.workspace.getLeavesOfType(VIEW_GIT).map((l) => l.view).find((v): v is GitView => v instanceof GitView); }
  get diffs() { return this.app.workspace.getLeavesOfType(VIEW_DIFF).map((l) => l.view).filter((v): v is DiffView => v instanceof DiffView); }

  async onload() {
    this.settings = Object.assign(structuredClone(DEFAULTS), (await this.loadData()) as Partial<typeof DEFAULTS>);
    this.registerView(VIEW_GIT, (leaf) => new GitView(leaf, this));
    this.registerView(VIEW_DIFF, (leaf) => new DiffView(leaf, this));
    this.addRibbonIcon("git-branch", "Open Git panel", () => this.openPanel());
    this.addCommand({ id: "open-panel", name: "Open Git panel", callback: () => this.openPanel() });
    this.addCommand({ id: "open-diff", name: "Open diff view", callback: () => this.focusDiff() });
    this.addCommand({ id: "commit", name: "Write commit message", callback: async () => { await this.openPanel(); this.panel?.subject.focus(); } });
    for (const [id, name] of [["pull", "Pull"], ["push", "Push"], ["fetch", "Fetch"], ["undo", "Undo last git action"], ["refresh", "Refresh"]])
      this.addCommand({ id, name, callback: async () => { await this.openPanel(false); this.panel?.run(id); } });

    // A note saved, or a terminal's git command seen when the window comes back: refresh.
    const soon = debounce(() => void this.panel?.refresh(), 500, true);
    for (const ev of ["modify", "create", "delete", "rename"] as const) this.registerEvent(this.app.vault.on(ev as "modify", soon));
    this.registerDomEvent(window, "focus", soon);
  }

  async saveSettings() { await this.saveData(this.settings); }

  async openPanel(reveal = true) {
    let leaf: WorkspaceLeaf = this.app.workspace.getLeavesOfType(VIEW_GIT)[0];
    if (!leaf) { leaf = this.app.workspace.getRightLeaf(false); await leaf.setViewState({ type: VIEW_GIT, active: true }); }
    if (reveal) { await this.app.workspace.revealLeaf(leaf); this.panel?.contentEl.focus(); }
  }

  // The diff view: shown when it's open; `open` opens it when it isn't.
  show(spec: Spec, open: boolean) {
    const changed = JSON.stringify(spec) !== JSON.stringify(this.spec);
    this.spec = spec;
    if (changed) for (const d of this.diffs) d.load();
    if (open && !this.diffs.length) void this.openDiff();
  }

  reloadDiff() { for (const d of this.diffs) d.load(); }

  async openDiff() {
    const ws = this.app.workspace;
    let leaf: WorkspaceLeaf = ws.getLeavesOfType(VIEW_DIFF)[0];
    if (!leaf) {
      // An empty tab takes it; otherwise it opens beside the note, on the side of the git panel.
      const recent = ws.getMostRecentLeaf();
      const before = ws.getLeavesOfType(VIEW_GIT)[0]?.getRoot() === ws.leftSplit;
      leaf = recent?.view.getViewType() === "empty" ? recent
        : recent ? ws.createLeafBySplit(recent, "vertical", before)
        : ws.getLeaf("split", "vertical");
      await leaf.setViewState({ type: VIEW_DIFF, active: false });
    }
    return leaf;
  }

  async focusDiff() {
    const leaf = await this.openDiff();
    await this.app.workspace.revealLeaf(leaf);
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    (leaf.view as DiffView).contentEl.focus();
  }
}
