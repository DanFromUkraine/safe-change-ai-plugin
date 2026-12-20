import { isAbsolute, relative, sep } from "node:path";

export function validateName(name: string): void {
    if (!name || name === "." || name === ".." || /[<>:"/\\|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name)) {
        throw new Error(`Invalid worktree branch name: ${name}`);
    }
}

/** Whether path is root itself or lies inside root. */
export function within(root: string, path: string): boolean {
    const offset = relative(root, path);
    return !offset || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
}
