import { Git } from "../git.ts";
import type { FinalizedSafeChange } from "../types.ts";

/** Finalize a feature branch in the current repository. */
export async function finalize(branch: string): Promise<FinalizedSafeChange> {
    const git = await Git.forBranch(branch);
    if (git.state?.phase !== "prepared") throw new Error("No prepared safe change");
    const change = git.state.change;
    const feature = git.requireFeature();
    const repo = git.original.repo;
    try {
        if (!(await feature.repo.status(["--untracked-files=all"])).isClean()) {
            throw new Error(`Feature worktree has uncommitted changes: ${change.path}`);
        }

        const loopEnd = await feature.repo.revparse(["HEAD"]);
        const stash = await git.takeStash(`finalize ${change.featureBranch}`);

        await repo.raw(["switch", change.originalBranch]);
        git.original.branch = change.originalBranch;
        const preMergeHead = await repo.revparse(["HEAD"]);

        try {
            await repo.merge(["--no-ff", "--no-commit", change.featureBranch]);
            await repo.raw([
                "commit", "-m", `Merge safe change ${change.featureBranch}`,
                "--trailer", `Safe-Change-Feature: ${change.featureBranch}`,
                "--trailer", `Safe-Change-Pre-Merge: ${preMergeHead}`,
                "--trailer", `Safe-Change-Loop-End: ${loopEnd}`,
                ...(stash ? ["--trailer", `Safe-Change-Finalize-Stash: ${await repo.revparse([stash])}`] : []),
            ]);
        } catch (error) {
            let hasConflicts: boolean;
            try {
                hasConflicts = Boolean(await repo.raw(["ls-files", "-u", "-z"]));
            } catch {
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
                    `Merge completed; ${stash} was retained and requires manual restoration`,
                    { cause: error },
                );
            }
        }

        const finalizedState = await git.worktreeFingerprint();
        await repo.raw([
            "commit", "--amend", "--only", "--no-edit",
            "--trailer", `Safe-Change-Fingerprint: ${finalizedState}`,
        ]);
        git.state = { phase: "finalized", change: {
            ...change,
            loopEnd,
            preMergeHead,
            finalHead: await repo.revparse(["HEAD"]),
            finalizeStash: stash ? await repo.revparse([stash]) : "",
            finalizedState,
        } };
        return git.state.change;
    } catch (error) {
        await git.refresh();
        throw error;
    }
}
