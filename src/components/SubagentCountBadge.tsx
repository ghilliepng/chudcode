import React from 'react';
import { Bot } from 'lucide-react';

/** Robot icon + number of subagents running under a thread. Renders nothing at zero. */
export const SubagentCountBadge: React.FC<{ count: number; className?: string }> = ({
  count,
  className = '',
}) => {
  if (count <= 0) return null;
  const label = `${count} ${count === 1 ? 'subagent' : 'subagents'} running in this thread`;
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      data-testid="subagent-count"
      className={`inline-flex shrink-0 items-center gap-0.5 text-[11px] font-medium leading-none tabular-nums text-brand-300 ${className}`}
    >
      <Bot className="w-3.5 h-3.5" />
      {count}
    </span>
  );
};
