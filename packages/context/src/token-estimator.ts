import type { CanonicalMessage, MessagePart } from "@harness/contracts";

const CHARS_PER_TOKEN = 4;
const MESSAGE_OVERHEAD_TOKENS = 4;
const DEFAULT_TRUNCATION_MARKER = "\n...[truncated]...\n";

/** Deterministically estimates token count for plain text. */
export function estimateTextTokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function estimatePartTokens(part: MessagePart): number {
  switch (part.type) {
    case "text":
    case "reasoning":
      return estimateTextTokens(part.text);
    case "tool_call": {
      const argsText = part.rawArguments ?? JSON.stringify(part.input);
      return estimateTextTokens(part.toolName) + estimateTextTokens(argsText) + 4;
    }
    case "tool_result":
      return (
        estimateTextTokens(part.toolName) + estimateTextTokens(part.content) + 4
      );
  }
}

/** Deterministically estimates token count for a canonical message. */
export function estimateMessageTokens(message: CanonicalMessage): number {
  let total = MESSAGE_OVERHEAD_TOKENS;
  for (const part of message.parts) {
    total += estimatePartTokens(part);
  }
  return total;
}

/** Deterministically truncates text to at most `maxChars` characters. */
export function truncateText(
  text: string,
  maxChars: number,
  marker = DEFAULT_TRUNCATION_MARKER,
): string {
  if (maxChars <= 0) {
    return "";
  }
  if (text.length <= maxChars) {
    return text;
  }
  if (maxChars <= marker.length) {
    return text.slice(0, maxChars);
  }

  const remaining = maxChars - marker.length;
  const headChars = Math.ceil(remaining * 0.7);
  const tailChars = remaining - headChars;
  const head = text.slice(0, headChars);
  const tail = tailChars > 0 ? text.slice(text.length - tailChars) : "";
  return `${head}${marker}${tail}`;
}
