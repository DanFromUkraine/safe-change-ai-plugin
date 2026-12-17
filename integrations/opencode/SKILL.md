---
name: Safe Change for OpenCode
description: Isolate, merge, review, undo, or rework an agent code change with the Safe Change plugin for OpenCode.
---

# Safe Change for OpenCode

Use this skill with OpenCode V2 when the `@safe-change/opencode` plugin is loaded and a code change should be isolated in a Git worktree. Use the `safe_change_*` tools for lifecycle operations instead of manually reproducing their worktree, stash, merge, or rollback steps.

The plugin tracks one safe change per project. Do not run its lifecycle tools concurrently or prepare a second change while one is active.

## 1. Prepare

Before making any task edits, call `safe_change_prepare` with:

- `path`: a new worktree path, absolute or relative to the project root. Prefer a location outside the current checkout.
- `branch`: a new feature branch name.

The tool creates the branch and worktree. Any pre-existing tracked or untracked edits are preserved in a commit in the feature worktree; do not describe that commit as part of the agent's work.

After preparation, work only in the returned feature worktree. Implement and test the requested change there, then commit all task changes. Do not edit or merge into the original checkout during this loop.

## 2. Finalize and review

Call `safe_change_finalize` with `{}` only after the feature worktree is clean and all intended changes are committed. Finalization refuses a dirty feature worktree.

The tool merges the feature branch into the original branch and restores edits that appeared in the original checkout during the loop. Those restored uncommitted edits remain separate from the merge.

If the merge conflicts, the tool aborts it and restores saved edits when possible. Report the exact error; do not call `undo` or `rework`, because they require a successful finalization.

After a successful merge, offer these choices and call `safe_change_review` with the user's selected `range`:

- **Agent changes** (`agent`) shows commits made after preparation.
- **All merged changes** (`all`) also includes preserved pre-existing edits and other commits included in the merge.
- **Original-branch changes** (`original`) shows commits made independently on the original branch before the merge.

Control Hunk yourself; do not ask the user to copy commands. The tool opens a Ghostty window and reuses it when switching ranges. If Hunk is unavailable, report the error and offer the returned Git fallback. Do not retry a failed launch automatically: a window may already be open.

Tell the user to keep Hunk open, add notes with `c` / `Ctrl+S`, and return to OpenCode with **review ready**. Then call `safe_change_review_feedback` before undo or rework. Capture is best-effort; report failures and stale snapshots explicitly. A closed or disconnected window's uncaptured notes cannot be retrieved by the plugin. Hunk 0.25.0 requires each note to fit within 4096 UTF-8 bytes.

Switching ranges preserves notes, whose older anchors may refer to another diff. The capture range records where feedback was read, not where every note originated. No notes returned does not mean approval; ask the user which outcome they want.

Inspect restored uncommitted edits separately with Git status and the appropriate staged or unstaged diff.

## 3. Choose the outcome

Follow the user's requested outcome; never use `undo` or `rework` as routine cleanup.

- **Keep:** make no further lifecycle call. Leave the merged result untouched.
- **Undo:** call `safe_change_undo` with `{}` to remove the finalized agent change, restore the original checkout to its pre-merge state, and remove the original feature branch and worktree.
- **Rework:** call `safe_change_rework` with a new `path` and new `branch`. The path must be outside both the original and feature worktrees. This restores the original branch to its pre-merge state while preserving the merged result in the new branch and worktree. Continue rework at the returned location.

Call `undo` or `rework` only after finalization and before changing either checkout. Both operations refuse to proceed if the original or feature checkout has changed or if saved edits cannot be restored safely. On refusal, preserve the repository state and report the exact error instead of forcing a reset, worktree removal, or stash operation.
