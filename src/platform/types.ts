/** A background job Klyro keeps scheduled, such as the clerk or the runner. */
export interface JobSpec {
  /** Short name, lowercase letters, digits and dashes, such as `clerk`. */
  readonly name: string;
  /** Program and its arguments, run without a shell. */
  readonly program: readonly [string, ...string[]];
  /** Run every this many seconds. Omit for a job that is kept running. */
  readonly intervalSeconds?: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly workingDir?: string;
}

export interface JobStatus {
  readonly name: string;
  readonly installed: boolean;
  readonly loaded: boolean;
  readonly running: boolean;
  readonly lastExitCode?: number;
}

export interface Scheduler {
  readonly kind: "launchd" | "systemd";
  install(job: JobSpec): Promise<void>;
  uninstall(name: string): Promise<void>;
  status(name: string): Promise<JobStatus>;
  /** Whether jobs keep running after the owner logs out; absent where they always do. */
  survivesLogout?(): Promise<boolean>;
}

export interface KeepAwake {
  /** Returns argv that runs `argv` while keeping the machine from idle sleep. */
  wrap(argv: readonly string[]): string[];
  /** Whether the wrapper works here; absent where it always does. A session is never started under one that fails. */
  available?(): Promise<boolean>;
}

export interface Platform {
  readonly name: "macos" | "linux";
  readonly scheduler: Scheduler;
  readonly keepAwake: KeepAwake;
  /**
   * Starts `argv` so it keeps running after the process that started it, and
   * the job that process runs in, stop: the web page's update re-installs the
   * jobs, which restarts the server it was started from.
   */
  detach(argv: readonly string[], options?: DetachOptions): Promise<void>;
}

export interface DetachOptions {
  /** Appends the run's output here, so a run that fails before it records itself still leaves a reason. */
  readonly log?: string;
}

export class UnsupportedPlatformError extends Error {
  constructor(readonly platform: string) {
    super(`Klyro does not run on ${platform}. It runs on macOS and Linux.`);
    this.name = "UnsupportedPlatformError";
  }
}

const JOB_NAME = /^[a-z][a-z0-9-]{0,39}$/;

export function assertJobName(name: string): void {
  if (!JOB_NAME.test(name)) {
    throw new Error(`Invalid job name "${name}": use lowercase letters, digits and dashes, starting with a letter.`);
  }
}
