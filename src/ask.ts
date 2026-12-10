// Dialogs, as smart-git's ask.js: a menu of choices (each with a key), a text input, a yes/no.
// Each resolves null when dismissed.
import { App, Modal, Setting } from "obsidian";

// Dialogs still open: a new action closes them (as dismissed) rather than waiting on them.
const open = new Set<Modal>();
export const cancelAsks = () => { const was = open.size > 0; for (const m of [...open]) m.close(); return was; };

export interface Item<T> { key: string; label: string; value: T; danger?: boolean; hint?: string }

class Ask<T> extends Modal {
  result: T | null = null;
  constructor(app: App, private spec: { title: string; detail?: string; items?: Item<T>[]; input?: { value?: string; placeholder?: string }; description?: string }, private done: (v: T | null) => void) {
    super(app);
  }
  onOpen() {
    const { contentEl, spec } = this;
    open.add(this);
    this.setTitle(spec.title);
    contentEl.addClass("smart-git-ask");
    if (spec.detail) contentEl.createEl("p", { text: spec.detail, cls: "smart-git-detail" });
    if (spec.items) {
      for (const it of spec.items) {
        const b = contentEl.createEl("button", { cls: "smart-git-choice" + (it.danger ? " mod-warning" : "") });
        b.createSpan({ text: it.key, cls: "smart-git-key" });
        b.createSpan({ text: it.label });
        if (it.hint) b.title = it.hint;
        b.onclick = () => this.pick(it.value);
      }
      // A choice's key picks it, as in lazygit's menus.
      this.scope.register(null, null, (e) => {
        const it = spec.items.find((i) => i.key === e.key || (i.key === "enter" && e.key === "Enter"));
        if (!it) return true;
        this.pick(it.value);
        return false;
      });
      return;
    }
    const input = contentEl.createEl("input", { type: "text", cls: "smart-git-input", value: spec.input?.value ?? "", placeholder: spec.input?.placeholder ?? "" });
    let body: HTMLTextAreaElement = null;
    if (spec.description !== undefined) body = contentEl.createEl("textarea", { cls: "smart-git-input", text: spec.description, placeholder: "Description" });
    new Setting(contentEl).addButton((b) => b.setButtonText("OK").setCta().onClick(() => this.pick({ text: input.value, description: body?.value ?? "" } as T)));
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); this.pick({ text: input.value, description: body?.value ?? "" } as T); } });
    window.setTimeout(() => { input.focus(); input.select(); }, 0);
  }
  pick(v: T) { this.result = v; this.close(); }
  onClose() { open.delete(this); this.contentEl.empty(); this.done(this.result); }
}

export const ask = <T>(app: App, title: string, items: Item<T>[], detail?: string) =>
  new Promise<T | null>((r) => new Ask<T>(app, { title, items, detail }, r).open());

export const input = (app: App, title: string, opts: { value?: string; placeholder?: string; detail?: string; description?: string } = {}) =>
  new Promise<{ text: string; description: string } | null>((r) => new Ask<{ text: string; description: string }>(app, { title, detail: opts.detail, input: opts, description: opts.description }, r).open());

export const confirm = async (app: App, title: string, detail: string, label: string, danger = true) =>
  Boolean(await ask(app, title, [{ key: "enter", label, value: true, danger }], detail));
