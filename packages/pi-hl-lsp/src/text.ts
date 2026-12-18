import { truncateHead } from "@earendil-works/pi-coding-agent";

const marker = "... [truncated]";
const identifierCharacter = /[\p{ID_Continue}$\u200c\u200d]/u;

export function wholeIdentifier(line: string, start: number, length: number): boolean {
  const before = line.slice(Math.max(0, start - 2), start);
  const after = line.slice(start + length, start + length + 2);
  return (
    !identifierCharacter.test(Array.from(before).at(-1) ?? "") &&
    !identifierCharacter.test(Array.from(after)[0] ?? "")
  );
}

// truncateHead returns empty content when its first line exceeds maxBytes, so cap each line first.
export function bounded(
  text: string,
  limits: { maxBytes: number; maxLines: number },
): { content: string; truncated: boolean } {
  const lineBudget = limits.maxBytes - Buffer.byteLength(marker);
  let lineTruncated = false;
  const lines = text.split("\n").map((line) => {
    if (Buffer.byteLength(line) <= limits.maxBytes) return line;
    lineTruncated = true;
    return `${prefix(line, lineBudget)}${marker}`;
  });
  const head = truncateHead(lines.join("\n"), limits);
  return { content: head.content, truncated: head.truncated || lineTruncated };
}

// Returns the longest whole-character prefix of text within maxBytes.
function prefix(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    bytes += Buffer.byteLength(char);
    if (bytes > maxBytes) break;
    end += char.length;
  }
  return text.slice(0, end);
}
