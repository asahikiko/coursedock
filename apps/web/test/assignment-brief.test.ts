import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AssignmentBrief, briefQuestionsFromDrafts } from '../src/assignments/AssignmentBrief.tsx';

const render = (instructions: string, questions: ReturnType<typeof briefQuestionsFromDrafts>) =>
  renderToStaticMarkup(createElement(AssignmentBrief, { instructions, questions }));

describe('AssignmentBrief', () => {
  it('renders the instructions as Markdown and numbers the questions with their points', () => {
    const out = render('# Problem set 1\n\nRead **carefully**.', briefQuestionsFromDrafts([
      { title: 'Derive the bound', prompt: 'Show that $x \\le 1$.', maxPoints: '10' },
      { title: 'Discuss', prompt: '', maxPoints: '' },
    ]));
    expect(out).toContain('<h1');
    expect(out).toContain('<strong>carefully</strong>');
    expect(out).toContain('1. Derive the bound');
    expect(out).toContain('10 pts');
    expect(out).toContain('2. Discuss');
    // A question with no prompt gets no prompt block, and blank points show no "pts".
    expect(out.split('pts').length - 1).toBe(1);
  });

  it('shows no question list when there are no questions', () => {
    const out = render('Just the brief.', []);
    expect(out).toContain('Just the brief.');
    expect(out).not.toContain('<ol');
  });
});

describe('briefQuestionsFromDrafts', () => {
  it('previews a half-filled draft the way the saved assignment would read', () => {
    const qs = briefQuestionsFromDrafts([{ title: '   ', prompt: 'p', maxPoints: ' 2.5 ' }]);
    expect(qs).toEqual([{ key: 0, title: 'Untitled question', prompt: 'p', maxPoints: '2.5' }]);
  });
  it('treats blank points as none rather than NaN', () => {
    expect(briefQuestionsFromDrafts([{ title: 'q', prompt: '', maxPoints: '' }])[0].maxPoints).toBe('0');
  });
});
