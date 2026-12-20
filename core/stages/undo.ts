import { Git } from "../git.ts";
import { rollback } from "../rollback.ts";

/** Undo a finalized feature branch in the current repository. */
export async function undo(branch: string): Promise<void> {
    const git = await Git.forBranch(branch);
    const change = git.requireFinalized();
    try {
        await rollback(git, change);
    } catch (error) {
        await git.refresh();
        throw error;
    }
}
