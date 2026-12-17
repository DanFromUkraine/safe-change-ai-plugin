import { gitAt, takeStash } from "../utils.ts";
import type { SafeChange } from "../types.ts";
import { resolve } from "node:path";

export async function prepareSafeChange(
    path: string,
    featureBranch: string,
    directory: string = process.cwd(),
): Promise<SafeChange> {
    const repo = gitAt(directory);
    const originalBranch = await repo.raw(["symbolic-ref", "--short", "HEAD"]);
    const base = await repo.revparse(["HEAD"]);

    await repo.raw(["worktree", "add", "-b", featureBranch, path, base]);

    const feature = gitAt(resolve(directory, path));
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
