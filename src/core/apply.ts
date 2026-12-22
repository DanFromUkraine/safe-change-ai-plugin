import { GitTargeted } from "../git-targeted.ts";
import { getBranchName, readSafe } from "../utils.ts";

export default async function applyChanges(featureName: string) {
    const git = new GitTargeted(featureName);
    await git.initMetadata();
    const readyToCreateMergeCommit = await git.canCreateMergeCommit();

    if (readyToCreateMergeCommit) {
        await git.commit({
            message: `Resolved conflicts when merging ${getBranchName(featureName)} into ${git.originalSymbolicBranch}`,
            baseDir: git.worktreePathname
        })
    } else {
        await git.commit({
            message: `Saving all changes for the ${featureName}`,
            baseDir: git.worktreePathname
        });
    }
    const { stashWriteSuccess, ref: stashRef } = await git.createStash();

    await git.merge({ baseDir: git.worktreePathname, target: readSafe(git.originalSymbolicBranch), strategy: "normal" });

    if (stashWriteSuccess) {
        await git.applyStash({ ref: stashRef, baseDir: git.worktreePathname });
        await git.hardReset({ ref: "HEAD", baseDir: git.worktreePathname });
    }

    const currDir = process.cwd();
    if (stashWriteSuccess) {
        await git.hardReset({ baseDir: currDir, ref: "HEAD" })
        await git.merge({ baseDir: currDir, target: git.worktreePathname, strategy: "squash" });
        await git.applyStash({ baseDir: currDir, ref: stashRef })
    } else {
        await git.merge({ baseDir: currDir, target: git.worktreePathname, strategy: "squash" });
    }
    await git.fullCleanup()
}
