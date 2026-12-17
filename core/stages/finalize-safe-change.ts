import { gitAt, takeStash, worktreeFingerprint } from "../utils.ts";
import type { FinalizedSafeChange, SafeChange } from "../types.ts";
import { resolve } from "node:path";

export async function finalizeSafeChange(
    change: SafeChange,
    directory: string = process.cwd(),
): Promise<FinalizedSafeChange> {
    const repo = gitAt(directory);
    const feature = gitAt(resolve(directory, change.path));

    if (!(await feature.status(["--untracked-files=all"])).isClean()) {
        throw new Error(
            `Feature worktree has uncommitted changes: ${change.path}`,
        );
    }

    const loopEnd = await feature.revparse(["HEAD"]);
    const stash = await takeStash(repo, `finalize ${change.featureBranch}`);

    await repo.raw(["switch", change.originalBranch]);

    const preMergeHead = await repo.revparse(["HEAD"]);

    try {
        await repo.merge(["--no-edit", change.featureBranch]);
    } catch (error) {
        let hasConflicts: boolean;
        try {
            hasConflicts = Boolean(await repo.raw(["ls-files", "-u", "-z"]));
        } catch {
            // Preserve the original merge error if detection itself fails.
            throw error;
        }
        if (!hasConflicts) throw error;

        try {
            await repo.raw(["merge", "--abort"]);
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
                await repo.stash(["apply", "--index", stash]);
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
            await repo.stash(["apply", "--index", stash]);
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
        finalHead: await repo.revparse(["HEAD"]),
        finalizeStash: stash ? await repo.revparse([stash]) : "",
        finalizedState: await worktreeFingerprint(repo),
    };
}
