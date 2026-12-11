import { z } from "zod";
import type { SessionScreen } from "./shared.js";

/**
 * The web terminal's schemas (SPEC "API"): the screen snapshot's answer and
 * the size message a terminal socket starts with. Kept apart from schemas.ts;
 * api.ts imports this file, which registers the ids for api/openapi.json.
 */

const iso = z.string().describe("ISO 8601 time");

export const screenSchema = z
  .strictObject({
    name: z.string(),
    /** The visible screen, one line per row; with ansi=1 colours and styles stay as escape sequences. */
    screen: z.string(),
    ansi: z.boolean(),
    at: iso,
  })
  .meta({ id: "SessionScreen" });

/** The first text message on a terminal socket, and every later resize. */
export const terminalSizeMessage = z
  .strictObject({ cols: z.number().int().min(1).max(1000), rows: z.number().int().min(1).max(1000) })
  .meta({ id: "TerminalSize", description: "Text message on the terminal WebSocket: the browser terminal's size in cells" });

/** What the WebSocket upgrade's 101 answer leads to, for the OpenAPI document. */
export const terminalSocketText =
  "A WebSocket (RFC 6455), served only on the localhost page. The browser sends `Origin`, which must be the page's own. " +
  "The first message is text, a TerminalSize, within 10 seconds; later text messages resize. Binary messages are keys typed into the session (at most 1 MiB each). " +
  'The server sends the pane\'s history and screen, then everything the session writes, as binary messages; on a refusal it sends one text message `{"error": "…"}` and closes. ' +
  "Closing the socket detaches; the session keeps running.";

type Assert<T extends true> = T;
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
export type TerminalSchemaChecks = [Assert<Same<z.infer<typeof screenSchema>, { name: string; screen: string; ansi: boolean; at: string }>>, Assert<Same<Readonly<z.infer<typeof screenSchema>>, SessionScreen>>];
