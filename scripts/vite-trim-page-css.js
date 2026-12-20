// Build-time trim for the static guide pages (RV park, tent camping, webcam, Lake Wenatchee).
// Each page inlines a copy of the site stylesheet; this drops every rule whose classes or ids
// never appear in that page (markup or script), then minifies what's left. Sources stay readable.
import postcss from 'postcss';
import { transform } from 'esbuild';

const PAGES = /(rv-park|tent-camping|webcam|lake-wenatchee)\.html$/;

const tokensOf = (html) => {
  const outside = html.replace(/<style[^>]*>[\s\S]*?<\/style>/g, ' ');
  return new Set(outside.match(/[A-Za-z_][\w-]*/g) || []);
};

const selectorUsed = (sel, tokens) => {
  const names = sel.replace(/\[[^\]]*\]/g, ' ').replace(/:{1,2}[\w-]+(\([^)]*\))?/g, ' ').match(/[.#][A-Za-z_][\w-]*/g) || [];
  return names.every(n => tokens.has(n.slice(1)));
};

const trimCss = (css, tokens) => {
  const root = postcss.parse(css);
  root.walkRules(rule => {
    if (rule.parent?.type === 'atrule' && /keyframes/i.test(rule.parent.name)) return;
    const kept = rule.selectors.filter(s => selectorUsed(s, tokens));
    if (!kept.length) rule.remove(); else rule.selectors = kept;
  });
  root.walkAtRules(at => { if (/media|supports|container/i.test(at.name) && !at.nodes?.length) at.remove(); });
  return root.toString();
};

export default function trimPageCss() {
  return {
    name: 'midway-trim-page-css',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      async handler(html, ctx) {
        if (!PAGES.test(ctx.filename || ctx.path || '')) return html;
        const tokens = tokensOf(html);
        const parts = [];
        const re = /<style([^>]*)>([\s\S]*?)<\/style>/g;
        let m;
        while ((m = re.exec(html))) parts.push(m);
        let out = html;
        for (const p of parts) {
          const trimmed = trimCss(p[2], tokens);
          const { code } = await transform(trimmed, { loader: 'css', minify: true });
          out = out.replace(p[0], `<style${p[1]}>${code.trim()}</style>`);
        }
        return out;
      },
    },
  };
}
