import { defaultSchema, type Options as SanitizeSchema } from 'rehype-sanitize';

/**
 * What author-written HTML may survive inside Course info Markdown. v1 ran
 * marked's output through DOMPurify, which keeps ordinary presentational HTML
 * (tables, details/summary, images, inline styles, classes) and strips scripts,
 * event handlers and javascript: URLs. This schema starts from rehype-sanitize's
 * GitHub-style default and widens it to match that: classes and inline styles
 * anywhere, media elements, data: image sources. Anything the schema does not
 * list is dropped, so a `<script>` or `onclick` never reaches the DOM.
 *
 * Math and highlighted code are produced after sanitising, so only the
 * `language-*` / `math-*` markers remark leaves on `<code>` need to pass.
 */
const attrs = defaultSchema.attributes ?? {};
export const documentSchema: SanitizeSchema = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames ?? []), 'video', 'audio', 'source', 'figure', 'figcaption', 'mark', 'u'],
  attributes: {
    ...attrs,
    '*': [...(attrs['*'] ?? []), 'className', 'style'],
    a: [...(attrs['a'] ?? []), 'target'],
    img: [...(attrs['img'] ?? []), 'loading', 'decoding'],
    video: ['src', 'controls', 'poster', 'preload', 'loop', 'muted', 'playsInline', 'width', 'height'],
    audio: ['src', 'controls', 'preload', 'loop', 'muted'],
    source: ['src', 'srcSet', 'type', 'media'],
    code: [['className', /^language-./, 'math-inline', 'math-display']],
  },
  protocols: { ...defaultSchema.protocols, src: [...(defaultSchema.protocols?.['src'] ?? []), 'data'] },
};
