

Default scenario: 
Safe change basic explanation:

prepare safe change:
- Create new working tree
- Create new feature branch
- If there are any uncommited changes, then they should be commited with a meaningful message
< Launch code change loop />

finalize safe change:
- Go back to the original branch
- If there are any uncommited changes, then put them into stash and clean the working directory
- Merge feature branch into the original
- If there are merge conflicts, then abort the merge and fail with a clear error; if a stash was created, restore it first
- After a successful merge, apply any stashed changes (keeping the stash entry as a backup)

In the result, user should receive:
- a choice to review only changes from the code-change loop
- a choice to review all merged changes
- a choice to review original-branch commits made before the merge
- command to delete all agent's changes and return the original to the state before the merge. There should be no leftovers of past changes
- command to return the original branch to the state before the merge, however those agent's changes should not be deleted, but added to new working tree + new feature branch. User should immedietely receive the location where those changes are going to be placed

## OpenCode plugin

The `@safe-change/opencode` package is a server plugin for OpenCode V2. From this repository:

```sh
npm install
npm test --workspace @safe-change/opencode
npm publish --workspace @safe-change/opencode
```

Publishing requires access to the `@safe-change` npm scope. If it is not yours, change the name in `integrations/opencode/package.json` before publishing. The package builds its JavaScript and includes the required core code when packed.

Add the published package to your global `~/.config/opencode/opencode.jsonc` (or a project's `opencode.jsonc`):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@safe-change/opencode@0.1.0"]
}
```

Ask OpenCode to call `safe_change_prepare` with a worktree `path` and a new `branch`, make and commit the change in the returned worktree, then call `safe_change_finalize`. The agent then offers three Hunk reviews and controls the window for you:

| Choice | Agent tool call | Shows |
| --- | --- | --- |
| Agent changes | `safe_change_review({ range: "agent" })` | Commits made during the code-change loop |
| All merged changes | `safe_change_review({ range: "all" })` | The merged result, including preserved pre-existing edits |
| Original-branch changes | `safe_change_review({ range: "original" })` | Original-branch commits before the merge |

Reviews reuse one terminal window. Add a note with **c**, save with **Ctrl+S**, and tell OpenCode **review ready** while keeping Hunk open. The agent calls `safe_change_review_feedback` and saves the returned user notes. Capture is best-effort; switching ranges preserves notes but their anchors may refer to an earlier diff. Closing Hunk discards uncaptured notes.

Requires Linux, **Ghostty GTK >=1.4.0**, and **Hunk 0.25.0 or 0.26.0** in `PATH`, using the default local daemon environment. Runtime-tested locally with Hunk 0.25.0 and Ghostty 1.4.0, including linked worktrees, range switching, 262 user notes, and a 4096-byte note. Hunk 0.26.0 follows the source-verified contract; its runtime has not been tested here. **On 0.25.0, keep each note within 4096 UTF-8 bytes**: larger notes can disconnect the session from the daemon. The plugin checks snapshot consistency and preserves the previous capture on failure.

The Git fallbacks returned by `finalize` remain available when Hunk cannot launch. These commit-to-commit reviews exclude restored uncommitted edits. Hunk is checked only when requested, so its absence does not prevent the Git lifecycle.

After review, choose an outcome:

- **Keep:** leave the merged result as it is.
- `safe_change_undo` removes the merged change and the original feature worktree.
- `safe_change_rework` takes a new `path` (outside the existing worktrees) and a new `branch`; it restores the original branch to its pre-merge state while keeping the merged result at that path for further work. It returns the new worktree location. The original feature worktree is removed.

Both operations refuse to run if either checkout has changed since finalization. Only one change at a time is tracked per project. The rework branch starts at the merged commit, so it also includes any pre-existing edits committed during `prepare` and other original-branch commits made before the merge.
