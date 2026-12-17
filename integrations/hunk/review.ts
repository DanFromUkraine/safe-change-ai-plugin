// Call under the host's project lock. Review metadata is separate from the Git lifecycle state.
import { realpath } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { FinalizedSafeChange } from "../../core/types.js";
import type { HunkSession, ReviewClient, ReviewPlan, ReviewRange, ReviewState, ReviewStore } from "./types.js";

export function planReview(change: FinalizedSafeChange, range: ReviewRange, cwd: string): ReviewPlan {
    const ranges = {
        agent: [change.loopStart, change.loopEnd],
        all: [change.base, change.finalHead],
        original: [change.base, change.preMergeHead],
    } as const;
    if (!Object.hasOwn(ranges, range)) throw new Error(`Unknown review range: ${range}`);
    const [from, to] = ranges[range];
    return { range, from, to, cwd };
}

export function gitDiff(plan: ReviewPlan): string {
    return `git diff ${plan.from} ${plan.to}`;
}

async function matches(session: HunkSession, cwd: string): Promise<boolean> {
    if (!session.repoRoot) return false;
    try {
        return await realpath(session.cwd) === cwd && await realpath(session.repoRoot) === cwd;
    } catch { return false; }
}

async function live(client: ReviewClient, state: ReviewState, signal: AbortSignal): Promise<boolean> {
    const session = await client.get(state.sessionId, signal);
    if (!session) return false;
    if (!await matches(session, state.cwd)) {
        throw new Error("Hunk session no longer belongs to the original project; refusing to control it");
    }
    if (session.review?.kind !== "comparison" || session.review.base !== state.from || session.review.head !== state.to) {
        throw new Error("Hunk review range changed outside the plugin; refusing to label feedback with the wrong commits");
    }
    return true;
}

async function discover(client: ReviewClient, baseline: Set<string>, cwd: string, signal: AbortSignal): Promise<string> {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    let diagnostic = "No matching session registered";
    while (!bounded.aborted) {
        let sessions: HunkSession[];
        try {
            sessions = await client.list(bounded);
        } catch (error) {
            diagnostic = String(error);
            if (diagnostic.includes("daemon-build-mismatch") || diagnostic.includes("incompatible Hunk response")) throw error;
            sessions = [];
        }
        const candidates = [];
        for (const session of sessions) {
            if (!baseline.has(session.sessionId) && await matches(session, cwd)) candidates.push(session);
        }
        if (candidates.length > 1) throw new Error("Ambiguous Hunk sessions; close the extra review windows and retry explicitly");
        if (candidates.length === 1) {
            bounded.throwIfAborted();
            return candidates[0]!.sessionId;
        }
        try { await delay(250, undefined, { signal: bounded }); } catch { break; }
    }
    signal.throwIfAborted();
    throw new Error(`Hunk session registration timed out: ${diagnostic}. Check local loopback access.`);
}

export async function openReview(
    change: FinalizedSafeChange, plan: ReviewPlan, store: ReviewStore, client: ReviewClient, signal: AbortSignal,
) {
    signal.throwIfAborted();
    const saved = await store.get();
    const current = saved?.changeFinalHead === change.finalHead ? saved : undefined;
    if (current && await live(client, current, signal)) {
        const changed = current.from !== plan.from || current.to !== plan.to;
        if (changed) await client.reload(current.sessionId, plan, signal);
        const next: ReviewState = {
            ...current, ...plan, status: "active",
            anchorsMayBeStale: current.anchorsMayBeStale || changed,
        };
        if (changed && !await live(client, next, signal)) throw new Error("Hunk session disappeared during reload");
        await store.set(next);
        return reviewResult(next, changed ? "reloaded" : "reused");
    }
    if (current?.status === "active") {
        await store.set({ ...current, status: "stale" });
        return {
            status: "stale",
            sessionId: current.sessionId,
            fallback: gitDiff(plan),
            message: "The Hunk session is unavailable. Captured feedback was preserved; uncaptured notes cannot be recovered through the CLI. Check the window for a daemon rejection (Hunk 0.25.0 notes must be <=4096 UTF-8 bytes). Ask whether to open a new window, then call safe_change_review again.",
        };
    }
    const baseline = new Set((await client.list(signal)).map((item) => item.sessionId));
    try {
        await client.launch(plan, signal);
        const sessionId = await discover(client, baseline, plan.cwd, signal);
        const next: ReviewState = {
            ...plan, changeFinalHead: change.finalHead, sessionId, status: "active",
            hunkVersion: client.version, anchorsMayBeStale: false,
            ...(current?.capturedFeedback ? { capturedFeedback: current.capturedFeedback } : {}),
        };
        if (!await live(client, next, signal)) throw new Error("Hunk session disappeared during registration");
        await store.set(next);
        return reviewResult(next, "opened");
    } catch (error) {
        throw new Error(`${String(error)}. A window may already be open; no automatic retry was made.`, { cause: error });
    }
}

function reviewResult(state: ReviewState, action: string) {
    return {
        action, sessionId: state.sessionId, range: state.range, from: state.from, to: state.to,
        cwd: state.cwd, fallback: gitDiff(state),
        anchorsMayBeStale: state.anchorsMayBeStale,
        message: "Keep the Hunk window open. When the review is ready, return to OpenCode and send `review ready`; do not close the window before feedback is captured.",
        ...(state.hunkVersion === "0.25.0" ? {
            limit: "Keep each note within 4096 UTF-8 bytes; larger notes can disconnect Hunk 0.25.0 from its daemon.",
        } : {}),
        ...(state.anchorsMayBeStale ? {
            warning: "Reload preserved notes; older anchors may refer to a previous diff. Capture range does not identify each note's original range.",
        } : {}),
    };
}

export async function captureFeedback(
    change: FinalizedSafeChange, store: ReviewStore, client: ReviewClient, signal: AbortSignal,
) {
    const current = await store.get();
    if (!current || current.changeFinalHead !== change.finalHead) {
        throw new Error("No Hunk review for this finalized safe change");
    }
    if (!await live(client, current, signal)) return staleFeedback(current, store);
    let comments;
    try {
        comments = await client.comments(current.sessionId, signal);
    } catch (error) {
        signal.throwIfAborted();
        if (!await live(client, current, signal)) return staleFeedback(current, store);
        throw new Error(`Feedback capture incomplete: ${String(error)}. Previous captured feedback was preserved.`, { cause: error });
    }
    if (!await live(client, current, signal)) return staleFeedback(current, store);
    const capturedFeedback = {
        sessionId: current.sessionId, range: current.range, from: current.from, to: current.to, cwd: current.cwd,
        capturedAt: new Date().toISOString(), comments, anchorsMayBeStale: current.anchorsMayBeStale,
    };
    await store.set({ ...current, status: "active", capturedFeedback });
    return {
        ...capturedFeedback, captureStatus: "best-effort", stale: false,
        message: "Feedback captured. Completeness is not guaranteed. No notes returned does not mean approval. Ask the user whether to keep, undo, or rework.",
    };
}

async function staleFeedback(current: ReviewState, store: ReviewStore) {
    await store.set({ ...current, status: "stale" });
    if (!current.capturedFeedback) {
        throw new Error("Review session is unavailable; uncaptured in-window notes cannot be recovered through the CLI. If the window is still open, check its daemon notice; Hunk 0.25.0 rejects notes over 4096 UTF-8 bytes.");
    }
    return {
        ...current.capturedFeedback, captureStatus: "best-effort", stale: true,
        message: "The session is unavailable; this is the last captured snapshot. Notes added after capture are not included. Check the Hunk window before closing it.",
    };
}
