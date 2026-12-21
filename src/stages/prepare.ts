import Git from "../git.ts";


export default async function prepare(featureName: string) {
    const git = new Git(featureName); 

    await git.createFeatureWorktree();
    await git.commit({
        message: `Storing all previous changes before making any new ones for the "${featureName}" feature`,
        baseDir: git.worktreePathname
    });
}
