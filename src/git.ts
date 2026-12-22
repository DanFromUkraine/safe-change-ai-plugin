import { simpleGit } from "simple-git";
import { BASE_STORAGE_LOCATION, ERRORS } from "./constants.ts";
import { readdir } from "node:fs/promises";
import { getBranchName, getWorktreePathname } from "./utils.ts";
import path from "node:path";
import { result } from "effect/Stream";

export default class Git {
    worktreePathname: string;
    featureBranchName: string;
    originalSymbolicBranch: string | null = null;
    originalCommitHash: string | null = null;


    constructor(public featureName: string) {
        this.worktreePathname = getWorktreePathname(this.featureName);
        this.featureBranchName = getBranchName(this.featureName);
    }

    async getCurrCommitHash(baseDir: string) {
        const git = simpleGit({ baseDir });
        try {
            return (await git.cmd`rev-parse HEAD`).trim();
        } catch (primaryError) {
            throw ERRORS.TEMP;
        }
    }


    private async exitOnConflict() {
        // you may wonder why we don't accept baseDir as an argument is simple: if we already merge smth into user's working space we must be 1_000_000% sure that there will be NO conflicts
        const git = simpleGit({ baseDir: this.worktreePathname });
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

    async pickyCleanup() {
        const branchExists = await this.checkIfBranchExists();
        const workspaceExists = await this.checkIfWorktreeExists();
        const git = simpleGit();

        if (branchExists)
            await git.cmd`branch -d ${this.featureBranchName}`;
        if (workspaceExists)
            await git.cmd`worktree remove ${this.worktreePathname}`;
    }

    async createFeatureWorktree() {
        const git = simpleGit();

        // validate that we are not in a half-broken state from previous changes
        const branchExists = await this.checkIfBranchExists();
        const workspaceExists = await this.checkIfWorktreeExists();

        if (branchExists && !workspaceExists) throw ERRORS.BRANCH_ALREADY_EXISTS;
        else if (!branchExists && workspaceExists) throw ERRORS.WORKSPACE_ALREADY_EXISTS;
        else if (branchExists && workspaceExists) throw ERRORS.FEAT_ALREADY_EXISTS;

        // here we need to initialize our pointers on the original branch, so later we can add trailers to our commits
        try {
            const currSymbolicBranch = (await git.cmd`branch --show-current`).trim();
            const currCommitHash = (await git.cmd`rev-parse HEAD`).trim();

            if (currSymbolicBranch.length === 0)
                throw ERRORS.TEMP; // it means that we are currently in a detached state, which is not good, not good

            this.originalSymbolicBranch = currSymbolicBranch;
            this.originalCommitHash = currCommitHash;
        } catch (primaryError) {
            throw ERRORS.TEMP; // again, here we will display our primaryError in a convenient text wrapper
        }

        // here we try to safely create our worktree, and if we fail in it, then we try to clenup the potential mess that we created
        try {
            await git.cmd`worktree add -b ${this.featureBranchName} ${this.worktreePathname} `;
        } catch (primaryError) {
            try {
                await this.pickyCleanup();
            } catch (cleanupError) {
                const branchExists = await this.checkIfBranchExists();
                const workspaceExists = await this.checkIfWorktreeExists();

                throw ERRORS.getWorktreeCreationAndCleanupError({
                    primaryError, cleanupError, branchExists, workspaceExists
                });
            }
            throw ERRORS.getWorktreeCreationError(primaryError);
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
            const statusAll = await git.cmd`status --porcelain`;
            if (statusAll.trim().length !== 0) {
                await git.cmd`add -A`;
                await git.cmd`commit -m ${message} --trailer ${`SYM-ORIG-BRANCH:${this.originalSymbolicBranch}`} --trailer ${`ORIG-HASH:${this.originalCommitHash}`}`;
                return this.getCurrCommitHash(baseDir);
            }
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
            await this.exitOnConflict();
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

        await this.exitOnConflict();

        return isMerging;
    }

    async merge({ baseDir, target }: { baseDir: string; target: string }) {
        const git = simpleGit({ baseDir });

        try {
            await git.merge([target]);
        } catch (primaryError) {
            await this.exitOnConflict();
            throw ERRORS.TEMP;
        }
    }
}
