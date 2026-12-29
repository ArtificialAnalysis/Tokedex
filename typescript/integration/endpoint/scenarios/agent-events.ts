import { TOOL_MARKER } from "../config/markers.ts";

// Recorded text may contain escaped newlines. The lookbehind rejects 197.
export function isPostToolAnswer(text: string) {
  return (
    text.includes(TOOL_MARKER) && /(?<!\d)97 is (?:a )?prime\b/iu.test(text)
  );
}
