const opening = "<think>";
const closing = "</think>";
const header = /^\s*\{\s*"answer"\s*:\s*"/;
const stringTokens = /^(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*/;

/** Strip thinking markup even when a tag is split across streamed deltas. */
class ThinkingFilter {
  private pending = "";
  private depth = 0;

  push(text: string) {
    this.pending += text;
    let answer = "";
    while (this.pending) {
      const index = this.pending.indexOf("<");
      const length = index < 0 ? this.pending.length : index;
      if (!this.depth) answer += this.pending.slice(0, length);
      this.pending = this.pending.slice(length);
      if (!this.pending) break;
      const lower = this.pending.toLowerCase();
      if (lower.startsWith(opening)) {
        this.depth++;
        this.pending = this.pending.slice(opening.length);
      } else if (lower.startsWith(closing)) {
        this.depth = Math.max(0, this.depth - 1);
        this.pending = this.pending.slice(closing.length);
      } else if (opening.startsWith(lower) || closing.startsWith(lower)) {
        break;
      } else {
        if (!this.depth) answer += "<";
        this.pending = this.pending.slice(1);
      }
    }
    return answer;
  }

  finish() {
    return !this.depth && (this.pending === "<" || this.pending === "</") ? this.pending : "";
  }
}

export const qwenAnswerSchema = {
  type: "object", required: ["answer"], additionalProperties: false, properties: { answer: { type: "string" } },
} as const;

/** Decode the one answer string incrementally without exposing the prefix or frame. */
export class QwenAnswer {
  private pending = "";
  private state: "header" | "answer" | "trailer" = "header";
  private thinking = new ThinkingFilter();
  private highSurrogate = "";

  push(text: string): string {
    this.pending += text;
    if (this.state === "header") {
      // Some templates still place thinking in content. Only a framed answer can
      // start visible output, including after an orphan closing tag.
      const match = header.exec(this.pending);
      if (match) {
        this.pending = this.pending.slice(match[0].length);
        this.state = "answer";
      } else {
        const end = this.pending.toLowerCase().indexOf(closing);
        if (end >= 0) {
          this.pending = this.pending.slice(end + closing.length);
          return this.push("");
        }
        if (this.pending.length > 65_536) throw new Error("Qwen returned no framed answer.");
        return "";
      }
    }
    if (this.state !== "answer") return "";
    const encoded = stringTokens.exec(this.pending)![0];
    this.pending = this.pending.slice(encoded.length);
    let decoded = this.highSurrogate + (JSON.parse(`"${encoded}"`) as string);
    this.highSurrogate = /[\uD800-\uDBFF]$/.test(decoded) ? decoded.slice(-1) : "";
    if (this.highSurrogate) decoded = decoded.slice(0, -1);
    if (this.pending.startsWith('"')) {
      this.pending = this.pending.slice(1);
      this.state = "trailer";
      return this.thinking.push(decoded) + this.thinking.finish();
    }
    return this.thinking.push(decoded);
  }

  complete() {
    return this.state === "trailer" && /^\s*\}\s*(?:<\/think>\s*)*$/i.test(this.pending);
  }
}

/** Structured values are already buffered, so an orphan closing tag can also
 * invalidate the preceding portion of a field before any text is emitted. */
export function cleanQwenValue(value: unknown): unknown {
  if (typeof value === "string") {
    const firstEnd = value.toLowerCase().indexOf(closing);
    const firstOpen = value.toLowerCase().indexOf(opening);
    const text = firstEnd >= 0 && (firstOpen < 0 || firstEnd < firstOpen) ? value.slice(firstEnd + closing.length) : value;
    const filter = new ThinkingFilter();
    return filter.push(text) + filter.finish();
  }
  if (Array.isArray(value)) return value.map(cleanQwenValue);
  if (value && typeof value === "object") return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [cleanQwenValue(key), cleanQwenValue(item)]),
  );
  return value;
}
