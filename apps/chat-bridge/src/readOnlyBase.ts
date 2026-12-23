// @effect-diagnostics nodeBuiltinImport:off -- A plain Node app; it does not use Effect.
/**
 * The commit a read-only automated job's worktree starts from on another machine. The config pins it;
 * the machine only confirms it, in a small file it keeps while its checkout is read-only.
 */
import * as NodePath from "node:path";

import { type MachineFiles, readMachineFile } from "./machineFiles.ts";

export interface ReadOnlyBase {
  /** The full SHA, so neither T3 nor a retry can resolve it to anything else. */
  readonly commit: string;
  /** Where the machine confirms it: `<sha> <unix time>`. Under its `~/work`, which it serves. */
  readonly readyFile: string;
}

/** The machine confirms every 15 minutes; this allows it one miss. */
const FRESH_SECONDS = 35 * 60;

/** Throws why the machine can't start such a job now. */
export async function confirmReadOnlyBase(
  base: ReadOnlyBase,
  machine: MachineFiles | undefined,
  options: { readonly now: number; readonly fetchFile?: typeof fetch },
): Promise<string> {
  if (machine === undefined) throw new Error("the bridge has no file address for it");
  const fetchFile = options.fetchFile ?? fetch;
  const { data } = await readMachineFile(
    machine,
    [NodePath.posix.dirname(base.readyFile)],
    { path: base.readyFile },
    100,
    (url, init) => fetchFile(url, { ...init, signal: AbortSignal.timeout(5_000) }),
  );
  const [, commit, at] = /^([0-9a-f]{40}) (\d{1,12})\n$/.exec(data.toString("utf8")) ?? [];
  if (commit !== base.commit)
    throw new Error(`it has ${commit ?? "no commit"}, not ${base.commit}`);
  if (Math.abs(options.now / 1000 - Number(at)) > FRESH_SECONDS)
    throw new Error("its check is old");
  return base.commit;
}
