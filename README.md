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

This plugin is desktop only. It runs your system's `git` (2.32 or newer). It can't type passwords for git: to push or pull over ssh, load your key into `ssh-agent`; over https, set up a credential helper.

## Credits

Ported from [Smart Git](https://github.com/XicuM/smart-git), the same panel for the Herdr desktop app. Inspired by [lazygit](https://github.com/jesseduffield/lazygit) (MIT, © Jesse Duffield). The graph lanes follow [herdr-git-graph](https://github.com/rabeeh-ta/herdr-git-graph) (MIT).

## License

[MIT](LICENSE)
