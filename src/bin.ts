#!/usr/bin/env node
import { safeText } from "./text.js";

/** The activity-only hooks (ACTIVITY_HOOKS in plugin/activity-hook.ts), listed here so other commands load nothing extra. */
const FAST_HOOKS = ["notification", "stop", "session-end"];
/** The PreToolUse guards (GUARD_HOOKS in plugin/guard-hook.ts): they run before every Bash and file tool call. */
const GUARD_HOOKS = ["guard-bash", "guard-file"];
const [, , command, hook] = process.argv;

try {
  if (command === "hook" && hook !== undefined && FAST_HOOKS.includes(hook)) {
    // These run on every turn end and notification: load only what records them, not the whole CLI.
    const [{ runActivityHook }, { resolvePaths }] = await Promise.all([import("./plugin/activity-hook.js"), import("./paths.js")]);
    const chunks: Buffer[] = [];
    if (!process.stdin.isTTY) for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    await runActivityHook(hook, process.env, Buffer.concat(chunks).toString("utf8"), resolvePaths().stateDir, Date.now());
  } else if (command === "hook" && hook !== undefined && GUARD_HOOKS.includes(hook)) {
    const [{ runGuardHook }, { resolvePaths }] = await Promise.all([import("./plugin/guard-hook.js"), import("./paths.js")]);
    const chunks: Buffer[] = [];
    if (!process.stdin.isTTY) for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    const output = runGuardHook(hook, process.env, Buffer.concat(chunks).toString("utf8"), resolvePaths().stateDir);
    if (output !== "") process.stdout.write(`${output}\n`);
  } else {
    const { buildProgram } = await import("./cli.js");
    await buildProgram().parseAsync(process.argv);
  }
} catch (error) {
  // Messages are written for the owner; a stack trace only with KLYRO_DEBUG=1.
  const message = error instanceof Error ? error.message : String(error);
  const detail = process.env.KLYRO_DEBUG && error instanceof Error ? (error.stack ?? message) : message;
  process.stderr.write(`klyro: ${safeText(detail)}\n`);
  process.exitCode = 1;
}
