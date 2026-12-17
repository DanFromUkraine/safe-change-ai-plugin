import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { HunkClient } from "../integrations/opencode/dist/core/hunk-integration/client.js";
import { captureFeedback, openReview, planReview } from "../integrations/opencode/dist/core/hunk-integration/review.js";

const signal = new AbortController().signal;
const change = { base: "a".repeat(40), loopStart: "b".repeat(40), loopEnd: "c".repeat(40),
    preMergeHead: "d".repeat(40), finalHead: "e".repeat(40) };
const note = { noteId: "user:1", source: "user", filePath: "src/Україна.ts", body: "Please simplify.",
    createdAt: "2026-12-17T00:00:00Z", editable: true, newRange: [0, 3] };

async function fixture(t) {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "hunk Україна ; ")));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    let saved;
    const store = {
        get: async () => structuredClone(saved),
        set: async (value) => { saved = structuredClone(value); },
    };
    const sessions = new Map();
    const events = [];
    const client = {
        version: "0.25.0",
        list: async () => [...sessions.values()],
        get: async (id) => sessions.get(id),
        launch: async (plan) => {
            events.push("launch");
            sessions.set("ours", { sessionId: "ours", cwd, repoRoot: cwd,
                review: { kind: "comparison", base: plan.from, head: plan.to } });
        },
        reload: async (id, plan) => {
            events.push(["reload", id, plan.from, plan.to]);
            sessions.get(id).review = { kind: "comparison", base: plan.from, head: plan.to };
        },
        comments: async () => [note],
    };
    const open = (range, abort = signal) => openReview(change, planReview(change, range, cwd), store, client, abort);
    const capture = () => captureFeedback(change, store, client, signal);
    return { cwd, store, sessions, events, client, open, capture };
}

test("review uses saved OIDs, reuses one window, captures user notes, and preserves their observed range", async (t) => {
    const f = await fixture(t);
    assert.deepEqual(["agent", "all", "original"].map((range) => {
        const { from, to } = planReview(change, range, f.cwd);
        return [from, to];
    }), [[change.loopStart, change.loopEnd], [change.base, change.finalHead], [change.base, change.preMergeHead]]);
    f.sessions.set("existing", { sessionId: "existing", cwd: f.cwd, repoRoot: f.cwd });
    assert.equal((await f.open("agent")).sessionId, "ours");
    assert.equal((await f.open("agent")).action, "reused");
    const feedback = await f.capture();
    assert.deepEqual(feedback.comments, [note]);
    assert.equal(feedback.captureStatus, "best-effort");
    assert.equal((await f.open("all")).anchorsMayBeStale, true);
    assert.equal((await f.store.get()).capturedFeedback.range, "agent");
    assert.equal((await f.capture()).range, "all");
    assert.equal((await f.open("original")).action, "reloaded");
    assert.deepEqual(f.events, ["launch",
        ["reload", "ours", change.base, change.finalHead],
        ["reload", "ours", change.base, change.preMergeHead]]);
});

test("missing sessions require an explicit relaunch and keep the last successful snapshot", async (t) => {
    const f = await fixture(t);
    await f.open("agent");
    const snapshot = await f.capture();
    f.sessions.clear();
    assert.equal((await f.open("all")).status, "stale");
    assert.equal(f.events.length, 1);
    const stale = await f.capture();
    assert.equal(stale.stale, true);
    assert.deepEqual(stale.comments, snapshot.comments);
    assert.equal(stale.range, "agent");
    await f.open("all");
    assert.equal(f.events.length, 2);
    assert.equal((await f.store.get()).capturedFeedback.range, "agent");
});

test("failed capture and reload preserve stored state; empty notes do not approve the change", async (t) => {
    const f = await fixture(t);
    await f.open("agent");
    await f.capture();
    const saved = await f.store.get();
    f.client.comments = async () => { throw new Error("invalid JSON"); };
    await assert.rejects(f.capture(), /capture incomplete/);
    assert.deepEqual(await f.store.get(), saved);
    f.client.reload = async () => { throw new Error("reload failed"); };
    await assert.rejects(f.open("all"), /reload failed/);
    assert.deepEqual(await f.store.get(), saved);
    f.client.comments = async () => [];
    assert.deepEqual((await f.capture()).comments, []);
    assert.equal(f.events.length, 1);
});

test("identity mismatch, ambiguous registration, cancellation, and different finalization are rejected", async (t) => {
    const f = await fixture(t);
    await assert.rejects(f.capture(), /No Hunk review/);
    await f.open("agent");
    f.sessions.get("ours").repoRoot = "/";
    await assert.rejects(f.open("all"), /no longer belongs/);
    f.sessions.get("ours").repoRoot = f.cwd;
    f.sessions.get("ours").review.head = "different";
    await assert.rejects(f.capture(), /range changed outside/);
    const saved = await f.store.get();
    await f.store.set({ ...saved, changeFinalHead: "different" });
    await assert.rejects(f.capture(), /No Hunk review/);

    const ambiguous = await fixture(t);
    const launch = ambiguous.client.launch;
    ambiguous.client.launch = async (plan) => {
        await launch(plan);
        ambiguous.sessions.set("second", { ...ambiguous.sessions.get("ours"), sessionId: "second" });
    };
    await assert.rejects(ambiguous.open("agent"), /Ambiguous Hunk sessions/);
    assert.equal(await ambiguous.store.get(), undefined);
    assert.equal(ambiguous.events.length, 1);

    const cancelled = await fixture(t);
    const abort = new AbortController();
    cancelled.client.launch = async () => { cancelled.events.push("launch"); abort.abort(); };
    await assert.rejects(cancelled.open("agent", abort.signal), /abort/i);
    assert.equal(cancelled.events.length, 1);
    assert.equal(await cancelled.store.get(), undefined);
});

test("canonical paths match symlinks, foreign windows are ignored, and close before capture reports lost notes", async (t) => {
    const f = await fixture(t);
    const alias = join(f.cwd, "alias");
    await symlink(f.cwd, alias);
    const launch = f.client.launch;
    f.client.launch = async (plan) => {
        await launch(plan);
        Object.assign(f.sessions.get("ours"), { cwd: alias, repoRoot: alias });
        f.sessions.set("foreign", { sessionId: "foreign", cwd: "/", repoRoot: "/" });
    };
    assert.equal((await f.open("agent")).sessionId, "ours");
    f.sessions.clear();
    await assert.rejects(f.capture(), /uncaptured in-window notes cannot be recovered/);
    assert.equal((await f.store.get()).status, "stale");
});

test("registration timeout and cancellation stop polling without opening a second window", async (t) => {
    const f = await fixture(t);
    f.client.launch = async () => { f.events.push("launch"); };
    const started = Date.now();
    await assert.rejects(f.open("agent"), /registration timed out/);
    assert.ok(Date.now() - started < 12_000);
    assert.deepEqual(f.events, ["launch"]);
    assert.equal(await f.store.get(), undefined);
    await assert.rejects(f.open("agent", AbortSignal.timeout(30)), /timeout/i);
    assert.deepEqual(f.events, ["launch", "launch"]);
    assert.equal(await f.store.get(), undefined);
});

// Exercise the real child-process adapter with an isolated fake CLI, including argv and failures.
test("Hunk CLI validates contracts and uses absolute argv without a shell", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "hunk-cli ; "));
    const bin = join(root, "bin");
    await mkdir(bin);
    const env = { ...process.env };
    t.after(async () => {
        process.env = env;
        await rm(root, { recursive: true, force: true });
    });
    for (const key of Object.keys(process.env)) if (key.startsWith("HUNK_")) delete process.env[key];
    process.env.PATH = `${bin}${delimiter}${env.PATH}`;
    const statePath = join(bin, "state.json");
    const state = {
        version: "0.25.0", ghostty: "Ghostty 1.4.0\napp runtime : .gtk",
        session: { sessionId: "ours", cwd: root, repoRoot: root,
            snapshot: { state: { reviewNoteCount: 1, reviewNotes: [note] } } },
        comments: [note],
    };
    const save = () => writeFile(statePath, JSON.stringify(state));
    await save();
    const fake = `#!${process.execPath}
import { readFileSync, appendFileSync } from "node:fs";
import { dirname, basename, join } from "node:path";
const root = dirname(process.argv[1]);
const s = JSON.parse(readFileSync(join(root, "state.json")));
const args = process.argv.slice(2);
appendFileSync(join(root, "calls.jsonl"), JSON.stringify([basename(process.argv[1]), ...args]) + "\\n");
const out = (x) => console.log(typeof x === "string" ? x : JSON.stringify(x));
if (basename(process.argv[1]) === "ghostty") {
  if (args[0] === "--version") out(s.ghostty);
  else if (s.ipcError) { console.error("IPC refused"); process.exit(1); }
} else if (args[0] === "--version") out(s.version);
else if (args.includes("--help")) out(args[0] === "diff" ? "[targets...]" : "session list session get session reload session comment list --type --json");
else if (s.mismatch) { out({ error: "daemon-build-mismatch" }); process.exit(s.nonzero ? 1 : 0); }
else if (s.invalid) out("not JSON");
else if (args[1] === "list") out({ sessions: s.missing ? [] : [s.session] });
else if (args[1] === "get") {
  if (s.missing) { console.error("hunk: No active session matches sessionId ours."); process.exit(1); }
  out({ session: s.session });
} else if (args[1] === "reload") out({ result: { sessionId: args[2], title: "review", fileCount: 1 } });
else if (args[1] === "comment") out({ comments: s.comments });
`;
    await writeFile(join(bin, "package.json"), '{"type":"module"}');
    await writeFile(join(bin, "hunk"), fake, { mode: 0o755 });
    await writeFile(join(bin, "ghostty"), fake, { mode: 0o755 });
    const client = await HunkClient.create(root, signal);
    assert.equal((await client.list(signal))[0].sessionId, "ours");
    assert.deepEqual(await client.comments("ours", signal), [note]);
    const diagnosticNote = { ...note, body: "Handle daemon-build-mismatch here." };
    state.comments = [diagnosticNote];
    state.session.snapshot.state.reviewNotes = [diagnosticNote];
    await save();
    assert.deepEqual(await client.comments("ours", signal), [diagnosticNote]);
    state.comments = [note];
    state.session.snapshot.state.reviewNotes = [note];
    await save();
    const plan = planReview(change, "agent", root);
    await client.launch(plan, signal);
    await client.reload("ours", plan, signal);
    const calls = (await readFile(join(bin, "calls.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    assert.deepEqual(calls.find((args) => args[1] === "+new-window"), [
        "ghostty", "+new-window", `--working-directory=${root}`, "-e", join(bin, "hunk"), "diff", plan.from, plan.to,
    ]);
    assert.deepEqual(calls.find((args) => args[2] === "reload"),
        ["hunk", "session", "reload", "ours", "--json", "--", "diff", plan.from, plan.to]);
    state.session.snapshot.state.reviewNoteCount = 2;
    await save();
    await assert.rejects(client.comments("ours", signal), /capture incomplete/);
    state.session.snapshot.state.reviewNoteCount = 1;
    state.comments = [{ ...note, source: "agent" }];
    await save();
    await assert.rejects(client.comments("ours", signal), /incompatible Hunk response/);
    state.comments = [{ ...note, newRange: [-1, 2] }];
    await save();
    await assert.rejects(client.comments("ours", signal), /incompatible Hunk response/);
    state.comments = [note, note];
    await save();
    await assert.rejects(client.comments("ours", signal), /incompatible Hunk response/);
    state.missing = true;
    await save();
    assert.equal(await client.get("ours", signal), undefined);
    state.invalid = true;
    await save();
    await assert.rejects(client.get("ours", signal), /incompatible Hunk response/);
    state.invalid = false;
    state.mismatch = true;
    for (const nonzero of [false, true]) {
        state.nonzero = nonzero;
        await save();
        await assert.rejects(client.list(signal), /hunk daemon status.*Restarting/s);
    }
    state.mismatch = false;
    state.version = "0.24.0";
    await save();
    await assert.rejects(HunkClient.create(root, signal), /Unsupported Hunk version/);
    state.version = "unknown";
    await save();
    await assert.rejects(HunkClient.create(root, signal), /Cannot parse Hunk version/);
    state.ghostty = "Ghostty 1.3.0\napp runtime : .gtk";
    await save();
    await assert.rejects(client.launch(plan, signal), /Ghostty >=1.4.0/);
    state.ghostty = "Ghostty 1.4.0\napp runtime : .gtk";
    state.ipcError = true;
    await save();
    await assert.rejects(client.launch(plan, signal), /IPC refused/);
    process.env.HUNK_MCP_DISABLE = "1";
    await assert.rejects(HunkClient.create(root, signal), /prevents Hunk session registration/);
    delete process.env.HUNK_MCP_DISABLE;
    process.env.HUNK_RUNTIME_DIR = root;
    await assert.rejects(HunkClient.create(root, signal), /Custom Hunk daemon environment/);
    delete process.env.HUNK_RUNTIME_DIR;
    process.env.PATH = root;
    await assert.rejects(HunkClient.create(root, signal), /Missing hunk executable/);
    await assert.rejects(client.list(AbortSignal.abort()), /abort/i);
});
