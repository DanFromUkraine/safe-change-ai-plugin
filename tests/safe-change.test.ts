import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { Git } from "../core/git.ts";
import { prepare } from "../core/stages/prepare.ts";
import { finalize } from "../core/stages/finalize.ts";
import { undo } from "../core/stages/undo.ts";
import { rework } from "../core/stages/rework.ts";
import type { FinalizedSafeChange, SafeChange } from "../core/types.ts";

function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

test("branch-only stages restore trailers across calls and undo saved edits", async () => {
    await fixture(async (repo, feature) => {
        await writeFile(join(repo, "before.txt"), "before\n");
        git(repo, "add", "before.txt");
        const prepared = await prepare("agent");
        assert.equal(prepared.originalBranch, "main");
        assert.equal(prepared.path, feature);
        assert.match(git(feature, "log", "-1", "--format=%B"), /Safe-Change-Original: main/);

        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent work");
        await writeFile(join(repo, "pending.txt"), "pending\n");
        git(repo, "add", "pending.txt");
        const merged = await finalize("agent");
        assert.equal(merged.featureBranch, "agent");
        assert.match(git(repo, "log", "-1", "--format=%B"), /Safe-Change-Fingerprint: [a-f0-9]{64}/);
        assert.equal(git(repo, "rev-list", "--parents", "-n", "1", "HEAD").split(" ").length, 3);

        await undo("agent");
        assert.equal(git(repo, "status", "--porcelain").split("\n").sort().join("\n"),
            ["A  before.txt", "A  pending.txt"].sort().join("\n"));
        assert.equal(git(repo, "branch", "--list", "agent"), "");
    });
});

test("branch-only rework derives its destination from the feature name", async () => {
    await fixture(async (repo, feature) => {
        await prepare("agent");
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent work");
        const merged = await finalize("agent");
        const destination = await rework("agent");
        assert.equal(destination, join(repo, "_stored_changes", "agent-rework-worktree"));
        assert.equal(git(destination, "rev-parse", "HEAD"), merged.finalHead);
        assert.equal(git(repo, "branch", "--list", "agent"), "");
    });
});

test("branch-only stages use the repository root from a nested directory", async () => {
    await fixture(async (repo, feature) => {
        const nested = join(repo, "nested");
        await mkdir(nested);
        process.chdir(nested);
        const change = await prepare("agent");
        assert.equal(change.path, feature);
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent work");
        await finalize("agent");
        await undo("agent");
        assert.equal(git(repo, "branch", "--show-current"), "main");
    });
});

test("branch-only undo refuses when the original branch has moved", async () => {
    await fixture(async (repo, feature) => {
        await prepare("agent");
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent work");
        await finalize("agent");
        await writeFile(join(repo, "later.txt"), "later\n");
        git(repo, "add", "later.txt");
        git(repo, "commit", "-m", "later change");
        const head = git(repo, "rev-parse", "HEAD");
        await assert.rejects(undo("agent"), /Original branch moved/);
        assert.equal(git(repo, "rev-parse", "HEAD"), head);
    });
});

test("finalize resolves the original checkout while invoked from the feature worktree", async () => {
    await fixture(async (repo, feature) => {
        await prepare("agent");
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent work");
        process.chdir(feature);
        const change = await finalize("agent");
        assert.equal(change.originalBranch, "main");
        assert.equal(change.path, feature);
        process.chdir(repo);
        await undo("agent");
    });
});

async function fixture(run: (repo: string, feature: string) => Promise<void>): Promise<void> {
    const root = await mkdtemp(join(tmpdir(), "safe-change-"));
    const repo = join(root, "repo");
    const feature = join(repo, "_stored_changes", "agent-worktree");
    const previous = process.cwd();
    try {
        await mkdir(repo);
        git(repo, "init", "-b", "main");
        git(repo, "config", "user.name", "Test");
        git(repo, "config", "user.email", "test@example.com");
        git(repo, "config", "commit.gpgsign", "false");
        await writeFile(join(repo, "base.txt"), "base\n");
        git(repo, "add", "base.txt");
        git(repo, "commit", "-m", "base");
        process.chdir(repo);
        await run(repo, feature);
    } finally {
        process.chdir(previous);
        await rm(root, { recursive: true, force: true });
    }
}

function preparedChange(safe: Git): SafeChange {
    const state = safe.snapshot();
    if (state?.phase !== "prepared") throw new Error("Expected prepared safe-change state");
    return state.change;
}

function finalizedChange(safe: Git): FinalizedSafeChange {
    const state = safe.snapshot();
    if (state?.phase !== "finalized") throw new Error("Expected finalized safe-change state");
    return state.change;
}

async function prepareIn(
    repo: string,
    branch = "agent",
): Promise<{ safe: Git; change: SafeChange }> {
    const change = await prepare(branch);
    return { safe: await Git.forBranch(branch), change };
}

async function finalizeIn(safe: Git): Promise<FinalizedSafeChange> {
    return finalize(preparedChange(safe).featureBranch);
}

test("prepare commits existing edits; finalize merges the agent change and restores pending edits", async () => {
    await fixture(async (repo, feature) => {
        await writeFile(join(repo, "base.txt"), "edited before\n");
        git(repo, "add", "base.txt");
        await writeFile(join(repo, "before.txt"), "untracked before\n");
        const base = git(repo, "rev-parse", "HEAD");

        const { safe, change } = await prepareIn(repo);
        assert.equal(change.base, base);
        assert.equal(change.path, feature);
        assert.equal(git(repo, "check-ignore", "_stored_changes"), "_stored_changes");
        assert.equal(git(repo, "status", "--porcelain"), "");
        assert.equal(git(feature, "branch", "--show-current"), "agent");
        assert.equal(git(feature, "status", "--porcelain"), "");
        assert.equal(git(feature, "log", "-1", "--format=%s"),
            "chore: preserve pre-existing changes on agent");
        assert.equal(git(feature, "show", "HEAD:base.txt"), "edited before");
        assert.equal(git(feature, "show", "HEAD:before.txt"), "untracked before");
        assert.equal(change.loopStart, git(feature, "rev-parse", "HEAD"));

        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        await writeFile(join(repo, "during.txt"), "human commit\n");
        git(repo, "add", "during.txt");
        git(repo, "commit", "-m", "human change");
        const preMergeHead = git(repo, "rev-parse", "HEAD");
        await writeFile(join(repo, "pending.txt"), "staged edit\n");
        git(repo, "add", "pending.txt");
        await writeFile(join(repo, "untracked.txt"), "untracked edit\n");
        const pendingStatus = git(repo, "status", "--porcelain");

        const finalized = await finalizeIn(safe);
        assert.equal(git(repo, "branch", "--show-current"), "main");
        assert.equal(finalized.preMergeHead, preMergeHead);
        assert.equal(finalized.loopEnd, git(feature, "rev-parse", "HEAD"));
        assert.equal(finalized.finalHead, git(repo, "rev-parse", "HEAD"));
        assert.equal(git(repo, "diff", "--name-only", change.loopStart, finalized.loopEnd), "agent.txt");
        assert.equal(git(repo, "diff", "--name-only", base, preMergeHead), "during.txt");
        assert.deepEqual(git(repo, "diff", "--name-only", base, finalized.finalHead).split("\n"),
            ["agent.txt", "base.txt", "before.txt", "during.txt"]);
        assert.equal(git(repo, "status", "--porcelain"), pendingStatus);
        assert.equal(await readFile(join(repo, "agent.txt"), "utf8"), "agent\n");
        assert.equal(await readFile(join(repo, "untracked.txt"), "utf8"), "untracked edit\n");
        assert.ok(git(repo, "stash", "list", "--format=%H").split("\n")
            .includes(finalized.finalizeStash));
    });
});

test("prepare refuses an occupied worktree directory without replacing its contents", async () => {
    await fixture(async (repo, feature) => {
        await mkdir(join(repo, "_stored_changes"));
        await mkdir(feature);
        await writeFile(join(feature, "keep.txt"), "keep\n");
        await assert.rejects(prepareIn(repo), /already exists/);
        assert.equal(await readFile(join(feature, "keep.txt"), "utf8"), "keep\n");
        assert.equal(git(repo, "branch", "--list", "agent"), "");
    });
});

test("prepare rejects branch names that cannot be one safe directory name", async () => {
    await fixture(async (repo) => {
        for (const branch of ["feature/topic", "feature\\topic", "feature:topic", "name.", ""]) {
            await assert.rejects(prepareIn(repo, branch), /Invalid worktree branch name/);
        }
        assert.equal(git(repo, "worktree", "list", "--porcelain").includes("_stored_changes"), false);
    });
});

test("finalize aborts a conflicting merge and restores pending original edits", async () => {
    await fixture(async (repo, feature) => {
        const { safe, change } = await prepareIn(repo);
        await writeFile(join(feature, "base.txt"), "agent\n");
        git(feature, "add", "base.txt");
        git(feature, "commit", "-m", "agent change");
        await writeFile(join(repo, "base.txt"), "human\n");
        git(repo, "add", "base.txt");
        git(repo, "commit", "-m", "human change");
        const head = git(repo, "rev-parse", "HEAD");
        await writeFile(join(repo, "pending.txt"), "staged edit\n");
        git(repo, "add", "pending.txt");
        await writeFile(join(repo, "untracked.txt"), "untracked edit\n");
        const pendingStatus = git(repo, "status", "--porcelain");

        await assert.rejects(finalizeIn(safe), /hit conflicts and was aborted/);
        assert.equal(git(repo, "rev-parse", "HEAD"), head);
        assert.equal(git(repo, "status", "--porcelain"), pendingStatus);
        assert.equal(await readFile(join(repo, "base.txt"), "utf8"), "human\n");
        assert.equal(git(feature, "branch", "--show-current"), "agent");
        assert.match(git(repo, "stash", "list"), /safe-change: finalize agent/);
        assert.equal(preparedChange(safe).featureBranch, change.featureBranch);
    });
});

test("undo removes a merged feature and keeps original branch commits", async () => {
    await fixture(async (repo, feature) => {
        const { safe, change } = await prepareIn(repo);
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        await writeFile(join(repo, "other.txt"), "human\n");
        git(repo, "add", "other.txt");
        git(repo, "commit", "-m", "human change");
        const head = git(repo, "rev-parse", "HEAD");

        const finalized = await finalizeIn(safe);
        await undo("agent");

        assert.equal(finalized.originalBranch, change.originalBranch);
        assert.equal(git(repo, "rev-parse", "HEAD"), head);
        assert.equal(git(repo, "status", "--porcelain"), "");
        assert.equal(git(repo, "branch", "--list", "agent"), "");
        assert.equal(git(repo, "worktree", "list", "--porcelain").includes(feature), false);
        assert.equal(await readFile(join(repo, "other.txt"), "utf8"), "human\n");
        assert.equal(git(repo, "branch", "--list", "agent"), "");
    });
});

test("undo restores both saved sets of user edits, including staged and untracked", async () => {
    await fixture(async (repo, feature) => {
        await writeFile(join(repo, "before.txt"), "before\n");
        git(repo, "add", "before.txt");
        await writeFile(join(repo, "before-untracked.txt"), "untracked before\n");
        const base = git(repo, "rev-parse", "HEAD");
        const { safe } = await prepareIn(repo);
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        await writeFile(join(repo, "during.txt"), "during\n");
        git(repo, "add", "during.txt");
        await writeFile(join(repo, "during-untracked.txt"), "untracked during\n");

        await finalizeIn(safe);
        await undo("agent");

        assert.equal(git(repo, "rev-parse", "HEAD"), base);
        assert.equal(git(repo, "status", "--porcelain").split("\n").sort().join("\n"), [
            "?? before-untracked.txt",
            "?? during-untracked.txt",
            "A  before.txt",
            "A  during.txt",
        ].sort().join("\n"));
        assert.equal(await readFile(join(repo, "before.txt"), "utf8"), "before\n");
        assert.equal(await readFile(join(repo, "during-untracked.txt"), "utf8"), "untracked during\n");
        assert.equal(git(repo, "stash", "list"), "");
        assert.equal(git(repo, "branch", "--list", "agent"), "");
        assert.equal(git(repo, "worktree", "list", "--porcelain").includes(feature), false);
    });
});

test("undo refuses to overwrite edits made after finalize", async () => {
    await fixture(async (repo, feature) => {
        const { safe } = await prepareIn(repo);
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        const finalized = await finalizeIn(safe);

        await writeFile(join(repo, "agent.txt"), "edited after merge\n");
        await assert.rejects(undo("agent"), /Original worktree changed/);
        assert.equal(git(repo, "rev-parse", "HEAD"), finalized.finalHead);
        assert.equal(await readFile(join(repo, "agent.txt"), "utf8"), "edited after merge\n");
        assert.equal(git(repo, "branch", "--list", "agent").length > 0, true);
        assert.equal(finalizedChange(await Git.forBranch("agent")).finalHead, finalized.finalHead);
    });
});

test("undo refuses to delete a feature worktree with new changes", async () => {
    await fixture(async (repo, feature) => {
        const { safe } = await prepareIn(repo);
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        const finalized = await finalizeIn(safe);

        await writeFile(join(feature, "later.txt"), "keep\n");
        await assert.rejects(undo("agent"), /Feature worktree changed/);
        assert.equal(git(repo, "rev-parse", "HEAD"), finalized.finalHead);
        assert.equal(await readFile(join(feature, "later.txt"), "utf8"), "keep\n");
    });
});

test("undo refuses overlapping saved edits before changing the repository", async () => {
    await fixture(async (repo, feature) => {
        await writeFile(join(repo, "base.txt"), "before\nmiddle\nlast\n");
        git(repo, "add", "base.txt");
        git(repo, "commit", "-m", "lines to edit");
        await writeFile(join(repo, "base.txt"), "changed before\nmiddle\nlast\n");
        const { safe } = await prepareIn(repo);
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        await writeFile(join(repo, "base.txt"), "before\nmiddle\nchanged last\n");
        const finalized = await finalizeIn(safe);
        const status = git(repo, "status", "--porcelain");

        await assert.rejects(undo("agent"), /Saved edits overlap/);
        assert.equal(git(repo, "rev-parse", "HEAD"), finalized.finalHead);
        assert.equal(git(repo, "status", "--porcelain"), status);
        assert.equal(git(repo, "branch", "--list", "agent").length > 0, true);
    });
});

test("undo restores staged and unstaged changes to tracked files", async () => {
    await fixture(async (repo, feature) => {
        await writeFile(join(repo, "base.txt"), "first\nsecond\n");
        git(repo, "add", "base.txt");
        await writeFile(join(repo, "base.txt"), "first\nsecond unstaged\n");
        const { safe } = await prepareIn(repo);
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");

        await writeFile(join(repo, "during.txt"), "first\n");
        git(repo, "add", "during.txt");
        await writeFile(join(repo, "during.txt"), "first\nsecond unstaged\n");
        await finalizeIn(safe);
        await undo("agent");

        assert.equal(git(repo, "status", "--porcelain").split("\n").sort().join("\n"),
            ["AM during.txt", "MM base.txt"].sort().join("\n"));
        assert.equal(git(repo, "show", ":base.txt"), "first\nsecond");
        assert.equal(await readFile(join(repo, "base.txt"), "utf8"), "first\nsecond unstaged\n");
        assert.equal(git(repo, "show", ":during.txt"), "first");
        assert.equal(await readFile(join(repo, "during.txt"), "utf8"),
            "first\nsecond unstaged\n");
        assert.equal(git(repo, "stash", "list"), "");
    });
});

test("undo restores edits saved only during finalize", async () => {
    await fixture(async (repo, feature) => {
        const { safe } = await prepareIn(repo);
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        await writeFile(join(repo, "during.txt"), "human\n");
        git(repo, "add", "during.txt");

        await finalizeIn(safe);
        await undo("agent");

        assert.equal(git(repo, "status", "--porcelain"), "A  during.txt");
        assert.equal(git(repo, "branch", "--list", "agent"), "");
        assert.equal(git(repo, "stash", "list"), "");
    });
});

test("undo refuses when the original branch has advanced", async () => {
    await fixture(async (repo, feature) => {
        const { safe } = await prepareIn(repo);
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        const finalized = await finalizeIn(safe);
        await writeFile(join(repo, "later.txt"), "later\n");
        git(repo, "add", "later.txt");
        git(repo, "commit", "-m", "later change");
        const head = git(repo, "rev-parse", "HEAD");

        await assert.rejects(undo("agent"), /Original branch moved/);
        assert.equal(git(repo, "rev-parse", "HEAD"), head);
        assert.equal(git(repo, "branch", "--list", "agent").length > 0, true);
        assert.equal(finalizedChange(await Git.forBranch("agent")).finalHead, finalized.finalHead);
    });
});

test("undo leaves unrelated stash entries untouched", async () => {
    await fixture(async (repo, feature) => {
        await writeFile(join(repo, "unrelated.txt"), "keep in stash\n");
        git(repo, "stash", "push", "--include-untracked", "-m", "unrelated");
        const existing = git(repo, "rev-parse", "stash@{0}");

        const { safe } = await prepareIn(repo);
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        await finalizeIn(safe);
        await undo("agent");

        assert.equal(git(repo, "stash", "list", "--format=%H"), existing);
    });
});

test("undo refuses when saved edits overlap later original commits", async () => {
    await fixture(async (repo, feature) => {
        const lines = Array.from({ length: 20 }, (_, i) => `line ${i}\n`);
        await writeFile(join(repo, "base.txt"), lines.join(""));
        git(repo, "add", "base.txt");
        git(repo, "commit", "-m", "long file");
        await writeFile(join(repo, "base.txt"), ["before\n", ...lines.slice(1)].join(""));
        const { safe } = await prepareIn(repo);
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        await writeFile(join(repo, "base.txt"), [...lines.slice(0, -1), "after\n"].join(""));
        git(repo, "add", "base.txt");
        git(repo, "commit", "-m", "later original change");

        const finalized = await finalizeIn(safe);
        await assert.rejects(undo("agent"), /overlap with later branch commits/);
        assert.equal(git(repo, "rev-parse", "HEAD"), finalized.finalHead);
        assert.equal(git(repo, "status", "--porcelain"), "");
    });
});

test("rework preserves the merged result in a new branch and restores original edits", async () => {
    await fixture(async (repo, feature) => {
        const destination = join(repo, "_stored_changes", "agent-rework-worktree");
        await writeFile(join(repo, "before.txt"), "staged before\n");
        git(repo, "add", "before.txt");
        await writeFile(join(repo, "before-untracked.txt"), "untracked before\n");
        const { safe } = await prepareIn(repo);
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        await writeFile(join(repo, "human.txt"), "human\n");
        git(repo, "add", "human.txt");
        git(repo, "commit", "-m", "human change");
        const preMergeHead = git(repo, "rev-parse", "HEAD");
        await writeFile(join(repo, "pending.txt"), "staged during\n");
        git(repo, "add", "pending.txt");
        await writeFile(join(repo, "pending-untracked.txt"), "untracked during\n");

        const finalized = await finalizeIn(safe);
        assert.equal(await rework("agent"), destination);

        assert.equal(git(repo, "rev-parse", "HEAD"), preMergeHead);
        assert.equal(git(repo, "branch", "--show-current"), "main");
        assert.equal(await readFile(join(repo, "human.txt"), "utf8"), "human\n");
        await assert.rejects(readFile(join(repo, "agent.txt")), { code: "ENOENT" });
        assert.deepEqual(git(repo, "status", "--porcelain").split("\n").sort(), [
            "A  before.txt",
            "?? before-untracked.txt",
            "A  pending.txt",
            "?? pending-untracked.txt",
        ].sort());
        assert.equal(git(destination, "branch", "--show-current"), "agent-rework");
        assert.equal(git(destination, "rev-parse", "HEAD"), finalized.finalHead);
        assert.equal(git(destination, "status", "--porcelain"), "");
        assert.equal(await readFile(join(destination, "agent.txt"), "utf8"), "agent\n");
        assert.equal(git(repo, "branch", "--list", "agent"), "");
        assert.equal(git(repo, "worktree", "list", "--porcelain").includes(feature), false);
        assert.equal(git(repo, "stash", "list"), "");
        assert.equal(git(repo, "branch", "--list", "agent"), "");
    });
});

test("rework refuses an occupied branch or changed worktree without resetting original", async () => {
    await fixture(async (repo, feature) => {
        const destination = join(repo, "_stored_changes", "agent-rework-worktree");
        const { safe } = await prepareIn(repo);
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        const finalized = await finalizeIn(safe);

        await assert.rejects(rework("main"));
        await assert.rejects(rework("feature/topic"), /Invalid worktree branch name/);
        assert.equal(git(repo, "rev-parse", "HEAD"), finalized.finalHead);
        git(repo, "branch", "agent-rework");
        await assert.rejects(rework("agent"));
        git(repo, "branch", "-D", "agent-rework");
        assert.equal(git(repo, "worktree", "list", "--porcelain").includes(destination), false);
        await mkdir(destination);
        await writeFile(join(destination, "keep.txt"), "keep\n");
        await assert.rejects(rework("agent"), /already exists/);
        assert.equal(await readFile(join(destination, "keep.txt"), "utf8"), "keep\n");
        assert.equal(git(repo, "branch", "--list", "agent-rework"), "");
        await writeFile(join(feature, "later.txt"), "keep\n");
        await assert.rejects(rework("agent"),
            /Feature worktree changed/);
        assert.equal(git(repo, "rev-parse", "HEAD"), finalized.finalHead);
        assert.equal(git(repo, "branch", "--list", "agent-rework"), "");
        assert.equal(git(repo, "worktree", "list", "--porcelain").includes(destination), false);
    });
});

test("storedWorktreePath validates names and computes the path without writes", async () => {
    await fixture(async (repo) => {
        const safe = await Git.open(repo);
        assert.equal(safe.storedWorktreePath("agent"),
            join(repo, "_stored_changes", "agent-worktree"));
        assert.throws(() => safe.storedWorktreePath("feature/topic"), /Invalid worktree branch name/);
        await assert.rejects(lstat(join(repo, "_stored_changes")), { code: "ENOENT" });
    });
});

test("restores a prepared snapshot into a new instance and finalizes it", async () => {
    await fixture(async (repo, feature) => {
        const { safe } = await prepareIn(repo);
        const saved = safe.snapshot();
        assert.ok(saved?.phase === "prepared");
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");

        const restored = await Git.open(repo, saved);
        assert.deepEqual(restored.snapshot(), saved);
        const finalized = await finalize("agent");
        assert.equal(finalized.originalBranch, "main");
        assert.equal(finalized.featureBranch, "agent");
        assert.equal(git(repo, "branch", "--show-current"), "main");
        assert.equal(await readFile(join(repo, "agent.txt"), "utf8"), "agent\n");
        assert.ok(git(repo, "stash", "list", "--format=%H").split("\n")
            .includes(finalized.finalizeStash));
    });
});

test("restores a finalized snapshot and undoes it", async () => {
    await fixture(async (repo, feature) => {
        const { safe } = await prepareIn(repo);
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        await finalizeIn(safe);
        const saved = (await Git.forBranch("agent")).snapshot();
        assert.ok(saved?.phase === "finalized");

        const restored = await Git.open(repo, saved);
        assert.deepEqual(restored.snapshot(), saved);
        await undo("agent");

        assert.equal(git(repo, "branch", "--list", "agent"), "");
        assert.equal(git(repo, "branch", "--show-current"), "main");
        assert.equal(git(repo, "status", "--porcelain"), "");
        assert.equal(git(repo, "branch", "--list", "agent"), "");
        assert.equal(git(repo, "worktree", "list", "--porcelain").includes(feature), false);
    });
});

test("restores a finalized snapshot and reworks it", async () => {
    await fixture(async (repo, feature) => {
        const { safe } = await prepareIn(repo);
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        const finalized = await finalizeIn(safe);
        const saved = (await Git.forBranch("agent")).snapshot();
        assert.ok(saved?.phase === "finalized");

        const restored = await Git.open(repo, saved);
        assert.deepEqual(restored.snapshot(), saved);
        const destination = await rework("agent");
        assert.equal(destination, join(repo, "_stored_changes", "agent-rework-worktree"));
        assert.equal(git(repo, "branch", "--show-current"), "main");
        assert.equal(git(repo, "branch", "--list", "agent"), "");
        assert.equal(git(destination, "branch", "--show-current"), "agent-rework");
        assert.equal(git(destination, "rev-parse", "HEAD"), finalized.finalHead);
        assert.equal(await readFile(join(destination, "agent.txt"), "utf8"), "agent\n");
    });
});

test("detects external branch and HEAD changes despite cached checkout information", async () => {
    await fixture(async (repo, feature) => {
        const { safe } = await prepareIn(repo);
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        const finalized = await finalizeIn(safe);
        const saved = (await Git.forBranch("agent")).snapshot();
        assert.ok(saved?.phase === "finalized");

        git(repo, "switch", "-c", "external");
        const restored = await Git.open(repo, saved);
        await assert.rejects(undo("agent"), /Original branch main has no worktree/);
        assert.equal(finalizedChange(restored).finalHead, finalized.finalHead);

        git(repo, "switch", "main");
        await writeFile(join(repo, "later.txt"), "later\n");
        git(repo, "add", "later.txt");
        git(repo, "commit", "-m", "later change");
        const head = git(repo, "rev-parse", "HEAD");
        await assert.rejects(undo("agent"), /Original branch moved/);
        assert.equal(git(repo, "rev-parse", "HEAD"), head);
        assert.equal(finalizedChange(restored).finalHead, finalized.finalHead);
    });
});

test("keeps original and feature checkout contexts distinct", async () => {
    await fixture(async (repo, feature) => {
            await prepare("agent");
            assert.equal(process.cwd(), repo);
            assert.equal(git(repo, "branch", "--show-current"), "main");
            assert.equal(git(feature, "branch", "--show-current"), "agent");
            assert.equal(git(repo, "status", "--porcelain"), "");
            assert.equal(git(feature, "status", "--porcelain"), "");

            await writeFile(join(feature, "agent.txt"), "agent\n");
            git(feature, "add", "agent.txt");
            git(feature, "commit", "-m", "agent change");
            await finalize("agent");
            assert.equal(process.cwd(), repo);
            assert.equal(git(repo, "branch", "--show-current"), "main");
            assert.equal(git(feature, "branch", "--show-current"), "agent");
            assert.equal(await readFile(join(repo, "agent.txt"), "utf8"), "agent\n");
    });
});

test("rejects invalid lifecycle transitions before mutation", async () => {
    await fixture(async (repo, feature) => {
        const head = git(repo, "rev-parse", "HEAD");
        const status = git(repo, "status", "--porcelain");
        const worktrees = git(repo, "worktree", "list", "--porcelain");
        const idle = await Git.open(repo);
        await assert.rejects(finalize("agent"));
        await assert.rejects(undo("agent"));
        await assert.rejects(rework("agent"));
        assert.equal(idle.snapshot(), undefined);
        assert.equal(git(repo, "rev-parse", "HEAD"), head);
        assert.equal(git(repo, "status", "--porcelain"), status);
        assert.equal(git(repo, "worktree", "list", "--porcelain"), worktrees);

        const { safe } = await prepareIn(repo);
        const preparedSnapshot = safe.snapshot();
        const preparedHead = git(repo, "rev-parse", "HEAD");
        await assert.rejects(prepare("agent"), /already exists/);
        await assert.rejects(undo("agent"), /No finalized safe change/);
        await assert.rejects(rework("agent"), /No finalized safe change/);
        assert.deepEqual(safe.snapshot(), preparedSnapshot);
        assert.equal(git(repo, "rev-parse", "HEAD"), preparedHead);
        assert.equal(git(repo, "branch", "--list", "other"), "");
        assert.equal(git(repo, "worktree", "list", "--porcelain").includes("other-worktree"), false);

        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        await finalizeIn(safe);
        const finalizedSnapshot = (await Git.forBranch("agent")).snapshot();
        const finalizedHead = git(repo, "rev-parse", "HEAD");
        await assert.rejects(prepare("agent"), /already exists/);
        await assert.rejects(finalize("agent"), /No prepared safe change/);
        assert.deepEqual((await Git.forBranch("agent")).snapshot(), finalizedSnapshot);
        assert.equal(git(repo, "rev-parse", "HEAD"), finalizedHead);
        assert.equal(git(repo, "branch", "--list", "other"), "");
        assert.equal(git(repo, "worktree", "list", "--porcelain").includes("other-worktree"), false);
    });
});

test("returned snapshots cannot mutate the instance's internal state", async () => {
    await fixture(async (repo) => {
        const { safe } = await prepareIn(repo);
        const snapshot = safe.snapshot();
        if (snapshot?.phase !== "prepared") throw new Error("Expected prepared state");
        snapshot.change.originalBranch = "mutated";
        snapshot.change.featureBranch = "mutated";
        (snapshot as { phase: "prepared" | "finalized" }).phase = "finalized";

        const fresh = safe.snapshot();
        assert.notEqual(fresh, snapshot);
        assert.ok(fresh?.phase === "prepared");
        assert.equal(fresh.change.originalBranch, "main");
        assert.equal(fresh.change.featureBranch, "agent");

        const restored = await Git.open(repo, fresh);
        fresh.change.originalBranch = "changed-after-open";
        const restoredState = restored.snapshot();
        assert.ok(restoredState?.phase === "prepared");
        assert.equal(restoredState.change.originalBranch, "main");
    });
});

test("open represents detached HEAD and prepare still rejects it", async () => {
    await fixture(async (repo) => {
        git(repo, "checkout", "--detach", "HEAD");
        const safe = await Git.open(repo);
        assert.equal(safe.snapshot(), undefined);
        await assert.rejects(prepare("agent"));
        assert.equal(git(repo, "status", "--porcelain"), "");
        assert.equal(git(repo, "worktree", "list", "--porcelain").includes("_stored_changes"), false);
        assert.equal(safe.snapshot(), undefined);
    });
});

test("open distinguishes detached HEAD from missing or invalid checkouts", async () => {
    await fixture(async (repo) => {
        await assert.rejects(Git.open(join(repo, "missing")), /does not exist/);
        const nonRepo = join(repo, "..", "not-a-git-repo");
        await mkdir(nonRepo);
        await assert.rejects(Git.open(nonRepo), /not a git repository/);

        git(repo, "checkout", "--detach", "HEAD");
        const detached = await Git.open(repo);
        assert.equal(detached.snapshot(), undefined);
    });
});

test("open rejects saved state whose feature checkout is invalid", async () => {
    await fixture(async (repo, feature) => {
        const { safe } = await prepareIn(repo);
        const saved = safe.snapshot();
        await rm(feature, { recursive: true, force: true });
        await assert.rejects(Git.open(repo, saved), /does not exist|not a git repository/);
    });
});

test("prepare reports retained worktree and stash after partial setup failure", async () => {
    await fixture(async (repo, feature) => {
        await writeFile(join(repo, "dirty.txt"), "dirty\n");
        const hooks = join(repo, ".git", "hooks");
        await mkdir(hooks, { recursive: true });
        const hook = join(hooks, "pre-commit");
        await writeFile(hook, "#!/bin/sh\necho pre-commit failed >&2\nexit 1\n");
        await chmod(hook, 0o755);

        const safe = await Git.open(repo);
        await assert.rejects(prepare("agent"), (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.ok(error.message.includes(`retained worktree: ${feature}`));
            assert.match(error.message, /retained stash: stash@\{0\} \([0-9a-f]{40}\)/);
            assert.ok(error.cause instanceof Error);
            return true;
        });
        assert.equal(safe.snapshot(), undefined);
        assert.equal(await readFile(join(feature, "dirty.txt"), "utf8"), "dirty\n");
        assert.equal(git(feature, "branch", "--show-current"), "agent");
        assert.match(git(repo, "stash", "list"), /safe-change: prepare agent/);
        assert.equal(git(repo, "status", "--porcelain"), "");
    });
});
