import Git from "../git.ts";


export default async function applyChanges(featureName: string) {
    const git = new Git(featureName);

    git.commitOnWorktree(`Saving all changes for the ${featureName}`);
    // 
//    await git.stashChanges(`Storing all previous user's changes before merging "${featureName}" feature into ${git.originalSymbolicBranch}`);
 
}
