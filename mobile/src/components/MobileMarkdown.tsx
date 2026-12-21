import React, { useMemo, useState } from 'react';
import { marked } from 'marked';
import { Check, Copy } from 'lucide-react';
import { highlightCode, normalizeLang } from '../../../src/utils/highlight';
import { sanitizeHtml } from '../../../src/utils/sanitizeHtml';

interface Props {
  content: string;
}

type Segment =
  | { kind: 'prose'; text: string }
  | { kind: 'code'; lang: string; code: string };

function splitCodeFences(md: string): Segment[] {
  const segments: Segment[] = [];
  const regex = /```([^\n`]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(md)) !== null) {
    if (m.index > lastIndex) {
      const prose = md.slice(lastIndex, m.index).trim();
      if (prose) segments.push({ kind: 'prose', text: prose });
    }
    segments.push({
      kind: 'code',
      lang: normalizeLang(m[1] || ''),
      code: m[2].replace(/\n$/, ''),
    });
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < md.length) {
    const tail = md.slice(lastIndex).trim();
    if (tail) segments.push({ kind: 'prose', text: tail });
  }
  return segments;
}

function renderProseHtml(text: string): string {
  try {
    return sanitizeHtml(marked.parse(text, { async: false, breaks: true, gfm: true }) as string);
  } catch {
    return '';
  }
}

const CodeBlockCard: React.FC<{ lang: string; code: string }> = ({ lang, code }) => {
  const [copied, setCopied] = useState(false);
  const highlighted = useMemo(() => highlightCode(code, lang), [code, lang]);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="my-2 rounded-xl overflow-hidden border border-white/[0.1] bg-[#0a0d14]">
      <div className="px-3 py-1.5 bg-white/[0.04] border-b border-white/[0.07] flex items-center justify-between gap-2">
        <span className="text-[10.5px] font-mono uppercase tracking-wider text-slate-400">
          {lang || 'code'}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          className="flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/[0.06] active:bg-white/[0.15] text-[11px] text-slate-300"
        >
          {copied ? (
            <>
              <Check className="w-3 h-3 text-emerald-400" />
              <span className="text-emerald-300">Copied</span>
            </>
          ) : (
            <>
              <Copy className="w-3 h-3" />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>
      <pre className="p-3 m-0 overflow-x-auto text-[12px] leading-[1.55] font-mono text-slate-200">
        <code dangerouslySetInnerHTML={{ __html: highlighted }} />
      </pre>
    </div>
  );
};

const ProseBlock: React.FC<{ text: string }> = React.memo(({ text }) => {
  const html = useMemo(() => renderProseHtml(text), [text]);
  return <div className="mobile-md" dangerouslySetInnerHTML={{ __html: html }} />;
});

export const MobileMarkdown: React.FC<Props> = React.memo(({ content }) => {
  const segments = useMemo(() => splitCodeFences(content || ''), [content]);

  return (
    <div className="space-y-1.5">
      {segments.map((seg, idx) =>
        seg.kind === 'code' ? (
          <CodeBlockCard key={idx} lang={seg.lang} code={seg.code} />
        ) : (
          <ProseBlock key={idx} text={seg.text} />
        )
      )}
    </div>
  );
});
