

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
- command to review only changes from launch code change loop
- command to review all changes
- Command to view those changes that were applied after creation of feature branch, but before merge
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

Ask OpenCode to call `safe_change_prepare` with a worktree `path` and a new `branch`, make and commit the change in the returned worktree, then call `safe_change_finalize`. It returns Git commands to inspect the merged commits. After finalization, choose one:

- `safe_change_undo` removes the merged change and the original feature worktree.
- `safe_change_rework` takes a new `path` (outside the existing worktrees) and a new `branch`; it restores the original branch to its pre-merge state while keeping the merged result at that path for further work. It returns the new worktree location. The original feature worktree is removed.

Both operations refuse to run if either checkout has changed since finalization. Only one change at a time is tracked per project. The rework branch starts at the merged commit, so it also includes any pre-existing edits committed during `prepare` and other original-branch commits made before the merge.
