
export const BASE_STORAGE_LOCATION = "_TMP_DATA_STORAGE";
export const WORKTREE_SUFFIX = "__WORKTREE";
export const BRANCH_SUFFIX = "__FEAT";

export const ERRORS = {
    FEAT_DOES_NOT_EXIST: "Feature branch and worktree do not exist.",
    WORKSPACE_DOES_NOT_EXIST: "Feature branch exists, but its worktree is missing.",
    BRANCH_DOES_NOT_EXIST: "Feature worktree exists, but its branch is missing.",
    ORIGINAL_BRANCH_NOT_RECORDED: "The feature branch does not record an ORIGINAL_BRANCH trailer.",
    BRANCH_ALREADY_EXISTS: "Cannot create feature worktree: feature branch already exists.",
    WORKSPACE_ALREADY_EXISTS: "Cannot create feature worktree: worktree path already exists.",
    FEAT_ALREADY_EXISTS: "Cannot create feature worktree: both branch and worktree already exist.",
    TEMP: "this is only a temp error, placeholder for the code",
    getWorktreeCreationAndCleanupError: ({
        primaryError, cleanupError, branchExists, workspaceExists
    }: {
        primaryError: unknown;
        cleanupError: unknown;
        branchExists: boolean;
        workspaceExists: boolean;
    }): string => `Failed to create feature worktree: ${primaryError}. Cleanup also failed: ${cleanupError}. After cleanup: branch exists: ${branchExists}; worktree exists: ${workspaceExists}.`,
    getWorktreeCreationError: (primaryError: unknown): string =>
        `Failed to create feature worktree: ${primaryError}. Cleanup completed.`
};
