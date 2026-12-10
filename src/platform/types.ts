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
  readonly kind: "launchd";
  install(job: JobSpec): Promise<void>;
  uninstall(name: string): Promise<void>;
  status(name: string): Promise<JobStatus>;
}

export interface KeepAwake {
  /** Returns argv that runs `argv` while keeping the machine from idle sleep. */
  wrap(argv: readonly string[]): string[];
}

export interface Platform {
  readonly name: "macos";
  readonly scheduler: Scheduler;
  readonly keepAwake: KeepAwake;
}

export class UnsupportedPlatformError extends Error {
  constructor(readonly platform: string) {
    super(
      platform === "linux"
        ? "Linux is not supported yet. It is phase 9 of the build plan in SPEC.md."
        : `Klyro does not run on ${platform}. It supports macOS now and Linux later.`,
    );
    this.name = "UnsupportedPlatformError";
  }
}

const JOB_NAME = /^[a-z][a-z0-9-]{0,39}$/;

export function assertJobName(name: string): void {
  if (!JOB_NAME.test(name)) {
    throw new Error(`Invalid job name "${name}": use lowercase letters, digits and dashes, starting with a letter.`);
  }
}
