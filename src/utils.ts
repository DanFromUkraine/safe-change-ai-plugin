import path from "node:path";
import { BASE_STORAGE_LOCATION, ERRORS } from "./constants.ts";

export function validateNaming(featureName: string) {
     const safeName = /^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$)[a-z0-9_][a-z0-9_-]{0,99}(?![\s\S])/i;          

     // Reject spaces, dots, /, \, ~, ^, :, ?, *, [, and other non-alphanumeric symbols; allow only ASCII letters, digits, _ and - (not leading), excluding Windows reserved names.       

     return safeName.test(featureName);
}

export function getWorktreePathname(featureName: string) {
    return path.join(BASE_STORAGE_LOCATION, `${featureName}_worktree`);
}

export function getBranchName(featureName: string) {
    return `__feat_${featureName}`;
}


export function readSafe<T>(value: T | null) {
    if (value === null)
        throw ERRORS.TEMP;
    return value;
}
