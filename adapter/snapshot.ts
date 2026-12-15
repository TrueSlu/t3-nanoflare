import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

export async function snapshot(cwd: string, id: string, signal: AbortSignal) {
  const dir = await mkdtemp(join(tmpdir(), "nanoflare-"));
  const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index"), GIT_TERMINAL_PROMPT: "0" };
  const git = async (...args: string[]) => {
    try {
      return (await promisify(execFile)("git", args, { cwd, signal, env, windowsHide: true })).stdout.trim();
    } catch {
      throw new Error(args[0] === "push" ? "Snapshot push outcome unknown. Inspect nanoflare/" + id : "Snapshot failed at git " + args[0]);
    }
  };
  try {
    const remote = await git("remote", "get-url", "--push", "origin");
    const repository = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/i.exec(remote)?.[1];
    if (!repository) throw new Error("Expected a GitHub origin without embedded credentials");
    const head = await git("rev-parse", "--verify", "HEAD");
    await git("read-tree", head);
    await git("add", "-A", "--", ":/");
    const tree = await git("write-tree");
    const base = await git("commit-tree", tree, "-p", head, "-m", "Nanoflare snapshot " + id);
    const branch = "nanoflare/" + id;
    const ref = "refs/heads/" + branch;
    await git("push", "--force-with-lease=" + ref + ":", remote, base + ":" + ref);
    return `Project: a snapshot of the local working tree is GitHub ${repository} branch ${branch} at ${base}. To read or change project files, git clone -b ${branch} https://github.com/${repository}.git project in the cloud workspace, work in project and report any clone failure. For Boat use repository ${repository}, base ${base} and the patch from git diff HEAD.\n`;
  } finally {
    await rm(dir, { recursive: true });
  }
}
