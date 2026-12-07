// @effect-diagnostics nodeBuiltinImport:off -- A plain Node app; it does not use Effect.
/**
 * Files an agent shares from a thread on another machine. `chat_post` names a path in the
 * thread's workspace; for a thread on the bridge's own machine the bridge reads it from disk.
 * A machine listed under `machines` in the config serves its workspace files over HTTPS to a
 * caller holding its key, and checks the path itself, so the bridge asks it for the file.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { OutboundFile } from "./platform.ts";

export interface MachineFiles {
  /** Where the machine serves workspace files, such as `https://host/__file`. */
  readonly fileUrl: string;
  /** A file on the bridge's machine holding the key the machine asks for. */
  readonly keyFile: string;
}

/** What went wrong, worded for the agent that asked. */
export class MachineFileError extends Error {}

const REFUSALS: Record<number, (path: string, root: string) => string> = {
  400: (path) => `${path} is not a file.`,
  403: (path, root) => `${path} is outside the workspace. Copy it into ${root} first.`,
  404: (path) => `${path} does not exist.`,
  413: (path) => `${path} is too large to send.`,
};

export async function readMachineFile(
  machine: MachineFiles,
  roots: ReadonlyArray<string>,
  file: { readonly path: string; readonly name?: string | undefined },
  maxBytes: number,
  fetchFile: typeof fetch = fetch,
): Promise<OutboundFile> {
  const [first] = roots;
  if (first === undefined) {
    throw new MachineFileError("This thread has no workspace, so it cannot send files.");
  }
  const url = new URL(machine.fileUrl);
  url.searchParams.set("path", file.path);
  for (const root of roots) url.searchParams.append("root", root);
  url.searchParams.set("max", String(maxBytes));
  const key = NodeFS.readFileSync(machine.keyFile, "utf8").trim();
  const response = await fetchFile(url, { headers: { authorization: `Bearer ${key}` } });
  if (!response.ok) {
    const refusal = REFUSALS[response.status];
    throw new MachineFileError(
      refusal
        ? refusal(file.path, first)
        : `The thread's machine could not send ${file.path} (HTTP ${response.status}).`,
    );
  }
  const data = Buffer.from(await response.arrayBuffer());
  if (data.length > maxBytes) throw new MachineFileError(REFUSALS[413]!(file.path, first));
  return { data, filename: file.name ?? NodePath.basename(file.path) };
}
