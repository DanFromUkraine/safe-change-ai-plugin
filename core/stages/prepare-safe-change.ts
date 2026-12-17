import { git, takeStash } from "../utils.ts";
import type { SafeChange } from "../types.ts";

export async function prepareSafeChange(
    path: string,
    featureBranch: string,
): Promise<SafeChange> {
    const repo = git();
    const originalBranch = await repo.run("symbolic-ref --short HEAD");
    const base = await repo.run("rev-parse HEAD");

    await repo.run("worktree add -b", featureBranch, path, base);

    const feature = repo.at(path);
    const stash = await takeStash(repo, `prepare ${featureBranch}`);

    if (stash) {
        await feature.run("stash apply", stash);
        await feature.run("add -A");
        await feature.run(
            "commit -m",
            `chore: preserve pre-existing changes on ${featureBranch}`,
        );
    }

    return {
        originalBranch,
        featureBranch,
        path,
        base,
        loopStart: await feature.run("rev-parse HEAD"),
    };
}
