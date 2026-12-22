import { simpleGit } from "simple-git";
import { ERRORS } from "./constants.ts";
import { checkIfWorktreeExists, getBranchName, getWorktreePathname } from "./utils.ts";
import { GitTargetless } from "./git-targetless.ts";


export class GitTargeted extends GitTargetless {
    worktreePathname: string;
    featureBranchName: string;
    originalSymbolicBranch: string | null = null;
    originalCommitHash: string | null = null;


    constructor(public featureName: string) {
        super();
        this.worktreePathname = getWorktreePathname(this.featureName);
        this.featureBranchName = getBranchName(this.featureName);
    }

    private async checkIfBranchExists(): Promise<boolean> {
        const { all: allBranches } = await simpleGit().branch();

        return allBranches.some(name => name === getBranchName(this.featureName));
    }


    async initMetadata() {
        const git = simpleGit();

        const branchExists = await this.checkIfBranchExists();
        const workspaceExists = await checkIfWorktreeExists(this.featureName);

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
        const workspaceExistsStartState = await checkIfWorktreeExists(this.featureName);

        try {
            if (branchExistsStartState)
                await git.cmd`branch -d ${this.featureBranchName}`;
            if (workspaceExistsStartState)
                await git.cmd`worktree remove ${this.worktreePathname}`;
        } catch (primaryError) {
            const branchExistsEndState = await this.checkIfBranchExists();
            const workspaceExistsEndState = await checkIfWorktreeExists(this.featureName);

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
            const workspaceExistsEndState = await checkIfWorktreeExists(this.featureName);

            throw ERRORS.TEMP;
        }
    }


    async createFeatureWorktree() {
        const git = simpleGit();

        // validate that we are not in a half-broken state from previous changes
        const branchExists = await this.checkIfBranchExists();
        const workspaceExists = await checkIfWorktreeExists(this.featureName);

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
        const worktreeExists = await checkIfWorktreeExists(this.featureName);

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


    async canCreateMergeCommit() {
        const git = simpleGit({ baseDir: this.worktreePathname });

        const isMerging = await git
            .revparse(['--verify', '--quiet', 'MERGE_HEAD'])
            .then(() => true)
            .catch(() => false);

        await this.assertNoConflicts(this.worktreePathname);

        return isMerging;
    }

    async merge({ baseDir, target, strategy }: { baseDir: string; target: string; strategy: "squash" | "normal" }) {
        const git = simpleGit({ baseDir });

        try {
            await git.merge([target, strategy === "squash" ? "--squash" : ""]);
        } catch (primaryError) {
            await this.assertNoConflicts(this.worktreePathname);
            throw ERRORS.TEMP;
        }
    }

}
