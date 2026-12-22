import { simpleGit } from "simple-git";
import { BRANCH_SUFFIX, ERRORS } from "./constants.ts";
import { readSafe, parseWorktreeListOutput, removeSuffix, validateNaming } from "./utils.ts";



export class GitTargetless {
    async readMetadataFromHEAD(baseDir?: string) {
        const git = simpleGit(baseDir === undefined ? {} : { baseDir });

        const currSymbolicBranch = (await git.cmd`branch --show-current`).trim();
        const currCommitHash = (await git.cmd`rev-parse HEAD`).trim();

        return {
            branch: readSafe(currSymbolicBranch),
            hash: readSafe(currCommitHash)
        };
    }

    async assertNoConflicts(baseDir?: string) {
        const git = simpleGit(baseDir === undefined ? {} : { baseDir: baseDir });
        const status = await git.status();
        if (status.conflicted.length > 0)
            throw ERRORS.TEMP;
    }

    async createStash(): Promise<{ stashWriteSuccess: boolean; ref: string; }> {
        const git = simpleGit();

        try {
            const ref = (await git.cmd`stash create`).trim();
            return !ref ? {
                stashWriteSuccess: false,
                ref: ""
            } : {
                stashWriteSuccess: true,
                ref
            };
        } catch (primaryError) {
            throw ERRORS.TEMP;
        }
    }

    async hardReset({ baseDir, ref }: { baseDir: string; ref: string; } = { baseDir: "", ref: "HEAD" }) {
        const git = simpleGit({ baseDir });

        try {
            await git.cmd`reset --hard ${ref}`;
        } catch (primaryError) {
            const statusAll = await git.cmd`status --porcelain`;
            if (statusAll.length === 0)
                return;

            throw ERRORS.TEMP;
        }
    }

    async listPluginWorktrees() {
        const git = simpleGit();

        const listRawOutput = await git.cmd`worktree list`;
        return parseWorktreeListOutput(listRawOutput);
    }

    async listPluginBranches() {
        const git = simpleGit();

        const allBranchNames = await git.branchLocal()
        return allBranchNames.all.map(name => {
            const { parseSuccess, result } = removeSuffix({ entry: name, suffix: BRANCH_SUFFIX });
            const isValidPluginBranch = parseSuccess && validateNaming(result);
            return isValidPluginBranch ? {
                branchName: name,
                featureName: result
            } : false;
        }).filter(Boolean);
    }
}

