# Smart Git

A [lazygit](https://github.com/jesseduffield/lazygit)-style git panel for Obsidian. It sits in the sidebar: files, branches, commits and stash in one view, usable with the keyboard or the mouse. Diffs open in a view beside your notes.

## Features

- **One panel**: a commit box (subject and description), then Files, Branches, Commits and Stash. Each list has lazygit's tabs (Worktrees, Submodules, Remotes, Tags, Reflog).
- **Colours, as lazygit's**: a file's two status letters are its staged (green) and unstaged (red) change; its name is green when staged and red when untracked or conflicted. A commit id is red on no remote yet, yellow when pushed, and green once it's in `main` or `master`. Banners say when a rebase or merge is under way, commits are copied, or diffs are against a ref.
- **Submodules**: step into one, commit, and step back out. A breadcrumb shows where you are. You can also init, update, sync and add them.
- **Diff view**: side by side when the pane is wide enough, otherwise unified (`s` picks one for good), with changed words highlighted and an optional whole-file view. Branches show as a commit graph.
- **Line-level staging**: click a line, shift-click or `v` for a range, `a` for a hunk, then `space` to stage or unstage and `d` to discard. In a commit, `space` moves the selected lines out of it.
- **Conflict resolution**: `Keep ours · Keep theirs · Keep both · Keep base` on every conflict. When the last one is picked, the file is staged and the panel offers to continue the merge or rebase.
- **History rewriting**: reword, squash, fixup, drop, edit, move commits up and down, amend an older commit, cherry-pick, revert, and reset. `z` undoes from the reflog, counting a whole rebase as one step. Anything destructive asks first.

## Keys

These are lazygit's defaults. Press `?` in the panel for the full list, or right-click any row for a menu of its actions.

| Key | Action |
| --- | --- |
| `j` `k` | move |
| `h` `l` / `1`–`4` | change list |
| `[` `]` | change tab |
| `/` | filter the list |
| `space` | stage / unstage, check out, apply |
| `enter` | open the diff, enter a submodule |
| `esc` | stop diffing against a ref, clear copied commits, leave the submodule |
| `c` | write the commit message |
| `p` `P` `f` | pull, push, fetch |
| `r` `s` `f` `d` | reword, squash, fixup, drop (on a commit) |
| `C` `V` | copy / paste for cherry-pick |
| `m` | continue or abort a merge or rebase |
| `z` | undo |

## Requirements

- Desktop [Obsidian](https://obsidian.md) 1.7.2 or newer. The plugin is desktop only, because it runs your system's `git`.
- `git` 2.32 or newer on your `PATH`. Check with `git --version`; on older versions, update git from your package manager or [git-scm.com](https://git-scm.com/downloads).
- A vault inside a git repository. Run `git init` in the vault folder if it isn't one yet.
- Git can't ask for passwords here. To push or pull over ssh, load your key into `ssh-agent`; over https, set up a credential helper (`git config --global credential.helper`).

## Installation

The plugin is not in the community directory yet. Install a release by hand:

1. Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/XicuM/obsidian-smart-git/releases/latest).
2. Put them in `<vault>/.obsidian/plugins/smart-git/`.
3. In **Settings → Community plugins**, reload the list and enable **Smart Git**.

To build from source instead: `npm install && npm run build`, then copy the same three files.

## Disclosures

- **Runs an external program:** the plugin does nothing on its own; every action runs your system's `git` in the vault's repository (and in submodules).
- **Network use:** the plugin opens no connections itself. Git talks to your remotes only when you pull, push or fetch, or when you update a submodule.
- **Files outside the vault:** it reads one optional file, `~/.config/herdr-app/settings.json`, only to borrow the Herdr app's "blocked" colour. Without it the theme's orange is used. It writes nothing outside the vault's repository.
- No telemetry, no ads, no account or payment.

## Credits

Ported from [Smart Git](https://github.com/XicuM/herdr-smart-git), the same panel for the Herdr desktop app. Inspired by [lazygit](https://github.com/jesseduffield/lazygit) (MIT, © Jesse Duffield). The graph lanes follow [herdr-git-graph](https://github.com/rabeeh-ta/herdr-git-graph) (MIT).

## License

[MIT](LICENSE)
