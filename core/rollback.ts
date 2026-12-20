import { resolve } from "node:path";
import { Git } from "./git.ts";
import type { FinalizedSafeChange, Rework } from "./types.ts";

/** Shared guarded rollback for undo and rework. */
export async function rollback(
    git: Git,
    change: FinalizedSafeChange,
    rework?: Rework,
): Promise<void> {
    const repo = git.original.repo;
    const feature = git.requireFeature();
    const featurePath = resolve(git.original.directory, change.path);

    if (!change.finalizedState || change.prepareStash === undefined ||
        change.finalizeStash === undefined) {
        throw new Error("Missing undo state; refusing to discard changes");
    }
    if (await repo.raw(["symbolic-ref", "--short", "HEAD"]) !== change.originalBranch ||
        await repo.revparse(["HEAD"]) !== change.finalHead) {
        throw new Error("Original branch moved since finalize; refusing to undo");
    }
    if (resolve(await feature.repo.revparse(["--show-toplevel"])) !== featurePath ||
        await feature.repo.revparse(["--path-format=absolute", "--git-common-dir"]) !==
        await repo.revparse(["--path-format=absolute", "--git-common-dir"]) ||
        await feature.repo.raw(["symbolic-ref", "--short", "HEAD"]) !== change.featureBranch ||
        await feature.repo.revparse(["HEAD"]) !== change.loopEnd ||
        await repo.revparse([`refs/heads/${change.featureBranch}`]) !== change.loopEnd ||
        !(await feature.repo.status(["--untracked-files=all"])).isClean() ||
        await feature.repo.raw(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"])) {
        throw new Error("Feature worktree changed or contains files; refusing to remove it");
    }
    if (await git.worktreeFingerprint() !== change.finalizedState) {
        throw new Error("Original worktree changed since finalize; refusing to undo");
    }
    await repo.raw(["merge-base", "--is-ancestor", change.preMergeHead, change.finalHead]);
    await repo.raw(["merge-base", "--is-ancestor", change.loopEnd, change.finalHead]);

    const entries = await repo.raw(["stash", "list", "--format=%H"]);
    const present = new Set(entries.split("\n"));
    for (const oid of [change.prepareStash, change.finalizeStash]) {
        if (oid && !present.has(oid)) {
            throw new Error(`Saved user changes (${oid}) are missing from the stash`);
        }
    }
    if (change.prepareStash && change.finalizeStash) {
        const first = await git.stashPaths(change.prepareStash);
        const second = await git.stashPaths(change.finalizeStash);
        if ([...first].some((path) => second.has(path))) {
            throw new Error("Saved edits overlap; refusing to undo automatically");
        }
    }
    if (change.prepareStash && change.base !== change.preMergeHead) {
        const saved = await git.stashPaths(change.prepareStash);
        const committed = await repo.raw([
            "diff", "--no-renames", "--name-only", "-z", change.base, change.preMergeHead,
        ]);
        if (committed.split("\0").some((path) => saved.has(path))) {
            throw new Error("Saved edits overlap with later branch commits; refusing to undo");
        }
    }

    // Keep the merged result reachable before moving the original branch.
    if (rework) await git.createStoredWorktree(rework.branch, change.finalHead);

    // Keep an extra backup until the original edits have been restored.
    const backup = await git.takeStash(`undo ${change.featureBranch}`);
    const backupOid = backup ? await repo.revparse([backup]) : "";
    if (!(await repo.status(["--untracked-files=all"])).isClean()) {
        throw new Error(`Could not clean the original worktree; backup: ${backupOid}`);
    }

    try {
        await repo.raw(["reset", "--keep", change.preMergeHead]);
        if (change.prepareStash) {
            await repo.stash(["apply", "--index", change.prepareStash]);
        }
        if (change.finalizeStash) {
            // Stash --index cannot apply onto an index dirtied by the first stash.
            await repo.stash(["apply", change.finalizeStash]);
            const staged = await repo.raw([
                "diff", "--name-only", "-z",
                `${change.finalizeStash}^1`, `${change.finalizeStash}^2`,
            ]);
            const paths = staged.split("\0").filter(Boolean);
            if (paths.length) {
                await repo.raw([
                    "restore", "--staged", `--source=${change.finalizeStash}^2`,
                    "--", ...paths,
                ]);
            }
        }
        await repo.raw(["worktree", "remove", featurePath]);
        await repo.raw(["branch", "-D", change.featureBranch]);
    } catch (error) {
        throw new Error(
            `${rework ? "Rework" : "Undo"} incomplete; saved edits are still in the stash` +
                (backupOid ? ` (backup ${backupOid})` : "") +
                (rework ? `; preserved result: ${rework.path}` : "") +
                ". Inspect the repository before retrying",
            { cause: error },
        );
    }

    for (const oid of [change.prepareStash, change.finalizeStash, backupOid]) {
        await git.dropStash(oid);
    }
}
