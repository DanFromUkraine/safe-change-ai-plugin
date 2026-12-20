import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { default: plugin } = await import(process.env.SAFE_CHANGE_PLUGIN_ENTRY ??
    "../dist/integrations/opencode/tools.js");

function git(cwd, ...args) {
    return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

test("the OpenCode plugin prepares, finalizes, undoes, and reworks in the current repository", async () => {
    const root = await mkdtemp(join(tmpdir(), "safe-change-opencode-"));
    const repo = join(root, "repo");
    const feature = join(repo, "_stored_changes", "agent-worktree");
    const storage = new Map();
    const tools = new Map();
    const approvals = [];
    const ctx = {
        location: { project: { canonical: repo } },
        storage: {
            get: async (key) => storage.get(key),
            set: async (key, value) => { storage.set(key, value); },
            remove: async (key) => { storage.delete(key); },
        },
        permission: { assert: async (request) => { approvals.push(request.resources); } },
        tool: {
            transform: async (register) => register({
                namespace: () => {},
                add: (tool) => { tools.set(tool.name, tool); },
            }),
        },
    };
    const call = { sessionID: "test", agent: "build", messageID: "test", id: "test", signal: new AbortController().signal };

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
        await plugin.setup(ctx);
        assert.deepEqual([...tools.keys()], ["prepare", "finalize", "review", "review_feedback", "undo", "rework"]);
        await assert.rejects(tools.get("review").execute({ range: "agent" }, call), /No finalized safe change/);

        const preparing = tools.get("prepare").execute({ branch: "agent" }, call);
        await assert.rejects(tools.get("prepare").execute({ branch: "other" }, call),
            /operation is already running/);
        await preparing;
        assert.equal(git(feature, "branch", "--show-current"), "agent");
        await assert.rejects(tools.get("prepare").execute({ branch: "other" }, call),
            /already active/);
        await writeFile(join(feature, "agent.txt"), "agent\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change");

        tools.clear();
        await plugin.setup(ctx);
        const result = await tools.get("finalize").execute({}, call);
        assert.match(result.content, /Review agent changes: git diff/);
        assert.match(result.content, /Review all merged changes: git diff/);
        assert.match(result.content, /On selection, call safe_change_review yourself/);
        assert.equal(await readFile(join(repo, "agent.txt"), "utf8"), "agent\n");
        await assert.rejects(tools.get("finalize").execute({}, call), /No prepared safe change/);

        storage.set(`review:${repo}`, { sessionId: "test-review" });
        await writeFile(join(feature, "dirty.txt"), "pending\n");
        await assert.rejects(tools.get("undo").execute({}, call), /changed|dirty/i);
        assert.equal(storage.get(`review:${repo}`).sessionId, "test-review");
        await rm(join(feature, "dirty.txt"));
        await tools.get("undo").execute({}, call);
        assert.equal(git(repo, "status", "--porcelain"), "");
        assert.equal(git(repo, "branch", "--list", "agent"), "");
        assert.equal(git(repo, "worktree", "list", "--porcelain").includes(feature), false);
        assert.equal(storage.size, 0);

        await assert.rejects(tools.get("rework").execute({
            branch: "agent",
        }, call), /No finalized safe change/);
        await tools.get("prepare").execute({ branch: "agent" }, call);
        assert.equal((await readFile(join(repo, ".git", "info", "exclude"), "utf8"))
            .split("/_stored_changes/").length - 1, 1);
        await writeFile(join(feature, "agent.txt"), "agent for rework\n");
        git(feature, "add", "agent.txt");
        git(feature, "commit", "-m", "agent change for rework");
        await tools.get("finalize").execute({}, call);
        storage.set(`review:${repo}`, { sessionId: "test-review" });
        const rework = join(repo, "_stored_changes", "agent-rework-worktree");
        await writeFile(join(feature, "dirty.txt"), "pending\n");
        await assert.rejects(tools.get("rework").execute({
            branch: "agent",
        }, call), /changed|dirty/i);
        assert.equal(storage.get(`review:${repo}`).sessionId, "test-review");
        await rm(join(feature, "dirty.txt"));
        const resultRework = await tools.get("rework").execute({
            branch: "agent",
        }, call);
        assert.match(resultRework.content, /agent-rework/);
        assert.match(resultRework.content, /rework/);
        assert.equal(git(rework, "branch", "--show-current"), "agent-rework");
        assert.equal(await readFile(join(rework, "agent.txt"), "utf8"), "agent for rework\n");
        assert.equal(git(repo, "status", "--porcelain"), "");
        assert.equal(git(repo, "branch", "--list", "agent"), "");
        assert.equal(git(repo, "worktree", "list", "--porcelain").includes(feature), false);
        assert.equal(storage.size, 0);
        assert.equal(approvals.length, 8);
    } finally {
        process.chdir(previous);
        await rm(root, { recursive: true, force: true });
    }
});
