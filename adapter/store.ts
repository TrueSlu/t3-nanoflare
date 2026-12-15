import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Plans } from "nanocode-ts/client";
import { models } from "nanocode-ts/models";
import type { SessionConfigOption } from "@agentclientprotocol/sdk/experimental/v2";

const url = new URL(process.env.NANOCODE_URL ?? "");
if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) throw new Error("NANOCODE_URL requires HTTPS");
export const base = url.origin + "/";
const token = process.env.NANOCODE_TOKEN;
if (!token) throw new Error("Missing NANOCODE_TOKEN");
export const headers = () => ({ authorization: "Bearer " + token });
const dir = join(process.env.NANOCODE_STATE ?? join(homedir(), ".nanoflare"), createHash("sha256").update(base).digest("hex"));
const catalog = models.harnesses.flatMap(h => h.models.filter(m => Plans.serves(h.id, m.id)).map(m => ({ ...m, provider: h.id })));

export type Saved = {
  id: string;
  cwd: string;
  model: string;
  effort: string;
  updatedAt: string;
  insertions: Record<string, string>;
  bootstrap?: string;
  turn: { phase: "idle" } | { phase: "sent"; request: string };
};

export function model(id: string) {
  const entry = catalog.find(m => m.id === id);
  if (!entry) throw new Error("Unknown model");
  return entry;
}

export function create(cwd: string): Saved {
  const entry = model(process.env.NANOCODE_MODEL ?? catalog[0].id);
  return { id: "t3-" + crypto.randomUUID(), cwd, model: entry.id, effort: entry.effort, insertions: {}, updatedAt: new Date().toISOString(), turn: { phase: "idle" } };
}

export function config(saved: Saved): SessionConfigOption[] {
  const entry = model(saved.model);
  return [
    { type: "select", category: "model", configId: "model", name: "Model", currentValue: entry.id,
      options: catalog.map(m => ({ name: m.name, value: m.id })) },
    { type: "select", category: "thought_level", configId: "effort", name: "Effort", currentValue: saved.effort,
      options: entry.efforts.map(value => ({ name: value, value })) },
  ];
}

export function save(saved: Saved) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  saved.updatedAt = new Date().toISOString();
  const temp = join(dir, crypto.randomUUID());
  writeFileSync(temp, JSON.stringify(saved), { mode: 0o600 });
  renameSync(temp, join(dir, saved.id + ".json"));
}

export function sessions(): Saved[] {
  try {
    return readdirSync(dir).filter(name => name.endsWith(".json")).map(name => JSON.parse(readFileSync(join(dir, name), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
