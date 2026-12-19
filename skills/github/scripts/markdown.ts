/**
 * Markdown lines with the fenced code blocks told apart from the prose — the one parser of fences for the flow's scripts
 * and standards (tests/standards/scripts/markdown-fences). Without imports: `locale.ts` takes it, and a project's test
 * loads that one through the harness.
 */

/** A line of a document: `prose` — outside blocks, `open` and `close` — the fences, `code` — between them. */
export interface MarkdownLine {
  text: string;
  kind: "prose" | "open" | "code" | "close";
  /** The text after the opening fence (`yaml`); on other lines — empty. */
  info: string;
}

/**
 * The document by lines, as CommonMark reads fences: a block is closed by a fence of the same character, not shorter
 * than the opening one and with nothing after it, so a ``` line inside a ~~~~ block is code; after backticks with one
 * more backtick in the line it's inline code, not a fence. A block without an end runs to the end of the document. Any
 * indent is allowed: a block inside a list item is indented with it.
 */
export function markdownLines(md: string): MarkdownLine[] {
  let open: string | null = null;
  return md.split(/\r?\n/).map((text): MarkdownLine => {
    const m = /^\s*(`{3,}(?!.*`)|~{3,})(.*)$/.exec(text);
    const fence = m?.[1] ?? "";
    const info = m?.[2]?.trim() ?? "";
    if (open === null) {
      if (!fence) return { text, kind: "prose", info: "" };
      open = fence;
      return { text, kind: "open", info };
    }
    if (fence.startsWith(open) && !info) {
      open = null;
      return { text, kind: "close", info: "" };
    }
    return { text, kind: "code", info: "" };
  });
}

/** The lines outside code blocks: a heading, a link or a list item inside a block is an example, not markup. */
export const proseLines = (md: string): string[] =>
  markdownLines(md)
    .filter((l) => l.kind === "prose")
    .map((l) => l.text);
