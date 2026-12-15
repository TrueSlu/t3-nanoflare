import type { Contracts } from "nanocode-ts";
import type { App } from "nanocode-ts/cloudflare";
import { ACCOUNT, type Env } from "./env";

const fields = ["repository", "base", "branch", "patch", "command"];
export const boat: Contracts.HostTool = {
  name: "boat",
  description: "Private owner only. Clone GitHub OWNER/REPO on Boat, check out the full snapshot SHA, apply a unified patch from git diff HEAD (stage new files first), commit and push a fresh branch, then run a shell command. Empty patch runs the base. Returns stdout, stderr and exitCode. A failed command may already have pushed.",
  parameters: { type: "object", properties: Object.fromEntries(fields.map(key => [key, { type: "string" }])), required: fields, additionalProperties: false },
};

type Call = Omit<App.HostToolCall, "input">;
type RecordState = { phase: "dispatching" } | { phase: "started"; sandbox: string; processId: number };

function command(input: unknown) {
  const args = input as Record<string, string>;
  if (!args || fields.some(key => typeof args[key] !== "string")) throw new Error("invalid Boat arguments");
  const { repository, base, branch, patch, command } = args;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || repository.split("/").some(part => /^\.+$/.test(part))) throw new Error("expected GitHub OWNER/REPO");
  if (!/^[0-9a-f]{40}$/.test(base)) throw new Error("expected full GitHub commit SHA");
  if (!/^[\w][\w./-]*$/.test(branch) || !command.trim()) throw new Error("expected branch and command");
  const ref = "refs/heads/" + branch;
  return {
    detached: true,
    stdin: patch,
    command: [
      "set -eu",
      "dir=$(mktemp -d)",
      "trap 'rm -rf \"$dir\"' EXIT",
      `git check-ref-format '${ref}'`,
      `git clone --no-checkout https://github.com/${repository}.git "$dir" </dev/null`,
      'cd "$dir"',
      `git checkout --detach ${base} </dev/null`,
      ...(patch ? ["git apply --index -", "git commit -m 'Apply nanocode workspace patch'"] : []),
      `git push --force-with-lease=${ref}: origin HEAD:${ref}`,
      "git rev-parse HEAD",
      `bash -c '${command.replaceAll("'", "'\\''")}' </dev/null`,
    ].join("\n"),
  };
}

async function* frames(body: ReadableStream<Uint8Array>) {
  let pending = "";
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop()!;
    for (const line of lines) if (line.trim()) yield JSON.parse(line);
  }
  if (pending.trim()) yield JSON.parse(pending);
}

export async function runBoat(call: Call | App.HostToolCall, env: Env, signal: AbortSignal) {
  if (call.authority.account_id !== ACCOUNT || env.CHAT_PUBLIC === "1") throw new Error("Boat requires a private owner session");
  const { BOAT_CALLS: calls, BOAT_API_KEY: token, BOAT_SANDBOX_ID: sandbox } = env;
  if (!calls || !token || !sandbox) throw new Error("Boat is not configured");
  const key = JSON.stringify([call.authority.session_id, call.context.session_id, call.context.turn_id, call.context.call_id]);
  const request = async (path: string, data?: unknown) => {
    const response = await fetch(`https://boat.dev/api/v1/sandboxes/${encodeURIComponent(sandbox)}/${path}`, {
      method: data === undefined ? "GET" : "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(data), signal, redirect: "manual",
    });
    if (!response.ok) throw new Error(`Boat returned HTTP ${response.status}`);
    return response;
  };
  let state: RecordState | undefined;
  if ("input" in call) {
    const payload = command(call.input);
    const claimed = await calls.put(key, JSON.stringify({ phase: "dispatching" }), { onlyIf: { etagDoesNotMatch: "*" } });
    if (claimed) {
      await (await request("resume", {})).body?.cancel();
      try {
        const { processId } = await (await request("commands", payload)).json<{ processId: number }>();
        if (!Number.isSafeInteger(processId)) throw new Error("missing process id");
        state = { phase: "started", sandbox, processId };
        await calls.put(key, JSON.stringify(state));
      } catch {
        throw new Error("Boat dispatch outcome unknown. Check the sandbox before taking further action.");
      }
    }
  }
  state ??= await (await calls.get(key))?.json<RecordState>();
  if (state?.phase !== "started" || state.sandbox !== sandbox) throw new Error("Boat outcome unknown. No matching process recorded.");
  const { processId } = state;
  const output = { stdout: "", stderr: "" };
  const offsets = { stdout: 0, stderr: 0 };
  try {
    for (;;) {
      const response = await request(`commands/${processId}/stream?stdoutOffset=${offsets.stdout}&stderrOffset=${offsets.stderr}`);
      let reconnect = false;
      for await (const frame of frames(response.body!)) {
        if (frame.type === "exit" && Number.isInteger(frame.exitCode)) return { processId, ...output, exitCode: frame.exitCode };
        if (frame.type === "stdout" || frame.type === "stderr") {
          const stream: keyof typeof output = frame.type;
          if (typeof frame.data !== "string") throw new Error("invalid output");
          output[stream] += frame.data;
          offsets[stream] = frame.nextOffset ?? offsets[stream] + new TextEncoder().encode(frame.data).length;
        } else if (frame.type === "reconnect") {
          reconnect = true;
          break;
        } else if (frame.type !== "attached" && frame.type !== "heartbeat") throw new Error("unexpected Boat frame");
      }
      if (!reconnect) break;
    }
  } catch {
    throw new Error(`Boat process ${processId} outcome unknown. Check its log before retrying.`);
  }
  throw new Error(`Boat process ${processId} outcome unknown. Stream ended without exit.`);
}
