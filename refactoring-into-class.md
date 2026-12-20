# Refactoring into a stateful `Git` class

## Goal

Introduce one `Git` class that owns the repository context and the active
safe-change state. Methods read shared context through `this` instead of passing
`directory`, `SimpleGit`, and the previous operation's result through multiple
functions.

This document is a proposal based on the current source, not an implementation.

## Current structure

- `core/utils.ts` mixes client creation, worktree creation, stash operations,
  filesystem checks, and worktree fingerprinting.
- `prepareSafeChange()` creates the original and feature clients and returns
  `SafeChange`.
- `finalizeSafeChange()` recreates those clients, consumes `SafeChange`, and
  returns `FinalizedSafeChange`.
- `undoSafeChange()` and `reworkSafeChange()` pass that result and the directory
  into a shared `rollbackSafeChange()`.
- `integrations/opencode/tools.ts` persists `{ phase, change }`, owns project
  locking and permissions, and passes the stored state back into each stage.
- Hunk review consumes the saved commit boundaries from `FinalizedSafeChange`.

The main simplification is to give this lifecycle one owner, rather than merely
turning the existing utilities into static methods.

## Proposed ownership

One `Git` instance represents one safe-change lifecycle in an original checkout.
It owns:

- The original checkout's absolute directory and `SimpleGit` client.
- The feature checkout's directory and client once available.
- The last observed branch for each checkout.
- The lifecycle state: idle, prepared, or finalized.

Original and feature worktrees exist simultaneously. There must be two explicit
checkout contexts, not one mutable “current directory” that methods silently
switch between. Creating a feature worktree does not change `process.cwd()` or
the original client's directory.

Use plain internal objects for these contexts; a second class hierarchy is
unnecessary.

### State model

Keep the existing `SafeChange` and `FinalizedSafeChange` data contracts.
Move the persisted `State` union from the integration into `core/types.ts`, under
a lifecycle-specific name such as `SafeChangeState`.

Conceptually:

```ts
type SafeChangeState =
    | { phase: "prepared"; change: SafeChange }
    | { phase: "finalized"; change: FinalizedSafeChange };

// Internal checkout context; never persisted.
type Checkout = {
    directory: string;
    repo: SimpleGit;
    branch: string | null;
};
```

An absent lifecycle state means idle. Keep lifecycle data in one private
`this.state`, with `this.original` and an optional `this.feature` holding runtime
checkout contexts. Avoid copying `base`, stash IDs, and commit boundaries into
additional class fields.

Distinguish these two meanings of “branch”:

- `checkout.branch`: last observed actual branch; `null` for detached HEAD.
- `state.change.originalBranch` / `featureBranch`: historical expectations
  recorded by the lifecycle.

Refreshing a checkout must never overwrite those historical expectations.

## Proposed public API

```ts
const git = await Git.open(directory);
await git.prepare("agent");
await git.finalize();
await git.undo();
```

For separate tool calls:

```ts
const git = await Git.open(directory, savedState);
await git.finalize();
const nextState = git.snapshot();
```

Methods:

- `Git.open(directory, savedState?)`: establish runtime contexts and restore
  lifecycle data without modifying the repository.
- `prepare(branch)`: create the feature worktree and record prepared state.
- `finalize()`: merge the prepared change and record finalized state.
- `undo()`: restore saved user edits and clear state after success.
- `rework(branch)`: preserve the result in a new worktree, restore the original
  checkout, clear state, and return the destination path.
- `snapshot()`: return a detached plain-data snapshot for storage and review.
- `storedWorktreePath(branch)`: validate the name and compute the destination
  without filesystem writes, so integrations can request permissions first.

Stage methods enforce their required phase. Callers no longer pass `change`
between operations. Snapshots remain necessary at persistence and review
boundaries, where they are useful data rather than plumbing.

## Migration of `utils.ts`

| Existing function | Planned location / responsibility |
| --- | --- |
| `gitAt(directory)` | Private client factory in `core/git.ts`; preserve existing environment configuration. |
| `createStoredWorktree(directory, branch, startPoint)` | Private instance method using the original context and the shared destination calculation. |
| `takeStash(repo, label)` | Private instance method using the original client; all current callers stash the original checkout. |
| `stashPaths(repo, oid)` | Private instance method using the original client. |
| `dropStash(repo, oid)` | Private instance method using the original client and lookup by commit ID. |
| `worktreeFingerprint(repo)` | Private instance method for the original worktree, resolving its repository root as the current implementation does. |
| `validateName(name)` | Retain as a small pure helper, used by destination calculation and worktree creation. |
| `within(root, path)` | Retain as a pure helper; it has no dependency on lifecycle state. |

Keep `utils.ts` for genuinely context-free helpers. Do not make a helper stateful
only because the rest of the implementation moves into a class.

Preserve `takeStash()`'s current selector behavior during the mechanical move.
Persisted stash references remain commit IDs, and deletion still resolves the
current selector from the ID.

## File structure

```text
core/
  git.ts                     # Git class, lifecycle methods, private Git helpers
  types.ts                   # Existing data types and SafeChangeState
  utils.ts                   # Small pure helpers
  stages/
    prepare-safe-change.ts   # Temporary compatibility wrapper
    finalize-safe-change.ts  # Temporary compatibility wrapper
    undo-safe-change.ts      # Temporary compatibility wrappers
  hunk-integration/          # Consumes lifecycle snapshots
```

Initially put the class and its methods in `core/git.ts`. Avoid prototype
assignment, mixins, inheritance, or functions with an explicit `this` parameter
just to preserve the old file split.

Keep methods grouped into public lifecycle operations and private helpers.
Extract a private helper only when it names a meaningful operation or removes
duplication; avoid replacing the current call chain with many trivial methods.

The stage files can temporarily delegate to `Git` while preserving existing
imports and return shapes. Once production consumers and tests use the class,
remove wrappers if those imports do not need compatibility support. Decide that
from actual consumers before deleting them.

## State freshness and failures

Git remains the source of truth for live checkout state:

1. Read the actual branch when opening a context and refresh it at operation
   boundaries where branch identity matters.
2. Update cached branch information only after a successful switch. If an
   operation fails after Git mutations, refresh or invalidate the observation.
3. Keep the existing live HEAD, worktree, branch, stash, and fingerprint checks
   before rollback; cached fields cannot replace them.
4. Preserve the existing rejection of detached HEAD during prepare. Loading a
   context can represent detached HEAD without inventing a branch name.
5. Publish prepared/finalized state only after that operation fully succeeds.
   Clear state only after successful undo/rework.
6. Preserve backup references and actionable errors on partial failure.
   Keeping the old lifecycle state does not imply the repository was rolled back;
   retries must recheck the actual checkout.

Do not silently change directory semantics during the move: retain the supplied
checkout directory as the base for stored-worktree paths, and resolve the actual
repository root where fingerprinting needs it. Any decision to require or
normalize all calls to the root should be a separate behavior change.

## Integration boundary

Within the existing project lock, each operation loads the saved snapshot,
constructs `Git`, calls the relevant method, and persists the next snapshot.
This supports separate tool calls and process restarts without a global singleton.

Keep the existing `{ phase, change }` storage shape so prepared and finalized
records remain readable. Persist data only, never `SimpleGit` clients or class
instances.

Permissions, storage, project locking, and tool response formatting stay owned
by the integration. Destination calculation must be available before mutation.
Hunk continues to receive finalized snapshots with the same commit boundaries.

## Implementation sequence

1. **Establish the baseline.** Run the current lifecycle and integration tests;
   record any pre-existing failures before moving code.
2. **Introduce ownership.** Add `Git`, checkout contexts, the shared state type,
   `open()`, and `snapshot()`. Preserve the existing storage representation.
3. **Move Git utilities.** Transfer the state-dependent helpers without changing
   command ordering, flags, filesystem checks, or error behavior.
4. **Move lifecycle operations.** Move prepare, finalize, and shared rollback
   logic into instance methods. Keep undo and rework on the same rollback path.
5. **Adapt consumers.** Replace repeated stage arguments with class calls;
   preserve permission checks, persistence timing, and Hunk inputs.
6. **Finish migration.** Update lifecycle tests to exercise the class directly,
   resolve wrapper compatibility, and remove redundant imports and code.

## Verification and completion criteria

During implementation, run:

- `npx tsc --noEmit`.
- `npm test` for the configured build, plugin, and Hunk suites.
- The lifecycle suite separately: `tests/safe-change.test.ts` is currently not
  included in `npm test`. On a Node version supporting the project's TypeScript
  execution, use `node --test tests/safe-change.test.ts`.

Preserve existing scenarios: staged/untracked edit restoration, concurrent user
commits, merge conflict abort, occupied worktree paths, undo refusal after edits,
stash overlap checks, and rework preservation.

Add focused coverage for the newly introduced state boundary:

- Restore a prepared snapshot into a new instance and finalize it.
- Restore a finalized snapshot and undo/rework it.
- Detect external branch/HEAD changes despite cached checkout information.
- Keep original and feature contexts distinct.
- Reject invalid lifecycle transitions before mutation.
- Ensure returned snapshots cannot mutate the instance's internal state.

The refactoring is complete when lifecycle calls no longer pass repository
context or previous results between stages, persisted snapshots remain
compatible, and the existing Git behavior passes the regression suites.
