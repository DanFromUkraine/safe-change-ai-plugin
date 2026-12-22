import { GitTargeted } from "../git-targeted.ts";


export default async function prepare(featureName: string) {
    const git = new GitTargeted(featureName);

    await git.createFeatureWorktree();
    await git.commit({
        message: `Storing all previous changes before making any new ones for the "${featureName}" feature`,
        baseDir: git.worktreePathname
    });
}
