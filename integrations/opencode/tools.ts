import { resolve } from "node:path";
import { Plugin } from "@opencode/plugin";
import { prepareSafeChange } from "../../core/stages/prepare-safe-change.js";
import { finalizeSafeChange } from "../../core/stages/finalize-safe-change.js";
import { reworkSafeChange, undoSafeChange } from "../../core/stages/undo-safe-change.js";
import type { FinalizedSafeChange, SafeChange } from "../../core/types.js";

type State =
    | { phase: "prepared"; change: SafeChange }
    | { phase: "finalized"; change: FinalizedSafeChange };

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
        const directory = ctx.location.project.canonical;
        const key = `change:${directory}`;
        const state = async () => await ctx.storage.get(key) as State | undefined;

        await ctx.tool.transform((editor) => {
            editor.namespace({
                name: "safe_change",
                description: "Isolate a code change in a Git worktree, merge it, undo it, or move it to a new worktree for rework.",
            });

            editor.add({
                name: "prepare",
                description: "Create a feature worktree and branch; commit existing edits there. Call before making the code change.",
                input: {
                    type: "object",
                    properties: {
                        path: { type: "string", minLength: 1 },
                        branch: { type: "string", minLength: 1 },
                    },
                    required: ["path", "branch"],
                    additionalProperties: false,
                },
                options: { namespace: "safe_change", codemode: false },
                execute: (input, call) => exclusive(key, async () => {
                    if (await state()) throw new Error("A safe change is already active for this project");
                    const { path, branch } = input as { path: string; branch: string };
                    const destination = resolve(directory, path);
                    await ctx.permission.assert({
                        sessionID: call.sessionID,
                        agent: call.agent,
                        source: { type: "tool", messageID: call.messageID, id: call.id },
                        action: "edit",
                        resources: [directory, destination],
                    });
                    const change = await prepareSafeChange(destination, branch, directory);
                    await ctx.storage.set(key, { phase: "prepared", change });
                    return {
                        content: `Prepared ${branch} at ${destination}. Make and commit the code change in that worktree, then call safe_change_finalize.`,
                    };
                }),
            });

            editor.add({
                name: "finalize",
                description: "Merge the prepared branch back into the original checkout, restoring pending edits.",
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
                    const change = await finalizeSafeChange(current.change, directory);
                    await ctx.storage.set(key, { phase: "finalized", change });
                    return {
                        content: [
                            `Merged ${change.featureBranch} into ${change.originalBranch} in ${directory}.`,
                            `Run these from ${directory}:`,
                            `Review agent changes: git diff ${change.loopStart} ${change.loopEnd}`,
                            `Review all merged changes: git diff ${change.base} ${change.finalHead}`,
                            `Review original-branch commits during the loop: git diff ${change.base} ${change.preMergeHead}`,
                            "Pending uncommitted edits were restored separately. Call safe_change_undo to remove the agent change, or safe_change_rework to keep it in a new branch and worktree.",
                        ].join("\n"),
                    };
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
                    await undoSafeChange(current.change, directory);
                    await ctx.storage.remove(key);
                    return { content: `Removed the agent change; ${directory} is back at its pre-merge state.` };
                }),
            });

            editor.add({
                name: "rework",
                description: "Restore the original branch to its pre-merge state and keep the merged result in a new branch and worktree for rework.",
                input: {
                    type: "object",
                    properties: {
                        path: { type: "string", minLength: 1 },
                        branch: { type: "string", minLength: 1 },
                    },
                    required: ["path", "branch"],
                    additionalProperties: false,
                },
                options: { namespace: "safe_change", codemode: false },
                execute: (input, call) => exclusive(key, async () => {
                    const current = await state();
                    if (current?.phase !== "finalized") throw new Error("No finalized safe change for this project");
                    const { path, branch } = input as { path: string; branch: string };
                    const destination = resolve(directory, path);
                    await ctx.permission.assert({
                        sessionID: call.sessionID,
                        agent: call.agent,
                        source: { type: "tool", messageID: call.messageID, id: call.id },
                        action: "edit",
                        resources: [directory, current.change.path, destination],
                    });
                    await reworkSafeChange(current.change, destination, branch, directory);
                    await ctx.storage.remove(key);
                    return {
                        content: `Restored ${current.change.originalBranch} to its pre-merge state in ${directory}. The merged result is preserved for rework on branch ${branch} at ${destination}.`,
                    };
                }),
            });
        });
    },
});
