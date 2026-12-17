import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readlink } from "node:fs/promises";
import { resolve } from "node:path";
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
