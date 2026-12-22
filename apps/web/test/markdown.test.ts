import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from '../src/chat/Markdown.tsx';

const render = (text: string, html: boolean) => renderToStaticMarkup(createElement(Markdown, { text, html }));

describe('Markdown document flavour (Course info)', () => {
  it('keeps presentational HTML, classes and styles', () => {
    const out = render('<details open><summary>Grading</summary>\n\n40% project</details>\n\n<p class="note" style="color:red">Read <b>this</b></p>', true);
    expect(out).toContain('<details open=""><summary>Grading</summary>');
    expect(out).toContain('40% project');
    expect(out).toContain('<p class="note" style="color:red">Read <b>this</b></p>');
  });
  it('drops scripts, event handlers and javascript: links', () => {
    const out = render('<script>alert(1)</script><img src="x" onerror="alert(1)"><a href="javascript:alert(1)">go</a>\n\nsafe', true);
    expect(out).not.toContain('<script');
    expect(out).not.toContain('onerror');
    expect(out).not.toContain('javascript:');
    expect(out).toContain('<img src="x"');
    expect(out).toContain('safe');
  });
  it('still renders maths, tables and highlighted code after sanitising', () => {
    const out = render('| a | b |\n| - | - |\n| $x^2$ | 2 |\n\n```python\nprint("<b>hi</b>")\n```', true);
    expect(out).toContain('<table>');
    expect(out).toContain('class="katex"');
    expect(out).toContain('hljs-');
    expect(out).toContain('&lt;b&gt;hi&lt;/b&gt;'); // code stays code
  });
  it('treats a single newline as a line break, as v1 did', () => {
    expect(render('Room 101\nMonday 10:30', true)).toContain('Room 101<br/>\nMonday 10:30');
    expect(render('Room 101\nMonday 10:30', false)).not.toContain('<br');
  });
});

describe('Markdown chat flavour', () => {
  it('does not render raw HTML from the model', () => {
    const out = render('before <details><summary>x</summary>y</details> after', false);
    expect(out).not.toContain('<details');
    expect(out).toContain('before');
  });
});

describe('Markdown maths delimiters', () => {
  // The assignment brief that showed raw red TeX: display maths written with
  // `$$ … $$` in the middle of a paragraph, carrying `\tag{…}` numbers.
  const brief = 'For each coordinate $k = 1, \\dots, m$, draw independently $$z_k = b_k g_k, \\qquad b_k \\sim \\mathrm{Bern}(p_k), \\tag{9}$$ where $p_k \\in (0, 1]$ is the activation probability. Set $$p_k = c\\,k^{-\\alpha} \\quad (c\\le 1,\\ \\alpha \\ge 0). \\tag{10}$$ Do not rescale.';
  for (const html of [false, true]) {
    const flavour = html ? 'document' : 'chat';
    it(`renders double-dollar maths inside a paragraph in display mode (${flavour})`, () => {
      const out = render(brief, html);
      expect(out).not.toContain('katex-error');
      expect(out.match(/class="katex-display"/g)).toHaveLength(2);
      expect(out).toContain('class="tag"');
      // The paragraph stays one paragraph, as in LaTeX and in v1.
      expect(out.match(/<p>/g)).toHaveLength(1);
    });
  }
  it('renders bracket display maths inside a list item without breaking the list', () => {
    const out = render('1. Show that \\[ x = 1 \\tag{2} \\] holds.\n2. Then $y$.', false);
    expect(out).not.toContain('katex-error');
    expect(out).toContain('class="katex-display"');
    expect(out.match(/<li>/g)).toHaveLength(2);
  });
  it('keeps single-dollar maths inline and leaves code alone', () => {
    const out = render('where $p_k \\in (0,1]$ is `$$x$$`\n\n```\n$$y$$\n```', false);
    expect(out).not.toContain('katex-display');
    expect(out.match(/class="katex"/g)).toHaveLength(1);
    expect(out).toContain('$$x$$');
    expect(out).toContain('$$y$$');
  });
});
