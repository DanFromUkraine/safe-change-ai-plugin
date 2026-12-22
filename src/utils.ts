import path from "node:path";
import { BASE_STORAGE_LOCATION, BRANCH_SUFFIX, ERRORS, WORKTREE_SUFFIX } from "./constants.ts";
import { readdir } from "node:fs/promises";

export function validateNaming(featureName: string) {
    const safeName = /^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$)[a-z0-9_][a-z0-9_-]{0,99}(?![\s\S])/i;

    // Reject spaces, dots, /, \, ~, ^, :, ?, *, [, and other non-alphanumeric symbols; allow only ASCII letters, digits, _ and - (not leading), excluding Windows reserved names.       

    return safeName.test(featureName);
}

export function getWorktreePathname(featureName: string) {
    return path.join(BASE_STORAGE_LOCATION, featureName + WORKTREE_SUFFIX);
}

export function removeSuffix({ entry, suffix }: { entry: string; suffix: string; }): {
    parseSuccess: boolean;
    result: string;
} {
    const result = entry.replace(suffix, "");
    return {
        parseSuccess: result !== entry,
        result
    }
}

export function getBranchName(featureName: string) {
    return featureName + BRANCH_SUFFIX;
}


export function readSafe<T>(value: T | null) {
    if (value === null)
        throw ERRORS.TEMP;
    return value;
}

export async function checkIfWorktreeExists(featureName: string): Promise<boolean> {
    try {
        const workspaces = await readdir(BASE_STORAGE_LOCATION);
        return workspaces.some(name => name === path.basename(getWorktreePathname(featureName)));
    } catch (_e) {
        return false;
    }
}

export function parseWorktreeListOutput(entry: string) {
    // since from our git.cmd... commands we receive only strings, somehow we have to parse it actually
    return entry.split('\0\0')
        .filter(Boolean)
        .map(record => {
            const [worktree = ''] = record.split('\0');
            const worktreePathname = worktree.slice('worktree '.length);
            const worktreeName = path.basename(worktreePathname);
            const featureName = removeSuffix({ entry: worktreeName, suffix: WORKTREE_SUFFIX }).result;

            return { worktreeName, worktreePathname, featureName };
        });
}
