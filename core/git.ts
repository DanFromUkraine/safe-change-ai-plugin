import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, readlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { simpleGit, type SimpleGit } from "simple-git";
import type {
    FinalizedSafeChange,
    SafeChange,
    SafeChangeState,
} from "./types.ts";
import { validateName } from "./utils.ts";

export type Checkout = {
    directory: string;
    repo: SimpleGit;
    branch: string | null;
};

export class Git {
    readonly original: Checkout;
    feature: Checkout | undefined;
    state: SafeChangeState | undefined;

    private constructor(
        original: Checkout,
        feature: Checkout | undefined,
        state: SafeChangeState | undefined,
    ) {
        this.original = original;
        this.feature = feature;
        this.state = state;
    }

    static async open(
        directory: string,
        savedState?: SafeChangeState,
    ): Promise<Git> {
        const original = await this.createCheckout(directory);
        const state = savedState ? this.cloneState(savedState) : undefined;
        const feature = state
            ? await this.createCheckout(resolve(directory, state.change.path))
            : undefined;
        return new Git(original, feature, state);
    }

    static async current(): Promise<Git> {
        const root = await Git.gitAt(process.cwd()).revparse(["--show-toplevel"]);
        return Git.open(root);
    }

    /** Restore a lifecycle using only a feature branch in the current repository. */
    static async forBranch(branch: string): Promise<Git> {
        validateName(branch);
        const git = await Git.current();
        const repo = git.original.repo;
        const history = (await repo.raw([
            "log", "-z", "--format=%H%x00%B%x00", branch,
        ])).split("\0").filter(Boolean);
        let markerIndex = -1;
        for (let i = 0; i + 1 < history.length; i += 2) {
            const message = history[i + 1]!;
            if (Git.trailer(message, "Safe-Change-Feature") === branch &&
                Git.trailer(message, "Safe-Change-Original") &&
                Git.trailer(message, "Safe-Change-Base")) {
                markerIndex = i;
                break;
            }
        }
        if (markerIndex < 0) throw new Error(`No safe change metadata for ${branch}`);
        const marker = history[markerIndex + 1]!;
        const originalBranch = Git.trailer(marker, "Safe-Change-Original")!;
        const base = Git.trailer(marker, "Safe-Change-Base")!;
        const prepareStash = Git.trailer(marker, "Safe-Change-Prepare-Stash") ?? "";
        const loopStart = history[markerIndex]!;
        const worktrees = await repo.raw(["worktree", "list", "--porcelain"]);
        const originalCheckout = worktrees.split(/\n\s*\n/).find((entry) =>
            entry.split("\n").includes(`branch refs/heads/${originalBranch}`)
        );
        if (!originalCheckout?.startsWith("worktree ")) {
            throw new Error(`Original branch ${originalBranch} has no worktree`);
        }
        const originalDirectory = originalCheckout.split("\n")[0]!.slice("worktree ".length);
        const path = join(originalDirectory, "_stored_changes", `${branch}-worktree`);
        const change: SafeChange = {
            originalBranch, featureBranch: branch, path, base, loopStart, prepareStash,
        };
        const originalHistory = await repo.raw([
            "log", "--first-parent", "-z", "--format=%H%x00%B%x00", originalBranch,
        ]);
        const entries = originalHistory.split("\0").filter(Boolean);
        let finalized: FinalizedSafeChange | undefined;
        for (let i = 0; i + 1 < entries.length; i += 2) {
            const message = entries[i + 1]!;
            if (Git.trailer(message, "Safe-Change-Feature") !== branch ||
                !Git.trailer(message, "Safe-Change-Pre-Merge")) continue;
            finalized = {
                ...change,
                loopEnd: Git.trailer(message, "Safe-Change-Loop-End")!,
                preMergeHead: Git.trailer(message, "Safe-Change-Pre-Merge")!,
                finalHead: entries[i]!,
                finalizeStash: Git.trailer(message, "Safe-Change-Finalize-Stash") ?? "",
                finalizedState: Git.trailer(message, "Safe-Change-Fingerprint") ?? "",
            };
            break;
        }
        return Git.open(originalDirectory, finalized
            ? { phase: "finalized", change: finalized }
            : { phase: "prepared", change });
    }

    private static trailer(message: string, key: string): string | undefined {
        return message.match(new RegExp(`^${key}: (.+)$`, "m"))?.[1];
    }

    snapshot(): SafeChangeState | undefined {
        return this.state ? Git.cloneState(this.state) : undefined;
    }

    storedWorktreePath(branch: string): string {
        validateName(branch);
        return join(resolve(this.original.directory), "_stored_changes", `${branch}-worktree`);
    }

    private static gitAt(directory: string): SimpleGit {
        return simpleGit({
            baseDir: directory,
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

    private static async observeBranch(repo: SimpleGit): Promise<string | null> {
        // --quiet makes a real detached HEAD exit 1 with empty output, while
        // invalid or missing checkouts still reject with Git's error.
        const branch = await repo.raw(["symbolic-ref", "-q", "--short", "HEAD"]);
        return branch || null;
    }

    static async createCheckout(directory: string): Promise<Checkout> {
        const repo = this.gitAt(directory);
        return {
            directory,
            repo,
            branch: await this.observeBranch(repo),
        };
    }

    private static cloneState(state: SafeChangeState): SafeChangeState {
        if (state.phase === "prepared") {
            return { phase: "prepared", change: { ...state.change } };
        }
        return { phase: "finalized", change: { ...state.change } };
    }

    requireFinalized(): FinalizedSafeChange {
        if (this.state?.phase !== "finalized") {
            throw new Error("No finalized safe change");
        }
        return this.state.change;
    }

    requireFeature(): Checkout {
        if (!this.feature) throw new Error("Feature worktree is not available");
        return this.feature;
    }

    async requireBranch(checkout: Checkout): Promise<string> {
        try {
            const branch = await checkout.repo.raw(["symbolic-ref", "--short", "HEAD"]);
            checkout.branch = branch;
            return branch;
        } catch (error) {
            checkout.branch = null;
            throw error;
        }
    }

    async refresh(): Promise<void> {
        await this.refreshCheckout(this.original);
        if (this.feature) await this.refreshCheckout(this.feature);
    }

    private async refreshCheckout(checkout: Checkout): Promise<void> {
        try {
            checkout.branch = await Git.observeBranch(checkout.repo);
        } catch {
            // Invalidate the cached observation without masking the original error.
            checkout.branch = null;
        }
    }

    /** Create a branch in a locally ignored worktree without replacing an occupied directory. */
    async createStoredWorktree(
        branch: string,
        startPoint: string,
    ): Promise<string> {
        const path = this.storedWorktreePath(branch);
        const repo = this.original.repo;
        const storageDir = join(resolve(this.original.directory), "_stored_changes");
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

        const commonDir = resolve(this.original.directory, await repo.revparse(["--path-format=absolute", "--git-common-dir"]));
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
    async takeStash(label: string): Promise<string> {
        const id = randomUUID();

        await this.original.repo.stash([
            "push",
            "--include-untracked",
            "-m",
            `safe-change: ${label} (${id})`,
        ]);

        return this.original.repo.raw(["stash", "list", "--format=%gd", `--grep=${id}`]);
    }

    /** Paths touched by a stash commit, including its untracked-files parent if present. */
    async stashPaths(oid: string): Promise<Set<string>> {
        const tracked = await this.original.repo.raw([
            "diff-tree", "--no-renames", "--no-commit-id", "--name-only",
            "-r", "-z", `${oid}^1`, oid,
        ]);
        let untracked = "";
        try {
            untracked = await this.original.repo.raw([
                "ls-tree", "-r", "--name-only", "-z", `${oid}^3`,
            ]);
        } catch {
            // A stash without untracked files has no third parent.
        }
        return new Set((tracked + untracked).split("\0").filter(Boolean));
    }

    /** Drop a stash by commit id without relying on its current stack position. */
    async dropStash(oid: string): Promise<void> {
        if (!oid) return;
        const entries = await this.original.repo.raw(["stash", "list", "--format=%gd %H"]);
        const entry = entries.split("\n").find((line) => line.endsWith(` ${oid}`));
        if (entry) await this.original.repo.stash(["drop", entry.split(" ")[0]!]);
    }

    /** Snapshot the index, tracked working tree, and non-ignored untracked files. */
    async worktreeFingerprint(): Promise<string> {
        const hash = createHash("sha256");
        const root = await this.original.repo.revparse(["--show-toplevel"]);
        const atRoot = Git.gitAt(root);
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
}
