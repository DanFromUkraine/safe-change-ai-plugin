// Public Hunk CLI only. Commands use argv, bounded output, and cancellation; no shell or daemon HTTP.
import { execFile } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { delimiter, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { HunkSession, ReviewClient, ReviewPlan, UserNote } from "./types.js";

async function executable(name: string): Promise<string> {
    for (const directory of (process.env.PATH ?? "").split(delimiter)) {
        const path = resolve(directory, name);
        try {
            await access(path, constants.X_OK);
            return path;
        } catch { /* Try the next PATH entry. */ }
    }
    throw new Error(`Missing ${name} executable in PATH`);
}

function run(file: string, args: string[], cwd: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        execFile(file, args, { cwd, signal, timeout: 10_000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" },
            (error, stdout, stderr) => {
                if (error) {
                    if (signal.aborted) return reject(signal.reason);
                    return reject(new Error(`${file}: ${stderr.trim() || stdout.trim() || error.message}`));
                }
                resolve(stdout.trim());
            });
    });
}

function object(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function incompatible(value: unknown): never {
    throw new Error(`Unsupported or incompatible Hunk response: ${JSON.stringify(value)}`);
}

function session(value: unknown): HunkSession {
    if (!object(value) || typeof value.sessionId !== "string" || !value.sessionId ||
        typeof value.cwd !== "string" ||
        (value.repoRoot !== undefined && typeof value.repoRoot !== "string") ||
        (value.review !== undefined && (!object(value.review) || typeof value.review.kind !== "string" ||
            (value.review.base !== undefined && typeof value.review.base !== "string") ||
            (value.review.head !== undefined && typeof value.review.head !== "string")))) incompatible(value);
    return value as HunkSession;
}

const noteFields = new Set([
    "noteId", "parentId", "source", "filePath", "hunkIndex", "oldRange", "newRange",
    "body", "title", "author", "createdAt", "updatedAt", "editable",
]);
const nonnegative = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;

function userNote(value: unknown): UserNote {
    if (!object(value) || Object.keys(value).some((key) => !noteFields.has(key)) ||
        value.source !== "user" || typeof value.editable !== "boolean" ||
        ["noteId", "filePath", "body", "createdAt"].some((key) => typeof value[key] !== "string") ||
        ["parentId", "title", "author", "updatedAt"].some((key) =>
            value[key] !== undefined && typeof value[key] !== "string") ||
        (value.hunkIndex !== undefined && !nonnegative(value.hunkIndex)) ||
        ["oldRange", "newRange"].some((key) => value[key] !== undefined &&
            (!Array.isArray(value[key]) || value[key].length !== 2 || !value[key].every(nonnegative)))) {
        incompatible(value);
    }
    return value as UserNote;
}

function checkEnvironment(): void {
    if (process.env.HUNK_MCP_DISABLE === "1") {
        throw new Error("HUNK_MCP_DISABLE=1 prevents Hunk session registration");
    }
    if (["HUNK_RUNTIME_DIR", "HUNK_MCP_HOST", "HUNK_MCP_PORT", "HUNK_MCP_UNSAFE_ALLOW_REMOTE"]
        .some((key) => process.env[key])) {
        throw new Error("Custom Hunk daemon environment is unsupported by Ghostty IPC; use the default local daemon environment");
    }
}

export class HunkClient implements ReviewClient {
    private constructor(readonly version: string, private readonly binary: string, private readonly cwd: string) {}

    static async create(cwd: string, signal: AbortSignal): Promise<HunkClient> {
        checkEnvironment();
        const binary = await executable("hunk");
        const version = await run(binary, ["--version"], cwd, signal);
        if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Cannot parse Hunk version: ${version}`);
        if (!["0.25.0", "0.26.0"].includes(version)) {
            throw new Error(`Unsupported Hunk version ${version}; expected 0.25.0 or 0.26.0`);
        }
        const diffHelp = await run(binary, ["diff", "--help"], cwd, signal);
        const sessionHelp = await run(binary, ["session", "--help"], cwd, signal);
        if (!diffHelp.includes("[targets...]") ||
            !["session list", "session get", "session reload", "session comment list", "--type", "--json"]
                .every((flag) => sessionHelp.includes(flag))) {
            throw new Error("Unsupported Hunk CLI: installed diff/session help does not match the review contract");
        }
        return new HunkClient(version, binary, cwd);
    }

    private async json(args: string[], signal: AbortSignal): Promise<Record<string, unknown>> {
        try {
            const raw = await run(this.binary, ["session", ...args], this.cwd, signal);
            let value: unknown;
            try { value = JSON.parse(raw); } catch { incompatible(raw); }
            if (!object(value) || "error" in value || value.kind === "daemon-build-mismatch") incompatible(value);
            return value;
        } catch (error) {
            if (String(error).includes("daemon-build-mismatch")) {
                throw new Error(`${String(error)}\nRun hunk daemon status. Restarting disconnects old-build windows and can lose notes; no restart was attempted.`);
            }
            throw error;
        }
    }

    async list(signal: AbortSignal): Promise<HunkSession[]> {
        const value = await this.json(["list", "--json"], signal);
        if (!Array.isArray(value.sessions)) incompatible(value);
        const sessions = value.sessions.map(session);
        if (new Set(sessions.map((item) => item.sessionId)).size !== sessions.length) incompatible(value);
        return sessions;
    }

    async get(id: string, signal: AbortSignal): Promise<HunkSession | undefined> {
        try {
            const value = await this.json(["get", id, "--json"], signal);
            const found = session(value.session);
            if (found.sessionId !== id) incompatible(value);
            return found;
        } catch (error) {
            signal.throwIfAborted();
            // Confirm disappearance independently; transport and schema failures are not stale sessions.
            if (!/No active session matches|No active Hunk sessions/.test(String(error))) throw error;
            if (!(await this.list(signal)).some((item) => item.sessionId === id)) return undefined;
            throw error;
        }
    }

    async launch(plan: ReviewPlan, signal: AbortSignal): Promise<void> {
        if (process.platform !== "linux") throw new Error("The Hunk launcher requires Ghostty GTK on Linux");
        const ghostty = await executable("ghostty");
        const info = await run(ghostty, ["--version"], this.cwd, signal);
        const match = /^Ghostty (\d+)\.(\d+)\.(\d+)/m.exec(info);
        if (!match) throw new Error(`Cannot parse Ghostty version: ${info}`);
        if (!/app runtime\s*:\s*\.gtk/.test(info) ||
            (Number(match[1]) < 1 || (Number(match[1]) === 1 && Number(match[2]) < 4))) {
            throw new Error("Unsupported terminal: Ghostty >=1.4.0 with GTK is required");
        }
        await run(ghostty, [
            "+new-window", `--working-directory=${plan.cwd}`, "-e", this.binary, "diff", plan.from, plan.to,
        ], this.cwd, signal);
    }

    async reload(id: string, plan: ReviewPlan, signal: AbortSignal): Promise<void> {
        const value = await this.json(["reload", id, "--json", "--", "diff", plan.from, plan.to], signal);
        if (!object(value.result) || value.result.sessionId !== id || typeof value.result.title !== "string" ||
            !nonnegative(value.result.fileCount)) incompatible(value);
    }

    async comments(id: string, signal: AbortSignal): Promise<UserNote[]> {
        const value = await this.json(["comment", "list", id, "--type", "user", "--json"], signal);
        if (!Array.isArray(value.comments)) incompatible(value);
        const comments = value.comments.map(userNote);
        if (new Set(comments.map((note) => note.noteId)).size !== comments.length) incompatible(value);
        // comment list is a snapshot projection, so reject visible truncation and concurrent edits.
        const observed = await this.json(["get", id, "--json"], signal);
        if (session(observed.session).sessionId !== id) incompatible(observed);
        const snapshot = (observed.session as Record<string, unknown>).snapshot;
        if (!object(snapshot) || !object(snapshot.state) || !Array.isArray(snapshot.state.reviewNotes) ||
            !nonnegative(snapshot.state.reviewNoteCount)) incompatible(observed);
        const notes = snapshot.state.reviewNotes;
        const users = notes.filter((note) => object(note) && note.source === "user").map(userNote);
        const byId = new Map(comments.map((note) => [note.noteId, note]));
        if (snapshot.state.reviewNoteCount !== notes.length || users.length !== comments.length ||
            new Set(users.map((note) => note.noteId)).size !== users.length ||
            users.some((note) => !isDeepStrictEqual(note, byId.get(note.noteId)))) {
            throw new Error("Feedback capture incomplete: snapshot counts or notes changed; keep Hunk open and retry capture");
        }
        return comments;
    }
}
