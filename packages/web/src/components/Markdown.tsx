import { Children, isValidElement, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

import { safeExternalHref } from "../lib/format.js";

export interface MarkdownProps {
  children: string;
  className?: string;
}

export function Markdown({ children, className }: MarkdownProps) {
  return (
    <div className={className ? `markdown ${className}` : "markdown"}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        components={components}
        urlTransform={(url) => safeExternalHref(url) ?? ""}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}

const components: Components = {
  pre: ({ children }) => {
    const child = Children.toArray(children)[0];

    if (isValidElement<{ className?: string; children?: ReactNode }>(child)) {
      const language = languageFromClassName(child.props.className);
      return <CodeBlock code={textOf(child.props.children)} language={language} />;
    }

    return <pre>{children}</pre>;
  },
  code: ({ children }) => <code className="inline-code">{children}</code>,
  a: ({ href, children }) => {
    const safeHref = safeExternalHref(href);

    if (!safeHref) {
      return <span>{children}</span>;
    }

    return (
      <a href={safeHref} target="_blank" rel="noreferrer noopener">
        {children}
      </a>
    );
  },
};

function CodeBlock({ code, language }: { code: string; language?: string }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_500);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="code-block">
      <div className="code-block__bar">
        <span>{language ?? "text"}</span>
        <button type="button" className="code-block__copy" onClick={() => void copy()}>
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="code-block__pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function languageFromClassName(className: string | undefined): string | undefined {
  const match = /language-([A-Za-z0-9_+-]+)/.exec(className ?? "");
  return match?.[1];
}

function textOf(children: ReactNode): string {
  if (typeof children === "string" || typeof children === "number") {
    return String(children);
  }

  if (Array.isArray(children)) {
    return children.map(textOf).join("");
  }

  if (isValidElement<{ children?: ReactNode }>(children)) {
    return textOf(children.props.children);
  }

  return "";
}
