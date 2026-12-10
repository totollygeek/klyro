import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

/** The clone Klyro runs from, two folders up from dist/root.js. */
export const CLONE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
