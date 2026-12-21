import { ERRORS } from "../constants.ts";
import Git from "../git.ts";

export default async function applyChanges(featureName: string) {
    const git = new Git(featureName);
    const lastCommitRef = await git.commit({
        message: `Saving all changes for the ${featureName}`,
        baseDir: git.worktreePathname
    });
    const fallbackCommitRef = await git.getCurrCommitHash(git.worktreePathname);

    

    const { stashWriteSuccess, ref: stashRef } = await git.createStash();

    if (stashWriteSuccess) {
        const mergeConflicts = await git.applyStash({ ref: stashRef, baseDir: git.worktreePathname })
        if (mergeConflicts)
            throw ERRORS.TEMP;

        await git.hardReset({ ref: lastCommitRef ? lastCommitRef : fallbackCommitRef, baseDir: git.worktreePathname })
    }

    // await git.stashChanges(`Storing all previous user's changes before merging "${featureName}" feature into ${git.originalSymbolicBranch}`);

}
