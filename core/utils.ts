/**
 * Git commands bound to a repository or worktree.
 *
 * `git()` binds commands to the current working directory exposed as `.cwd`.
 * `.at(path)` derives another runner, resolving relative paths against it.
 * Neither function creates directories or changes the process cwd.
 *
 * `.run(mainCommand, ...additionalArgs)` splits `mainCommand` on spaces and
 * appends `additionalArgs` unchanged. Use additional arguments for values that
 * may contain spaces, such as commit messages. Commands run without a shell,
 * return trimmed stdout, and reject on non-zero exits.
 *
 * Example:
 *
 *   const repo = git();
 *   const feature = repo.at("../app-feature");
 *   await repo.run("worktree add -b feat/x ../app-feature HEAD");
 *   await feature.run("status --short");
 *   await feature.run("commit -m", "Implement the feature");
 */

import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export interface Git {
    readonly cwd: string;
    at(path: string): Git;
    run(mainCommand: string, ...additionalArgs: string[]): Promise<string>;
}

export function git(): Git {
    return gitAt(process.cwd());
}

function gitAt(dir: string): Git {
    return {
        cwd: dir,

        at(path) {
            return gitAt(resolve(dir, path));
        },

        async run(mainCommand, ...additionalArgs) {
            const args = mainCommand.split(" ");

            const { stdout } = await exec("git", ["--no-pager", ...args, ...additionalArgs], {
                cwd: dir,
                encoding: "utf8",
                maxBuffer: 16 * 1024 * 1024,
                env: {
                    ...process.env,
                    GIT_TERMINAL_PROMPT: "0",
                },
            });

            return stdout.trim();
        },
    };
}

/**
 * Stashes untracked and tracked changes with a unique message tag.
 * Returns the stash selector, or an empty string if the tree was clean.
 */
export async function takeStash(repo: Git, label: string): Promise<string> {
    const id = randomUUID();

    await repo.run(
        "stash push --include-untracked -m",
        `safe-change: ${label} (${id})`,
    );

    return repo.run("stash list --format=%gd", `--grep=${id}`);
}
