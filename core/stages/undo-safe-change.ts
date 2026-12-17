import { isAbsolute, relative, resolve, sep } from "node:path";import { gitAt, takeStash, worktreeFingerprint } from "../utils.ts";
import type { FinalizedSafeChange } from "../types.ts";
import type { SimpleGit } from "simple-git";

async function stashPaths(repo: SimpleGit, oid: string): Promise<Set<string>> {
    const tracked = await repo.raw([
        "diff-tree", "--no-renames", "--no-commit-id", "--name-only",
        "-r", "-z", `${oid}^1`, oid,
    ]);
    let untracked = "";
    try {
        untracked = await repo.raw(["ls-tree", "-r", "--name-only", "-z", `${oid}^3`]);
    } catch {
        // A stash without untracked files has no third parent.
    }
    return new Set((tracked + untracked).split("\0").filter(Boolean));
}

async function dropStash(repo: SimpleGit, oid: string): Promise<void> {
    if (!oid) return;
    const entries = await repo.raw(["stash", "list", "--format=%gd %H"]);
    const entry = entries.split("\n").find((line) => line.endsWith(` ${oid}`));
    if (entry) await repo.stash(["drop", entry.split(" ")[0]!]);
}

type Rework = { path: string; branch: string };

function within(root: string, path: string): boolean {
    const offset = relative(root, path);
    return !offset || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
}

/** Move the finalized result to a new branch and worktree before restoring the original checkout. */
export async function reworkSafeChange(
    change: FinalizedSafeChange,
    path: string,
    branch: string,
    directory: string = process.cwd(),
): Promise<string> {
    const destination = resolve(directory, path);
    if (within(resolve(directory), destination) ||
        within(resolve(directory, change.path), destination)) {
        throw new Error("Rework worktree must be outside the original and feature worktrees");
    }
    if (branch === change.originalBranch || branch === change.featureBranch) {
        throw new Error("Rework branch must be a new branch");
    }
    await rollbackSafeChange(change, directory, { path: destination, branch });
    return destination;
}

/** Remove the finalized change and its worktree, restoring the user's saved edits. */
export async function undoSafeChange(
    change: FinalizedSafeChange,
    directory: string = process.cwd(),
): Promise<void> {
    await rollbackSafeChange(change, directory);
}

async function rollbackSafeChange(
    change: FinalizedSafeChange,
    directory: string,
    rework?: Rework,
): Promise<void> {
    const repo = gitAt(directory);
    const featurePath = resolve(directory, change.path);
    const feature = gitAt(featurePath);

    if (!change.finalizedState || change.prepareStash === undefined ||
        change.finalizeStash === undefined) {
        throw new Error("Missing undo state; refusing to discard changes");
    }
    if (await repo.raw(["symbolic-ref", "--short", "HEAD"]) !== change.originalBranch ||
        await repo.revparse(["HEAD"]) !== change.finalHead) {
        throw new Error("Original branch moved since finalize; refusing to undo");
    }
    if (resolve(await feature.revparse(["--show-toplevel"])) !== featurePath ||
        await feature.revparse(["--path-format=absolute", "--git-common-dir"]) !==
        await repo.revparse(["--path-format=absolute", "--git-common-dir"]) ||
        await feature.raw(["symbolic-ref", "--short", "HEAD"]) !== change.featureBranch ||
        await feature.revparse(["HEAD"]) !== change.loopEnd ||
        await repo.revparse([`refs/heads/${change.featureBranch}`]) !== change.loopEnd ||
        !(await feature.status(["--untracked-files=all"])).isClean() ||
        await feature.raw(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"])) {
        throw new Error("Feature worktree changed or contains files; refusing to remove it");
    }
    if (await worktreeFingerprint(repo) !== change.finalizedState) {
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
        const first = await stashPaths(repo, change.prepareStash);
        const second = await stashPaths(repo, change.finalizeStash);
        if ([...first].some((path) => second.has(path))) {
            throw new Error("Saved edits overlap; refusing to undo automatically");
        }
    }
    if (change.prepareStash && change.base !== change.preMergeHead) {
        const saved = await stashPaths(repo, change.prepareStash);
        const committed = await repo.raw([
            "diff", "--no-renames", "--name-only", "-z", change.base, change.preMergeHead,
        ]);
        if (committed.split("\0").some((path) => saved.has(path))) {
            throw new Error("Saved edits overlap with later branch commits; refusing to undo");
        }
    }

    // Keep the merged result reachable before moving the original branch.
    if (rework) {
        await repo.raw(["worktree", "add", "--detach", rework.path, change.finalHead]);
        try {
            await gitAt(rework.path).raw(["switch", "-c", rework.branch]);
        } catch (error) {
            try {
                await repo.raw(["worktree", "remove", rework.path]);
            } catch (cleanupError) {
                throw new Error(
                    `Could not create rework branch; inspect the worktree at ${rework.path}`,
                    { cause: cleanupError },
                );
            }
            throw error;
        }
    }

    // Keep an extra backup until the original edits have been restored.
    const backup = await takeStash(repo, `undo ${change.featureBranch}`);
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
        await dropStash(repo, oid);
    }
}
