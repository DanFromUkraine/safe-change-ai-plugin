import { realpath } from "node:fs/promises";
import { Plugin } from "@opencode/plugin";
import { Schema } from "effect";
import { Git } from "../../core/git.ts";
import { prepare } from "../../core/stages/prepare.ts";
import { finalize } from "../../core/stages/finalize.ts";
import { undo } from "../../core/stages/undo.ts";
import { rework } from "../../core/stages/rework.ts";
import type { SafeChangeState } from "../../core/types.ts";
import { HunkClient } from "../../core/hunk-integration/client.ts";
import { captureFeedback, gitDiff, openReview, planReview } from "../../core/hunk-integration/review.ts";
import type { ReviewState, ReviewStore } from "../../core/hunk-integration/types.ts";

const changeInput = Schema.Struct({
    branch: Schema.String.check(Schema.isMinLength(1)),
});

const reviewInput = Schema.Struct({
    range: Schema.Literals(["agent", "all", "original"]),
});

const active = new Set<string>();

async function exclusive<T>(key: string, operation: () => Promise<T>): Promise<T> {
    if (active.has(key)) throw new Error("A safe change operation is already running for this project");
    active.add(key);
    try {
        return await operation();
    } finally {
        active.delete(key);
    }
}

export default Plugin.define({
    id: "safe-change",
    async setup(ctx) {
        const directory = await realpath((await Git.current()).original.directory);
        const key = `change:${directory}`;
        const reviewKey = `review:${directory}`;
        const state = async () => await ctx.storage.get(key) as SafeChangeState | undefined;
        const reviewStore: ReviewStore = {
            get: async () => await ctx.storage.get(reviewKey) as ReviewState | undefined,
            set: async (review) => { await ctx.storage.set(reviewKey, review); },
        };

        await ctx.tool.transform((editor) => {
            editor.namespace({
                name: "safe_change",
                description: "Isolate a code change, merge it, offer three Hunk review ranges, capture user feedback, then keep, undo, or rework as requested.",
            });

            editor.add({
                name: "prepare",
                description: "Create a feature branch in _stored_changes and commit existing edits there. Call before making the code change.",
                input: changeInput,
                options: { namespace: "safe_change", codemode: false },
                execute: (input, call) => exclusive(key, async () => {
                    if (await state()) throw new Error("A safe change is already active for this project");
                    const { branch } = input;
                    const git = await Git.current();
                    const destination = git.storedWorktreePath(branch);
                    await ctx.permission.assert({
                        sessionID: call.sessionID,
                        agent: call.agent,
                        source: { type: "tool", messageID: call.messageID, id: call.id },
                        action: "edit",
                        resources: [directory, destination],
                    });
                    const next: SafeChangeState = { phase: "prepared", change: await prepare(branch) };
                    await ctx.storage.set(key, next);
                    return {
                        content: `Prepared ${branch} at ${destination}. Make and commit the code change in that worktree, then call safe_change_finalize.`,
                    };
                }),
            });

            editor.add({
                name: "finalize",
                description: "Merge the prepared branch, restoring pending edits. Afterwards offer the user agent/all/original review ranges and control Hunk with safe_change_review.",
                input: { type: "object", properties: {}, additionalProperties: false },
                options: { namespace: "safe_change", codemode: false },
                execute: (_input, call) => exclusive(key, async () => {
                    const current = await state();
                    if (current?.phase !== "prepared") throw new Error("No prepared safe change for this project");
                    await ctx.permission.assert({
                        sessionID: call.sessionID,
                        agent: call.agent,
                        source: { type: "tool", messageID: call.messageID, id: call.id },
                        action: "edit",
                        resources: [directory, current.change.path],
                    });
                    const next: SafeChangeState = { phase: "finalized", change: await finalize(current.change.featureBranch) };
                    await ctx.storage.set(key, next);
                    const { change } = next;
                    return {
                        content: [
                            `Merged ${change.featureBranch} into ${change.originalBranch} in ${directory}.`,
                            "Offer the user these choices. On selection, call safe_change_review yourself; do not ask the user to copy terminal commands:",
                            '- Agent changes only: safe_change_review {"range":"agent"}',
                            '- All merged changes: safe_change_review {"range":"all"}',
                            '- Original-branch commits during the loop: safe_change_review {"range":"original"}',
                            `Git fallbacks, run from ${directory}:`,
                            `Review agent changes: ${gitDiff(planReview(change, "agent", directory))}`,
                            `Review all merged changes: ${gitDiff(planReview(change, "all", directory))}`,
                            `Review original-branch commits during the loop: ${gitDiff(planReview(change, "original", directory))}`,
                            "These reviews exclude restored uncommitted edits. The user can also keep the result, ask for safe_change_undo, or call safe_change_rework with the feature branch to preserve the result in its derived rework worktree.",
                        ].join("\n"),
                    };
                }),
            });

            editor.add({
                name: "review",
                description: "Open the user's chosen committed diff in Hunk, or switch the existing window. Keep it open until safe_change_review_feedback captures the notes.",
                input: reviewInput,
                options: { namespace: "safe_change", codemode: false },
                execute: (input, call) => exclusive(key, async () => {
                    const current = await state();
                    if (current?.phase !== "finalized") throw new Error("No finalized safe change for this project");
                    const { range } = input;
                    const plan = planReview(current.change, range, directory);
                    await ctx.permission.assert({
                        sessionID: call.sessionID, agent: call.agent,
                        source: { type: "tool", messageID: call.messageID, id: call.id },
                        action: "safe_change_review", resources: [directory],
                    });
                    try {
                        const client = await HunkClient.create(directory, call.signal);
                        return { content: JSON.stringify(await openReview(current.change, plan, reviewStore, client, call.signal)) };
                    } catch (error) {
                        call.signal.throwIfAborted();
                        throw new Error(`${String(error)}\nFallback from ${directory}: ${gitDiff(plan)}`, { cause: error });
                    }
                }),
            });

            editor.add({
                name: "review_feedback",
                description: 'Read and persist user notes from Hunk when the user says "review ready". Capture before closing the window or undo/rework; empty notes do not mean approval.',
                input: { type: "object", properties: {}, additionalProperties: false },
                options: { namespace: "safe_change", codemode: false },
                execute: (_input, call) => exclusive(key, async () => {
                    const current = await state();
                    if (current?.phase !== "finalized") throw new Error("No finalized safe change for this project");
                    await ctx.permission.assert({
                        sessionID: call.sessionID, agent: call.agent,
                        source: { type: "tool", messageID: call.messageID, id: call.id },
                        action: "safe_change_review", resources: [directory],
                    });
                    const client = await HunkClient.create(directory, call.signal);
                    return { content: JSON.stringify(await captureFeedback(current.change, reviewStore, client, call.signal)) };
                }),
            });

            editor.add({
                name: "undo",
                description: "Remove the finalized agent change and its worktree, restoring the original edits. Refuses if the checkouts changed.",
                input: { type: "object", properties: {}, additionalProperties: false },
                options: { namespace: "safe_change", codemode: false },
                execute: (_input, call) => exclusive(key, async () => {
                    const current = await state();
                    if (current?.phase !== "finalized") throw new Error("No finalized safe change for this project");
                    await ctx.permission.assert({
                        sessionID: call.sessionID,
                        agent: call.agent,
                        source: { type: "tool", messageID: call.messageID, id: call.id },
                        action: "edit",
                        resources: [directory, current.change.path],
                    });
                    await undo(current.change.featureBranch);
                    await ctx.storage.remove(key);
                    await ctx.storage.remove(reviewKey);
                    return { content: `Removed the agent change; ${directory} is back at its pre-merge state. Any open Hunk window is no longer an active plugin review.` };
                }),
            });

            editor.add({
                name: "rework",
                description: "Pass the active feature branch; restore the original and preserve the merged result in its derived rework worktree under _stored_changes.",
                input: changeInput,
                options: { namespace: "safe_change", codemode: false },
                execute: (input, call) => exclusive(key, async () => {
                    const current = await state();
                    if (current?.phase !== "finalized") throw new Error("No finalized safe change for this project");
                    const { branch } = input;
                    if (branch !== current.change.featureBranch) {
                        throw new Error("Rework requires the active feature branch");
                    }
                    const destination = (await Git.current()).storedWorktreePath(`${branch}-rework`);
                    await ctx.permission.assert({
                        sessionID: call.sessionID,
                        agent: call.agent,
                        source: { type: "tool", messageID: call.messageID, id: call.id },
                        action: "edit",
                        resources: [directory, current.change.path, destination],
                    });
                    await rework(branch);
                    await ctx.storage.remove(key);
                    await ctx.storage.remove(reviewKey);
                    return {
                        content: `Restored ${current.change.originalBranch} to its pre-merge state in ${directory}. The merged result is preserved for rework on branch ${branch}-rework at ${destination}. Any open Hunk window is no longer an active plugin review.`,
                    };
                }),
            });
        });
    },
});
