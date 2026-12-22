import { describe, it, expect } from 'vitest';
import { normalizeMathDelimiters, remarkDisplayDollars } from '../src/chat/math.ts';

describe('normalizeMathDelimiters', () => {
  it('rewrites bracket display and inline math to dollar forms', () => {
    const src = 'Let\n\n\\[\nZ = [z_1,\\dots,z_n]\\in\\mathbb{R}^{d\\times n},\n\\]\n\nwhere \\(z_j\\) is a vector.';
    expect(normalizeMathDelimiters(src)).toBe('Let\n\n$$\nZ = [z_1,\\dots,z_n]\\in\\mathbb{R}^{d\\times n},\n$$\n\nwhere $z_j$ is a vector.');
  });
  it('leaves fenced code and inline code untouched', () => {
    const src = 'Use `re.compile(r"\\(x\\)")` here.\n\n```python\npattern = r"\\[abc\\]"\n```\n\nand \\(y\\) after.';
    expect(normalizeMathDelimiters(src)).toBe('Use `re.compile(r"\\(x\\)")` here.\n\n```python\npattern = r"\\[abc\\]"\n```\n\nand $y$ after.');
  });
  it('keeps dollar math as is', () => {
    expect(normalizeMathDelimiters('$a$ and $$b$$')).toBe('$a$ and $$b$$');
  });
});

describe('remarkDisplayDollars', () => {
  const run = (source: string, tree: Parameters<ReturnType<typeof remarkDisplayDollars>>[0]) => { remarkDisplayDollars()(tree, { value: source }); return tree; };
  const inline = (offset: number) => ({ type: 'inlineMath', position: { start: { offset } }, data: { hName: 'code', hProperties: { className: ['language-math', 'math-inline'] } } });
  it('marks inline maths written with double dollars as display maths', () => {
    const source = 'a $$x$$ and $y$';
    const tree = run(source, { type: 'root', children: [{ type: 'paragraph', children: [inline(2), inline(12)] }] });
    const [dd, single] = tree.children![0]!.children!;
    expect(dd!.data?.hProperties?.['className']).toEqual(['language-math', 'math-display']);
    expect(single!.data?.hProperties?.['className']).toEqual(['language-math', 'math-inline']);
    expect(dd!.data?.['hName']).toBe('code');
  });
  it('ignores nodes without a position', () => {
    const node = { type: 'inlineMath', data: { hProperties: { className: ['language-math', 'math-inline'] } } };
    run('$$x$$', { type: 'root', children: [node] });
    expect(node.data.hProperties.className).toEqual(['language-math', 'math-inline']);
  });
});
