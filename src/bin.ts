#!/usr/bin/env node
import { buildProgram } from "./cli.js";
import { ConfigError } from "./config.js";

try {
  await buildProgram().parseAsync(process.argv);
} catch (error) {
  const message = error instanceof ConfigError ? error.message : (error as Error).stack ?? String(error);
  process.stderr.write(`klyro: ${message}\n`);
  process.exitCode = 1;
}
