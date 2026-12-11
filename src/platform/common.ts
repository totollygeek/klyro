import { access } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isNotFound } from "../fsutil.js";
import { assertJobName, type JobSpec } from "./types.js";

/** Variable names that look like secrets: never put into a job file or onto a command line. */
export const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|KEY|CREDENTIAL/i;
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Checks a job before any scheduler writes it. Scheduled jobs start with a
 * minimal PATH, so the program must be absolute; job files are world-readable,
 * so nothing that looks like a secret goes in (the token comes from
 * `gh auth token` at run time).
 */
export function validateJob(job: JobSpec, fileKind: string): void {
  assertJobName(job.name);
  if (!isAbsolute(job.program[0])) {
    throw new Error(`Job "${job.name}": the program must be an absolute path, not "${job.program[0]}".`);
  }
  for (const name of Object.keys(job.env ?? {})) {
    if (SECRET_NAME.test(name)) throw new Error(`Job "${job.name}": "${name}" looks like a secret and must not go into a ${fileKind}.`);
    if (!VAR_NAME.test(name)) throw new Error(`Job "${job.name}": "${name}" is not a valid variable name.`);
  }
  if (job.intervalSeconds !== undefined && (!Number.isInteger(job.intervalSeconds) || job.intervalSeconds < 1)) {
    throw new Error(`Job "${job.name}": intervalSeconds must be a positive whole number.`);
  }
}

export async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}
