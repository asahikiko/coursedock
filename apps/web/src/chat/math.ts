/**
 * Models write LaTeX with `\[ ... \]` and `\( ... \)` as often as with dollars,
 * but remark-math only understands `$$` and `$`. Rewrite the bracket forms to
 * dollar forms everywhere except inside fenced code blocks and inline code,
 * so a Python snippet containing `\[` is left alone.
 */
export function normalizeMathDelimiters(markdown: string): string {
  const out: string[] = [];
  const fence = /(^|\n)(```|~~~)[^\n]*\n[\s\S]*?\n\2[ \t]*(?=\n|$)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = fence.exec(markdown))) {
    const lead = m[1] ?? '';
    out.push(convertOutsideInlineCode(markdown.slice(last, m.index + lead.length)));
    out.push(m[0].slice(lead.length));
    last = m.index + m[0].length;
  }
  out.push(convertOutsideInlineCode(markdown.slice(last)));
  return out.join('');
}

function convertOutsideInlineCode(text: string): string {
  return text.split(/(`+[^`\n]*`+)/g).map((piece, i) => (i % 2 === 1 ? piece : convert(piece))).join('');
}

function convert(text: string): string {
  return text
    .replace(/\\\[([\s\S]*?)\\\]/g, (_, body: string) => `$$${body}$$`)
    .replace(/\\\(([\s\S]*?)\\\)/g, (_, body: string) => `$${body.trim()}$`);
}

type MdNode = {
  type: string;
  position?: { start: { offset?: number } };
  data?: { hProperties?: Record<string, unknown> } & Record<string, unknown>;
  children?: MdNode[];
};

/**
 * remark-math only makes display maths out of `$$` fences on lines of their
 * own. `$$ … $$` in the middle of a paragraph or a list item (which is how
 * assignment briefs and models usually write it, and what `\[ … \]` becomes
 * above) parses as inline maths, so KaTeX typesets it small and rejects
 * display-only commands such as `\tag`, spilling the raw TeX in red. In LaTeX,
 * and in v1's marked-katex renderer, double dollars always mean display maths.
 * This remark plugin restores that: an inline node whose source starts with
 * `$$` is marked `math-display`, which rehype-katex renders in display mode
 * where it stands, without breaking the surrounding paragraph or list apart.
 */
export function remarkDisplayDollars() {
  return (tree: MdNode, file: { value?: unknown }) => {
    const source = typeof file.value === 'string' ? file.value : '';
    const visit = (node: MdNode) => {
      if (node.type === 'inlineMath') {
        const at = node.position?.start.offset;
        if (at !== undefined && source.startsWith('$$', at)) {
          node.data = { ...node.data, hProperties: { ...node.data?.hProperties, className: ['language-math', 'math-display'] } };
        }
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}
