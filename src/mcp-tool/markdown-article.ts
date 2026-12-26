import { Marked, Renderer, type Token, type Tokens } from 'marked';
import { sanitizeHtmlContent } from '../utils/validation.js';

/**
 * 公众号正文只认内联样式：<style> 块和 class 在客户端不生效，
 * 所以每个标签都带自己的样式，并把基础字号、颜色放在最外层 section 上继承。
 * 样式要短——正文有 2 万字符上限，内联样式会把它吃掉一大块。
 * 配色沿用品牌色：近黑正文、Space Gray 辅助文字，蓝色只用于链接。
 */
const STYLE: Record<string, string> = {
  section: 'font-size:16px;color:#1D1D1F;line-height:1.75;letter-spacing:.3px;text-align:justify;word-break:break-word',
  p: 'margin:0 0 1.1em',
  h1: 'margin:1.6em 0 .8em;font-size:22px;font-weight:600;line-height:1.4',
  h2: 'margin:1.6em 0 .8em;padding-bottom:.3em;font-size:20px;font-weight:600;line-height:1.4;border-bottom:1px solid #D2D2D7',
  h3: 'margin:1.4em 0 .6em;font-size:18px;font-weight:600;line-height:1.4',
  h4: 'margin:1.2em 0 .6em;font-size:16px;font-weight:600',
  blockquote: 'margin:1em 0;padding:.8em 1em;border-left:3px solid #86868B;background:#F5F5F7;color:#86868B',
  ul: 'margin:0 0 1.1em;padding-left:1.6em',
  ol: 'margin:0 0 1.1em;padding-left:1.6em',
  li: 'margin:.3em 0',
  a: 'color:#0071E3;text-decoration:none',
  code: 'font-family:Menlo,Consolas,monospace;font-size:14px;background:#F5F5F7;padding:2px 4px;border-radius:3px',
  pre: 'margin:1em 0;padding:1em;background:#1D1D1F;color:#F5F5F7;border-radius:4px;font-size:13px;line-height:1.6;white-space:pre-wrap;word-wrap:break-word',
  img: 'max-width:100%;height:auto;display:block;margin:1em auto;border-radius:4px',
  table: 'border-collapse:collapse;width:100%;margin:1em 0;font-size:14px',
  th: 'border:1px solid #D2D2D7;padding:6px 10px;background:#F5F5F7;font-weight:600;text-align:left',
  td: 'border:1px solid #D2D2D7;padding:6px 10px',
  hr: 'margin:1.6em 0;border:none;border-top:1px solid #D2D2D7',
};

const styled = (tag: string) => ` style="${STYLE[tag]}"`;

const ENTITIES: Record<string, string> = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
};

/** 属性值转义 */
const escapeAttr = (value: string) => value.replace(/[&<>"]/g, (ch) => ENTITIES[ch]);

/** 文本节点转义；不重复转义作者已经写好的实体（如 &amp;） */
const escapeText = (value: string) =>
  value.replace(/[<>"']|&(?!(#\d{1,7}|#[Xx][a-fA-F0-9]{1,6}|\w+);)/g, (ch) => ENTITIES[ch]);

/** markdown 自身不再拦截危险协议，这里挡掉；返回 null 表示只保留文字 */
function safeUrl(href: string): string | null {
  const probe = href.replace(/\s/g, '');
  if (/^(?:javascript|vbscript|data|file):/i.test(probe)) return null;
  try {
    return escapeAttr(encodeURI(href).replace(/%25/g, '%'));
  } catch {
    return null;
  }
}

export interface HostedImage {
  /** Markdown 里写的原始引用；data URI 只保留类型 */
  ref: string;
  url: string;
}

/** 给每个标签补内联样式的渲染器；子节点仍交给 marked 的默认实现（转义规则不变） */
class WechatRenderer extends Renderer {
  constructor(private readonly uploaded: Map<string, string>) {
    super();
  }

  paragraph({ tokens }: Tokens.Paragraph) {
    return `<p${styled('p')}>${this.parser.parseInline(tokens)}</p>`;
  }

  heading({ tokens, depth }: Tokens.Heading) {
    const tag = `h${Math.min(depth, 4)}`;
    return `<${tag}${styled(tag)}>${this.parser.parseInline(tokens)}</${tag}>`;
  }

  blockquote({ tokens }: Tokens.Blockquote) {
    return `<blockquote${styled('blockquote')}>${this.parser.parse(tokens)}</blockquote>`;
  }

  list({ ordered, start, items }: Tokens.List) {
    const tag = ordered ? 'ol' : 'ul';
    const offset = ordered && start !== 1 ? ` start="${start}"` : '';
    return `<${tag}${styled(tag)}${offset}>${items.map((item) => this.listitem(item)).join('')}</${tag}>`;
  }

  listitem(item: Tokens.ListItem) {
    const checkbox = item.task ? `<input ${item.checked ? 'checked="" ' : ''}disabled="" type="checkbox"> ` : '';
    return `<li${styled('li')}>${checkbox}${this.parser.parse(item.tokens)}</li>`;
  }

  code({ text }: Tokens.Code) {
    return `<pre${styled('pre')}><code>${escapeAttr(text)}</code></pre>`;
  }

  codespan({ text }: Tokens.Codespan) {
    return `<code${styled('code')}>${escapeText(text)}</code>`;
  }

  table({ header, rows }: Tokens.Table) {
    const row = (cells: Tokens.TableCell[]) => `<tr>${cells.map((cell) => this.tablecell(cell)).join('')}</tr>`;
    const body = rows.length ? `<tbody>${rows.map(row).join('')}</tbody>` : '';
    return `<table${styled('table')}><thead>${row(header)}</thead>${body}</table>`;
  }

  tablecell({ header, align, tokens }: Tokens.TableCell) {
    const tag = header ? 'th' : 'td';
    return `<${tag}${styled(tag)}${align ? ` align="${align}"` : ''}>${this.parser.parseInline(tokens)}</${tag}>`;
  }

  hr() {
    return `<hr${styled('hr')}>`;
  }

  link({ href, title, tokens }: Tokens.Link) {
    const label = this.parser.parseInline(tokens);
    const url = safeUrl(href);
    if (url === null) return label;
    return `<a href="${url}"${styled('a')}${title ? ` title="${escapeText(title)}"` : ''}>${label}</a>`;
  }

  image({ href, title, text }: Tokens.Image) {
    const titleAttr = title ? ` title="${escapeText(title)}"` : '';
    return `<img src="${escapeAttr(this.uploaded.get(href) ?? '')}" alt="${escapeText(text)}"${titleAttr}${styled('img')}>`;
  }

  // 作者直接写的 HTML 原样保留，但脚本类标签不进正文
  html({ text }: Tokens.HTML | Tokens.Tag) {
    return sanitizeHtmlContent(text);
  }
}

/**
 * Markdown → 公众号正文 HTML。
 * 图片不内嵌：先逐个交给 resolveImage 换成微信 CDN 地址，再写进正文。
 */
export async function markdownToWechatHtml(
  markdown: string,
  resolveImage: (ref: string) => Promise<string>,
): Promise<{ html: string; images: HostedImage[] }> {
  const md = new Marked({ gfm: true, breaks: true });
  const refs: string[] = [];
  md.walkTokens(md.lexer(markdown), (token: Token) => {
    if (token.type === 'image' && !refs.includes(token.href)) refs.push(token.href);
  });

  const images: HostedImage[] = [];
  for (const ref of refs) {
    // 逐张上传：保持顺序，也不对微信接口突发并发
    images.push({ ref, url: await resolveImage(ref) });
  }
  const uploaded = new Map(images.map((image) => [image.ref, image.url]));

  const body = md.parse(markdown, { async: false, renderer: new WechatRenderer(uploaded) });
  return { html: `<section${styled('section')}>${body.trim()}</section>`, images };
}
