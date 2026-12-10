#!/usr/bin/env node
import { buildProgram } from "./cli.js";
import { safeText } from "./text.js";

try {
  await buildProgram().parseAsync(process.argv);
} catch (error) {
  // Messages are written for the owner; a stack trace only with KLYRO_DEBUG=1.
  const message = error instanceof Error ? error.message : String(error);
  const detail = process.env.KLYRO_DEBUG && error instanceof Error ? (error.stack ?? message) : message;
  process.stderr.write(`klyro: ${safeText(detail)}\n`);
  process.exitCode = 1;
}
