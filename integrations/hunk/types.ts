export type ReviewRange = "agent" | "all" | "original";

export type ReviewPlan = {
    range: ReviewRange;
    from: string;
    to: string;
    cwd: string;
};

export type UserNote = {
    noteId: string;
    parentId?: string;
    source: "user";
    filePath: string;
    hunkIndex?: number;
    oldRange?: [number, number];
    newRange?: [number, number];
    body: string;
    title?: string;
    author?: string;
    createdAt: string;
    updatedAt?: string;
    editable: boolean;
};

export type Feedback = ReviewPlan & {
    sessionId: string;
    capturedAt: string;
    comments: UserNote[];
    anchorsMayBeStale: boolean;
};

export type ReviewState = ReviewPlan & {
    changeFinalHead: string;
    sessionId: string;
    status: "active" | "stale";
    hunkVersion: string;
    anchorsMayBeStale: boolean;
    capturedFeedback?: Feedback;
};

// Only the public CLI fields needed by the adapter, not the full upstream schema.
export type HunkSession = {
    sessionId: string;
    cwd: string;
    repoRoot?: string;
    review?: { kind: string; base?: string; head?: string };
};

export type ReviewStore = {
    get(): Promise<ReviewState | undefined>;
    set(state: ReviewState): Promise<void>;
};

export type ReviewClient = {
    version: string;
    list(signal: AbortSignal): Promise<HunkSession[]>;
    get(id: string, signal: AbortSignal): Promise<HunkSession | undefined>;
    launch(plan: ReviewPlan, signal: AbortSignal): Promise<void>;
    reload(id: string, plan: ReviewPlan, signal: AbortSignal): Promise<void>;
    comments(id: string, signal: AbortSignal): Promise<UserNote[]>;
};
