import { createStoredWorktree, gitAt, takeStash } from "../utils.ts";
import type { SafeChange } from "../types.ts";

export async function prepareSafeChange(
    featureBranch: string,
    directory: string = process.cwd(),
): Promise<SafeChange> {
    const repo = gitAt(directory);
    const originalBranch = await repo.raw(["symbolic-ref", "--short", "HEAD"]);
    const base = await repo.revparse(["HEAD"]);

    const path = await createStoredWorktree(directory, featureBranch, base);

    const feature = gitAt(path);
    const stash = await takeStash(repo, `prepare ${featureBranch}`);

    if (stash) {
        await feature.stash(["apply", stash]);
        await feature.raw(["add", "-A"]);
        await feature.commit(
            `chore: preserve pre-existing changes on ${featureBranch}`,
        );
    }

    return {
        originalBranch,
        featureBranch,
        path,
        base,
        loopStart: await feature.revparse(["HEAD"]),
        prepareStash: stash ? await repo.revparse([stash]) : "",
    };
}
