import { git, takeStash } from "../utils.ts";
import type { FinalizedSafeChange, SafeChange } from "../types.ts";

export async function finalizeSafeChange(
    change: SafeChange,
): Promise<FinalizedSafeChange> {
    const repo = git();
    const feature = repo.at(change.path);

    if (await feature.run("status --porcelain --untracked-files=all")) {
        throw new Error(
            `Feature worktree has uncommitted changes: ${change.path}`,
        );
    }

    const loopEnd = await feature.run("rev-parse HEAD");
    const stash = await takeStash(repo, `finalize ${change.featureBranch}`);

    await repo.run("switch", change.originalBranch);

    const preMergeHead = await repo.run("rev-parse HEAD");

    try {
        await repo.run("merge --no-edit", change.featureBranch);
    } catch (error) {
        let hasConflicts: boolean;
        try {
            hasConflicts = Boolean(await repo.run("ls-files -u -z"));
        } catch {
            // Preserve the original merge error if detection itself fails.
            throw error;
        }
        if (!hasConflicts) throw error;

        try {
            await repo.run("merge --abort");
        } catch (abortError) {
            throw new Error(
                "Merge conflicted and could not be aborted; " +
                    "resolve or abort the merge manually" +
                    (stash ? ` (${stash} was retained as a backup)` : ""),
                { cause: abortError },
            );
        }

        if (stash) {
            try {
                await repo.run("stash apply --index", stash);
            } catch (restoreError) {
                throw new Error(
                    `Merge conflicted and was aborted, but ${stash} ` +
                        "could not be restored; it was retained and requires " +
                        "manual restoration",
                    { cause: restoreError },
                );
            }
        }

        throw new Error(
            `Merge of ${change.featureBranch} into ${change.originalBranch} ` +
                "hit conflicts and was aborted",
            { cause: error },
        );
    }

    if (stash) {
        try {
            await repo.run("stash apply --index", stash);
        } catch (error) {
            throw new Error(
                `Merge completed; ${stash} was retained ` +
                    "and requires manual restoration",
                { cause: error },
            );
        }
    }

    return {
        ...change,
        loopEnd,
        preMergeHead,
        finalHead: await repo.run("rev-parse HEAD"),
    };
}
