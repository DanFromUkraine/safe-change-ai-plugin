import { simpleGit } from "simple-git";
import { BASE_STORAGE_LOCATION, ERRORS } from "./constants.ts";
import { readdir } from "node:fs/promises";
import { getBranchName, getWorktreePathname, readSafe } from "./utils.ts";
import path from "node:path";

export default class Git {
    worktreePathname: string;
    featureBranchName: string;
    originalSymbolicBranch: string | null = null;
    originalCommitHash: string | null = null;


    constructor(public featureName: string) {
        this.worktreePathname = getWorktreePathname(this.featureName);
        this.featureBranchName = getBranchName(this.featureName);
    }

    async readMetadataFromHEAD(baseDir?: string) {
        const git = simpleGit(baseDir === undefined ? {} : { baseDir });

        const currSymbolicBranch = (await git.cmd`branch --show-current`).trim();
        const currCommitHash = (await git.cmd`rev-parse HEAD`).trim();

        return {
            branch: readSafe(currSymbolicBranch),
            hash: readSafe(currCommitHash)
        };
    }


    private async assertNoConflicts(baseDir?: string) {
        const git = simpleGit(baseDir === undefined ? {} : { baseDir: baseDir });
        const status = await git.status();
        if (status.conflicted.length > 0)
            throw ERRORS.TEMP;
    }

    private async checkIfBranchExists(): Promise<boolean> {
        const { all: allBranches } = await simpleGit().branch();

        return allBranches.some(name => name === getBranchName(this.featureName));
    }

    private async checkIfWorktreeExists(): Promise<boolean> {
        try {
            const workspaces = await readdir(BASE_STORAGE_LOCATION);
            return workspaces.some(name => name === path.basename(getWorktreePathname(this.featureName)));
        } catch (_e) {
            return false;
        }
    }

    async initMetadata() {
        const git = simpleGit();

        const branchExists = await this.checkIfBranchExists();
        const workspaceExists = await this.checkIfWorktreeExists();

        if (!branchExists && workspaceExists) throw ERRORS.BRANCH_DOES_NOT_EXIST;
        else if (branchExists && !workspaceExists) throw ERRORS.WORKSPACE_DOES_NOT_EXIST;
        else if (!branchExists && !workspaceExists) throw ERRORS.FEAT_DOES_NOT_EXIST;

        const originalBranch = (await git.cmd`log -1 --format=%(trailers:key=SYM-ORIG-BRANCH,valueonly) ${getBranchName(this.featureName)}`).trim();

        const originalCommit = (await git.cmd`log -1 --format=%(trailers:key=ORIG-HASH,valueonly) ${getBranchName(this.featureName)}`).trim();

        if (originalBranch.length === 0) throw ERRORS.ORIGINAL_BRANCH_NOT_RECORDED;
        if (originalCommit.length === 0) throw ERRORS.TEMP;

        this.originalSymbolicBranch = originalBranch;
        this.originalCommitHash = originalCommit;
    }

    async partialCleanup() {
        const git = simpleGit();
        const branchExistsStartState = await this.checkIfBranchExists();
        const workspaceExistsStartState = await this.checkIfWorktreeExists();

        try {
            if (branchExistsStartState)
                await git.cmd`branch -d ${this.featureBranchName}`;
            if (workspaceExistsStartState)
                await git.cmd`worktree remove ${this.worktreePathname}`;
        } catch (primaryError) {
            const branchExistsEndState = await this.checkIfBranchExists();
            const workspaceExistsEndState = await this.checkIfWorktreeExists();

            throw ERRORS.TEMP; // we should display here info whether we failed to delete smth, or what otherwise happened 
        }
    }

    async fullCleanup() {
        const git = simpleGit();
        try {
            // the reason why we currently don't check the availability of the feataure branch and the worktree location is because we can run those commands only after successfull scenarious of working with them. Otherwise we had better immedietely intercept errors if smth happens
            await git.cmd`branch -d ${this.featureBranchName}`;
            await git.cmd`worktree remove ${this.worktreePathname}`;
        } catch (primaryError) {
            const branchExistsEndState = await this.checkIfBranchExists();
            const workspaceExistsEndState = await this.checkIfWorktreeExists();

            throw ERRORS.TEMP;
        }
    }


    async createFeatureWorktree() {
        const git = simpleGit();

        // validate that we are not in a half-broken state from previous changes
        const branchExists = await this.checkIfBranchExists();
        const workspaceExists = await this.checkIfWorktreeExists();

        if (branchExists && !workspaceExists) throw ERRORS.BRANCH_ALREADY_EXISTS;
        else if (!branchExists && workspaceExists) throw ERRORS.WORKSPACE_ALREADY_EXISTS;
        else if (branchExists && workspaceExists) throw ERRORS.FEAT_ALREADY_EXISTS;


        const branchMetadata = await this.readMetadataFromHEAD();
        this.originalSymbolicBranch = branchMetadata.branch;
        this.originalCommitHash = branchMetadata.hash;

        // here we try to safely create our worktree, and if we fail in it, then we try to clenup the potential mess that we created
        try {
            await git.cmd`worktree add -b ${this.featureBranchName} ${this.worktreePathname} `;
        } catch (primaryError) {
            await this.partialCleanup();
            throw ERRORS.TEMP;
        }
    }

    async commit({ message, baseDir }: { message: string; baseDir: string }): Promise<string | undefined> {
        const git = simpleGit({ baseDir });

        if (!this.originalCommitHash || !this.originalSymbolicBranch)
            throw ERRORS.TEMP; // we should not create commits if we don't have enough metadata to do something we them later

        const branchExists = await this.checkIfBranchExists();
        const worktreeExists = await this.checkIfWorktreeExists();

        if (!branchExists || !worktreeExists)
            throw ERRORS.TEMP;

        try {
            await git.cmd`add -A`;
            await git.cmd`commit --allow-empty -m ${message} --trailer ${`SYM-ORIG-BRANCH:${this.originalSymbolicBranch}`} --trailer ${`ORIG-HASH:${this.originalCommitHash}`}`;
            const branchMetadata = await this.readMetadataFromHEAD(baseDir);

            return branchMetadata.hash;
        } catch (primaryError) {
            throw ERRORS.TEMP; // again, we should attach here our primaryError 
        }
    }


    async createStash(): Promise<{ stashWriteSuccess: boolean; ref: string }> {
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

    async applyStash({ ref, baseDir }: { ref: string; baseDir: string }) {
        const git = simpleGit({ baseDir });

        const statusAll = (await git.cmd`status --porcelain`).trim();
        if (statusAll.length !== 0)
            throw ERRORS.TEMP; // we must not allow the situation where we apply stash, and our working tree is not clean, otherwise rollbacking would be really diffucult

        try {
            await git.cmd`stash apply ${ref} --index`;
        }
        catch (primaryError) {
            await this.assertNoConflicts(this.worktreePathname);
            throw ERRORS.TEMP;
        }
    }

    async hardReset({ baseDir, ref }: { baseDir: string; ref: string } = { baseDir: "", ref: "HEAD" }) {
        const git = simpleGit({ baseDir })

        try {
            await git.cmd`reset --hard ${ref}`;
        } catch (primaryError) {
            const statusAll = await git.cmd`status --porcelain`;
            if (statusAll.length === 0)
                return;

            throw ERRORS.TEMP;
        }
    }

    async canCreateMergeCommit() {
        const git = simpleGit({ baseDir: this.worktreePathname });

        const isMerging = await git
            .revparse(['--verify', '--quiet', 'MERGE_HEAD'])
            .then(() => true)
            .catch(() => false);

        await this.assertNoConflicts(this.worktreePathname);

        return isMerging;
    }

    async merge({ baseDir, target }: { baseDir: string; target: string }) {
        const git = simpleGit({ baseDir });

        try {
            await git.merge([target]);
        } catch (primaryError) {
            await this.assertNoConflicts(this.worktreePathname);
            throw ERRORS.TEMP;
        }
    }

}
