import { marked } from "marked";

/**
 * CommonMark treats a line that is only `<img …>` / `<video …>` as an HTML
 * block, and that block continues until a blank line. A caption on the next
 * line is therefore emitted as raw text (`*caption*`) instead of markdown,
 * and the inline editor never sees it as a block — deleting it looks like
 * it worked until reload.
 *
 * Insert the missing blank line so the caption parses, while leaving
 * multi-line HTML (`<figure>…`) and fenced code untouched.
 */
export function prepareMarkdown(src: string): string {
  const lines = src.split("\n");
  const out: string[] = [];
  let fence: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);

    if (fence) {
      out.push(line);
      if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length) {
        fence = null;
      }
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1];
      out.push(line);
      continue;
    }

    out.push(line);
    const next = lines[i + 1];
    if (next == null || next.trim() === "") continue;
    if (isStandaloneMediaLine(line) && !/^\s*</.test(next)) out.push("");
  }

  return out.join("\n");
}

function isStandaloneMediaLine(line: string): boolean {
  const t = line.trim();
  return /^<img\b[^>]*\/?>$/i.test(t) || /^<video\b[^>]*>[\s\S]*<\/video>$/i.test(t);
}

export function parseMarkdown(src: string): string {
  return marked.parse(prepareMarkdown(src)) as string;
}

export function lexMarkdown(src: string) {
  return marked.lexer(prepareMarkdown(src));
}
