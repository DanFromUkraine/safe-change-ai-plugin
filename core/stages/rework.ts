import { Git } from "../git.ts";
import { rollback } from "../rollback.ts";

/** Preserve a finalized change for rework in the current repository. */
export async function rework(branch: string): Promise<string> {
    const git = await Git.forBranch(branch);
    const change = git.requireFinalized();
    const reworkBranch = `${branch}-rework`;
    const destination = git.storedWorktreePath(reworkBranch);
    if (reworkBranch === change.originalBranch || reworkBranch === change.featureBranch) {
        throw new Error("Rework branch must be a new branch");
    }
    try {
        await rollback(git, change, { path: destination, branch: reworkBranch });
    } catch (error) {
        await git.refresh();
        throw error;
    }
    return destination;
}
