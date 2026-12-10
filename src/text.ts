/**
 * Makes text from GitHub safe to print to a terminal. Issue titles are
 * written by other people; a control character could move the cursor, clear
 * the screen or plant a link, and a bidi override could reorder what the
 * owner reads. Each such character becomes a visible \uXXXX escape, such as \u001b.
 */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

export function safeText(text: string): string {
  return text.replace(UNSAFE, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
