import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { prepareSafeChange } from "../core/stages/prepare-safe-change.ts";
import { finalizeSafeChange } from "../core/stages/finalize-safe-change.ts";
import { reworkSafeChange, undoSafeChange } from "../core/stages/undo-safe-change.ts";

function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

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

test("prepare commits existing edits; finalize merges the agent change and restores pending edits", async () => {
    await fixture(async (repo, feature) => {
        await writeFile(join(repo, "base.txt"), "edited before\n");
        git(repo, "add", "base.txt");
        await writeFile(join(repo, "before.txt"), "untracked before\n");
        const base = git(repo, "rev-parse", "HEAD");

        const change = await prepareSafeChange("agent");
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

        const finalized = await finalizeSafeChange(change);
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
        await assert.rejects(prepareSafeChange("agent"), /already exists/);
        assert.equal(await readFile(join(feature, "keep.txt"), "utf8"), "keep\n");
        assert.equal(git(repo, "branch", "--list", "agent"), "");
    });
});

test("prepare rejects branch names that cannot be one safe directory name", async () => {
    await fixture(async (repo) => {
        for (const branch of ["feature/topic", "feature\\topic", "feature:topic", "name.", ""]) {
            await assert.rejects(prepareSafeChange(branch), /Invalid worktree branch name/);
        }
        assert.equal(git(repo, "worktree", "list", "--porcelain").includes("_stored_changes"), false);
    });
});

test("finalize aborts a conflicting merge and restores pending original edits", async () => {
    await fixture(async (repo, feature) => {
        const change = await prepareSafeChange("agent");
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

        await assert.rejects(finalizeSafeChange(change), /hit conflicts and was aborted/);
        assert.equal(git(repo, "rev-parse", "HEAD"), head);
        assert.equal(git(repo, "status", "--porcelain"), pendingStatus);
        assert.equal(await readFile(join(repo, "base.txt"), "utf8"), "human\n");
        assert.equal(git(feature, "branch", "--show-current"), "agent");
        assert.match(git(repo, "stash", "list"), /safe-change: finalize agent/);
    });
});

test("undo removes a merged feature and keeps original branch commits", async () => {
    await fixture(async (repo, feature) => {
        const change = await prepareSafeChange("agent");
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        await writeFile(join(repo, "other.txt"), "human\n");
        git(repo, "add", "other.txt");
        git(repo, "commit", "-m", "human change");
        const head = git(repo, "rev-parse", "HEAD");

        const finalized = await finalizeSafeChange(change);
        await undoSafeChange(finalized);

        assert.equal(git(repo, "rev-parse", "HEAD"), head);
        assert.equal(git(repo, "status", "--porcelain"), "");
        assert.equal(git(repo, "branch", "--list", "agent"), "");
        assert.equal(git(repo, "worktree", "list", "--porcelain").includes(feature), false);
        assert.equal(await readFile(join(repo, "other.txt"), "utf8"), "human\n");
    });
});

test("undo restores both saved sets of user edits, including staged and untracked", async () => {
    await fixture(async (repo, feature) => {
        await writeFile(join(repo, "before.txt"), "before\n");
        git(repo, "add", "before.txt");
        await writeFile(join(repo, "before-untracked.txt"), "untracked before\n");
        const base = git(repo, "rev-parse", "HEAD");
        const change = await prepareSafeChange("agent");
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        await writeFile(join(repo, "during.txt"), "during\n");
        git(repo, "add", "during.txt");
        await writeFile(join(repo, "during-untracked.txt"), "untracked during\n");

        const finalized = await finalizeSafeChange(change);
        await undoSafeChange(finalized);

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
        const change = await prepareSafeChange("agent");
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        const finalized = await finalizeSafeChange(change);

        await writeFile(join(repo, "agent.txt"), "edited after merge\n");
        await assert.rejects(undoSafeChange(finalized), /Original worktree changed/);
        assert.equal(git(repo, "rev-parse", "HEAD"), finalized.finalHead);
        assert.equal(await readFile(join(repo, "agent.txt"), "utf8"), "edited after merge\n");
        assert.equal(git(repo, "branch", "--list", "agent").length > 0, true);
    });
});

test("undo refuses to delete a feature worktree with new changes", async () => {
    await fixture(async (repo, feature) => {
        const change = await prepareSafeChange("agent");
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        const finalized = await finalizeSafeChange(change);

        await writeFile(join(feature, "later.txt"), "keep\n");
        await assert.rejects(undoSafeChange(finalized), /Feature worktree changed/);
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
        const change = await prepareSafeChange("agent");
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        await writeFile(join(repo, "base.txt"), "before\nmiddle\nchanged last\n");
        const finalized = await finalizeSafeChange(change);
        const status = git(repo, "status", "--porcelain");

        await assert.rejects(undoSafeChange(finalized), /Saved edits overlap/);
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
        const change = await prepareSafeChange("agent");
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");

        await writeFile(join(repo, "during.txt"), "first\n");
        git(repo, "add", "during.txt");
        await writeFile(join(repo, "during.txt"), "first\nsecond unstaged\n");
        const finalized = await finalizeSafeChange(change);
        await undoSafeChange(finalized);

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
        const change = await prepareSafeChange("agent");
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        await writeFile(join(repo, "during.txt"), "human\n");
        git(repo, "add", "during.txt");

        const finalized = await finalizeSafeChange(change);
        await undoSafeChange(finalized);

        assert.equal(git(repo, "status", "--porcelain"), "A  during.txt");
        assert.equal(git(repo, "branch", "--list", "agent"), "");
        assert.equal(git(repo, "stash", "list"), "");
    });
});

test("undo refuses when the original branch has advanced", async () => {
    await fixture(async (repo, feature) => {
        const change = await prepareSafeChange("agent");
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        const finalized = await finalizeSafeChange(change);
        await writeFile(join(repo, "later.txt"), "later\n");
        git(repo, "add", "later.txt");
        git(repo, "commit", "-m", "later change");
        const head = git(repo, "rev-parse", "HEAD");

        await assert.rejects(undoSafeChange(finalized), /Original branch moved/);
        assert.equal(git(repo, "rev-parse", "HEAD"), head);
        assert.equal(git(repo, "branch", "--list", "agent").length > 0, true);
    });
});

test("undo leaves unrelated stash entries untouched", async () => {
    await fixture(async (repo, feature) => {
        await writeFile(join(repo, "unrelated.txt"), "keep in stash\n");
        git(repo, "stash", "push", "--include-untracked", "-m", "unrelated");
        const existing = git(repo, "rev-parse", "stash@{0}");

        const change = await prepareSafeChange("agent");
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        const finalized = await finalizeSafeChange(change);
        await undoSafeChange(finalized);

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
        const change = await prepareSafeChange("agent");
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        await writeFile(join(repo, "base.txt"), [...lines.slice(0, -1), "after\n"].join(""));
        git(repo, "add", "base.txt");
        git(repo, "commit", "-m", "later original change");

        const finalized = await finalizeSafeChange(change);
        await assert.rejects(undoSafeChange(finalized), /overlap with later branch commits/);
        assert.equal(git(repo, "rev-parse", "HEAD"), finalized.finalHead);
        assert.equal(git(repo, "status", "--porcelain"), "");
    });
});

test("rework preserves the merged result in a new branch and restores original edits", async () => {
    await fixture(async (repo, feature) => {
        const rework = join(repo, "_stored_changes", "needs-rework-worktree");
        await writeFile(join(repo, "before.txt"), "staged before\n");
        git(repo, "add", "before.txt");
        await writeFile(join(repo, "before-untracked.txt"), "untracked before\n");
        const change = await prepareSafeChange("agent");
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

        const finalized = await finalizeSafeChange(change);
        assert.equal(await reworkSafeChange(finalized, "needs-rework"), rework);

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
        assert.equal(git(rework, "branch", "--show-current"), "needs-rework");
        assert.equal(git(rework, "rev-parse", "HEAD"), finalized.finalHead);
        assert.equal(git(rework, "status", "--porcelain"), "");
        assert.equal(await readFile(join(rework, "agent.txt"), "utf8"), "agent\n");
        assert.equal(git(repo, "branch", "--list", "agent"), "");
        assert.equal(git(repo, "worktree", "list", "--porcelain").includes(feature), false);
        assert.equal(git(repo, "stash", "list"), "");
    });
});

test("rework refuses an occupied branch or changed worktree without resetting original", async () => {
    await fixture(async (repo, feature) => {
        const rework = join(repo, "_stored_changes", "needs-rework-worktree");
        const change = await prepareSafeChange("agent");
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");
        const finalized = await finalizeSafeChange(change);

        await assert.rejects(reworkSafeChange(finalized, "main"));
        await assert.rejects(reworkSafeChange(finalized, "feature/topic"), /Invalid worktree branch name/);
        assert.equal(git(repo, "rev-parse", "HEAD"), finalized.finalHead);
        git(repo, "branch", "occupied");
        await assert.rejects(reworkSafeChange(finalized, "occupied"));
        assert.equal(git(repo, "worktree", "list", "--porcelain").includes(rework), false);
        await mkdir(rework);
        await writeFile(join(rework, "keep.txt"), "keep\n");
        await assert.rejects(reworkSafeChange(finalized, "needs-rework"), /already exists/);
        assert.equal(await readFile(join(rework, "keep.txt"), "utf8"), "keep\n");
        assert.equal(git(repo, "branch", "--list", "needs-rework"), "");
        await writeFile(join(feature, "later.txt"), "keep\n");
        await assert.rejects(reworkSafeChange(finalized, "needs-rework"),
            /Feature worktree changed/);
        assert.equal(git(repo, "rev-parse", "HEAD"), finalized.finalHead);
        assert.equal(git(repo, "branch", "--list", "needs-rework"), "");
        assert.equal(git(repo, "worktree", "list", "--porcelain").includes(rework), false);
    });
});
