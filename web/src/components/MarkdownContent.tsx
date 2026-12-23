import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

const remarkPlugins = [remarkGfm];

// Only allow external web and email links; relative paths and non-web schemes stay plain text.
function isAllowedLinkHref(href?: string): boolean {
  if (!href) return false;
  try {
    const { protocol } = new URL(href);
    return protocol === 'http:' || protocol === 'https:' || protocol === 'mailto:';
  } catch {
    return false;
  }
}

// Images are never loaded in the console (CSP blocks external images and agent replies often reference machine paths).
function formatImagePlaceholder(alt?: string, src?: string): string {
  if (alt && src) return `图片：${alt}（${src}）`;
  if (src) return `图片：${src}`;
  if (alt) return `图片：${alt}`;
  return '图片';
}

const markdownComponents: Components = {
  a({ node: _node, href, children, ...props }) {
    if (!isAllowedLinkHref(href)) {
      return <span>{children}</span>;
    }
    return (
      <a {...props} href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  },
  img({ node: _node, alt, src }) {
    return <span className="markdown-image">{formatImagePlaceholder(alt, src)}</span>;
  },
  table({ node: _node, children, ...props }) {
    return (
      <div className="markdown-table-wrap">
        <table {...props}>{children}</table>
      </div>
    );
  },
};

// Shared read-only Markdown renderer without outer border or padding so callers can embed it in cards, messages, or boxes.
export function MarkdownContent({ children, className }: { children: string; className?: string }) {
  return (
    <div className={className ? `markdown-content ${className}` : 'markdown-content'}>
      <ReactMarkdown remarkPlugins={remarkPlugins} components={markdownComponents}>
        {children}
      </ReactMarkdown>
    </div>
  );
}
