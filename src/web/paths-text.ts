/** Paths on Klyro's machine stay there: an error sent over Tailscale names none. */
export function withoutPaths(message: string): string {
  return message.replace(/(?:~|\/(?:Users|home|private|var|tmp|root|opt))\/[^\s:'"`,)]*/g, "<path>");
}
