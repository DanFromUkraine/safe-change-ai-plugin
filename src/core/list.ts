import { readdir } from "node:fs/promises";
import { BASE_STORAGE_LOCATION, WORKTREE_SUFFIX } from "../constants.ts";
import { removeSuffix } from "../utils.ts";
import { GitTargetless } from "../git-targetless.ts";


interface StorageItem {
    name: string;
    featureName: string;
    isCorrupted: boolean;
}

interface Feature {
    name: string;
    worktreePathname: string;
    worktreeName: string;
    branchName: string;
    HEAD: string;
    originBranch: string;
    originCommitRef: string;
    commits: Array<{
        ref: string;
        message: string;
    }>;
}

export default async function list() {
    const git = new GitTargetless();

    const fsEntries = await readdir(BASE_STORAGE_LOCATION, {
        withFileTypes: true,
    })

    const fsItems: StorageItem[] = fsEntries.map(item => {
        const { parseSuccess, result } = removeSuffix({ entry: item.name, suffix: WORKTREE_SUFFIX })
        return {
            name: item.name,
            featureName: result,
            isCorrupted: !item.isDirectory() || !parseSuccess
        }
    })
    const pluginWorktrees = await git.listPluginWorktrees();
    const pluginBranches = await git.listPluginBranches();

    const features: Feature[] = [];
    const fsArtefacts: string[] = [];

    for (let i = 0; i < Math.max(fsItems.length, pluginWorktrees.length, pluginBranches.length); i++) {

    }
}


