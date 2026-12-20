import { Git } from "../git.ts";
import type { SafeChange } from "../types.ts";

/** Prepare a safe change in the current repository using its feature branch name. */
export async function prepare(branch: string): Promise<SafeChange> {
    const git = await Git.current();
    if (git.state) throw new Error("A safe change is already active");
    let path: string | undefined;
    let stash: string | undefined;
    try {
        const originalBranch = await git.requireBranch(git.original);
        const base = await git.original.repo.revparse(["HEAD"]);

        path = await git.createStoredWorktree(branch, base);
        const feature = await Git.createCheckout(path);
        git.feature = feature;

        stash = await git.takeStash(`prepare ${branch}`);
        const prepareStash = stash ? await git.original.repo.revparse([stash]) : "";
        if (stash) {
            await feature.repo.stash(["apply", stash]);
            await feature.repo.raw(["add", "-A"]);
            await feature.repo.commit(`chore: preserve pre-existing changes on ${branch}`);
        }
        await feature.repo.raw([
            "commit", ...(stash
                ? ["--amend", "--only", "--no-edit"]
                : ["--allow-empty", "-m", `chore: mark safe change ${branch}`]),
            "--trailer", `Safe-Change-Feature: ${branch}`,
            "--trailer", `Safe-Change-Original: ${originalBranch}`,
            "--trailer", `Safe-Change-Base: ${base}`,
            ...(prepareStash ? ["--trailer", `Safe-Change-Prepare-Stash: ${prepareStash}`] : []),
        ]);

        git.state = { phase: "prepared", change: {
            originalBranch,
            featureBranch: branch,
            path,
            base,
            loopStart: await feature.repo.revparse(["HEAD"]),
            prepareStash,
        } };
        return git.state.change;
    } catch (error) {
        await git.refresh();
        if (path) {
            let stashReference = stash;
            if (stash) {
                try {
                    const oid = await git.original.repo.revparse([stash]);
                    if (oid) stashReference = `${stash} (${oid})`;
                } catch {
                    // Keep the selector reference if the commit id cannot be looked up.
                }
            }
            const retained = [`retained worktree: ${path}`];
            if (stashReference) retained.push(`retained stash: ${stashReference}`);
            const detail = error instanceof Error ? error.message.trim() : String(error);
            throw new Error(
                `Prepare failed after partial setup; ${retained.join("; ")}. ` +
                    "Backups were not removed; inspect the repository before retrying" +
                    (detail ? `: ${detail}` : ""),
                { cause: error },
            );
        }
        throw error;
    }
}
