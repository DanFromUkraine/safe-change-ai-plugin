import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, readlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { simpleGit, type SimpleGit } from "simple-git";

export function gitAt(dir: string): SimpleGit {
    return simpleGit({
        baseDir: dir,
        trimmed: true,
        allowEnvironment: [
            "GIT_TERMINAL_PROMPT",
            "EDITOR",
            "VISUAL",
            "PAGER",
            "SSH_ASKPASS",
        ],
    }).env({ ...process.env, GIT_TERMINAL_PROMPT: "0" });
}

export function validateName(name: string): void {
    if (!name || name === "." || name === ".." || /[<>:"/\\|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name)) {
        throw new Error(`Invalid worktree branch name: ${name}`);
    }
}

/** Create a branch in a locally ignored worktree without replacing an occupied directory. */
export async function createStoredWorktree(
    directory: string,
    branch: string,
    startPoint: string,
): Promise<string> {
    validateName(branch);
    const repo = gitAt(directory);
    const storageDir = join(resolve(directory), "_stored_changes");
    const path = join(storageDir, `${branch}-worktree`);
    if (await repo.raw(["ls-files", "--", "_stored_changes"])) {
        throw new Error("_stored_changes contains tracked files; refusing to hide them");
    }
    await mkdir(storageDir, { recursive: true });
    const storageStat = await lstat(storageDir);
    if (!storageStat.isDirectory() || storageStat.isSymbolicLink()) {
        throw new Error("_stored_changes must be a real directory in the project root");
    }
    let occupied = true;
    try {
        await lstat(path);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        occupied = false;
    }
    if (occupied) throw new Error(`Worktree path already exists: ${path}`);

    const commonDir = resolve(directory, await repo.revparse(["--path-format=absolute", "--git-common-dir"]));
    const excludePath = join(commonDir, "info", "exclude");
    await mkdir(join(commonDir, "info"), { recursive: true });
    const exclude = await open(excludePath, "a+");
    try {
        if (!(await exclude.readFile("utf8")).split(/\r?\n/).includes("/_stored_changes/")) {
            await exclude.appendFile("\n/_stored_changes/\n");
        }
    } finally {
        await exclude.close();
    }
    await repo.raw(["worktree", "add", "-b", branch, path, startPoint]);
    return path;
}

/**
 * Stashes untracked and tracked changes with a unique message tag.
 * Returns the stash selector, or an empty string if the tree was clean.
 */
export async function takeStash(repo: SimpleGit, label: string): Promise<string> {
    const id = randomUUID();

    await repo.stash([
        "push",
        "--include-untracked",
        "-m",
        `safe-change: ${label} (${id})`,
    ]);

    return repo.raw(["stash", "list", "--format=%gd", `--grep=${id}`]);
}

/** Paths touched by a stash commit, including its untracked-files parent if present. */
export async function stashPaths(repo: SimpleGit, oid: string): Promise<Set<string>> {
    const tracked = await repo.raw([
        "diff-tree", "--no-renames", "--no-commit-id", "--name-only",
        "-r", "-z", `${oid}^1`, oid,
    ]);
    let untracked = "";
    try {
        untracked = await repo.raw(["ls-tree", "-r", "--name-only", "-z", `${oid}^3`]);
    } catch {
        // A stash without untracked files has no third parent.
    }
    return new Set((tracked + untracked).split("\0").filter(Boolean));
}

/** Drop a stash by commit id without relying on its current stack position. */
export async function dropStash(repo: SimpleGit, oid: string): Promise<void> {
    if (!oid) return;
    const entries = await repo.raw(["stash", "list", "--format=%gd %H"]);
    const entry = entries.split("\n").find((line) => line.endsWith(` ${oid}`));
    if (entry) await repo.stash(["drop", entry.split(" ")[0]!]);
}

/** Whether path is root itself or lies inside root. */
export function within(root: string, path: string): boolean {
    const offset = relative(root, path);
    return !offset || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
}

/** Snapshot the index, tracked working tree, and non-ignored untracked files. */
export async function worktreeFingerprint(repo: SimpleGit): Promise<string> {
    const hash = createHash("sha256");
    const root = await repo.revparse(["--show-toplevel"]);
    const atRoot = gitAt(root);
    const [status, staged, unstaged, untracked] = await Promise.all([
        atRoot.raw(["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
        atRoot.raw(["diff", "--no-ext-diff", "--binary", "--full-index", "--cached", "HEAD"]),
        atRoot.raw(["diff", "--no-ext-diff", "--binary", "--full-index"]),
        atRoot.raw(["ls-files", "--others", "--exclude-standard", "-z"]),
    ]);

    for (const value of [status, staged, unstaged, untracked]) {
        hash.update(Buffer.byteLength(value).toString() + ":").update(value);
    }

    for (const path of untracked.split("\0").filter(Boolean)) {
        const file = resolve(root, path);
        const stat = await lstat(file);
        hash.update(path).update("\0").update(stat.mode.toString()).update("\0");
        if (stat.isSymbolicLink()) {
            hash.update(await readlink(file));
        } else if (stat.isFile()) {
            for await (const chunk of createReadStream(file)) hash.update(chunk);
        } else {
            throw new Error(`Cannot fingerprint untracked path: ${file}`);
        }
        hash.update("\0");
    }

    return hash.digest("hex");
}
