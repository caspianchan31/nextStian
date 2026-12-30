'use client';

import { useRef } from 'react';
import { newRequestId } from '@/lib/client/collab';
import type { Person, ReviewerItem, ReviewerStatus } from '@/lib/collab/types';

/**
 * A retry of the same payload keeps its request ID, so the server creates it only once.
 * Call `done` after success to start over.
 */
export function useRequestId() {
  const current = useRef<{ key: string; id: string } | null>(null);
  return {
    for(payload: unknown): string {
      const key = JSON.stringify(payload);
      if (current.current?.key !== key) current.current = { key, id: newRequestId() };
      return current.current.id;
    },
    done() {
      current.current = null;
    },
  };
}

export const REVIEWER_STATUS: Record<ReviewerStatus, { label: string; tone?: 'green' | 'amber' }> = {
  pending: { label: '待审阅' },
  approved: { label: '已通过', tone: 'green' },
  changes_requested: { label: '要求修改', tone: 'amber' },
};

export function BundleStatusChip({ status }: { status: 'open' | 'closed' }) {
  return (
    <span className="lg-chip shrink-0" data-tone={status === 'open' ? 'green' : undefined}>
      {status === 'open' ? '进行中' : '已关闭'}
    </span>
  );
}

export function ReviewerChips({ reviewers }: { reviewers: ReviewerItem[] }) {
  if (reviewers.length === 0) return <span className="text-[11.5px] text-[var(--lg-text-3)]">未指派审阅人</span>;
  return (
    <span className="flex min-w-0 flex-wrap gap-1">
      {reviewers.map((reviewer) => (
        <span key={reviewer.userId} className="lg-chip max-w-full" data-tone={REVIEWER_STATUS[reviewer.status].tone}>
          <span className="truncate">
            {reviewer.name} · {REVIEWER_STATUS[reviewer.status].label}
          </span>
        </span>
      ))}
    </span>
  );
}

export function PeoplePicker({
  people,
  selected,
  onChange,
  empty = '没有可指派的成员',
}: {
  people: Person[];
  selected: string[];
  onChange: (next: string[]) => void;
  empty?: string;
}) {
  if (people.length === 0) return <p className="text-[12px] text-[var(--lg-text-3)]">{empty}</p>;
  return (
    <div className="flex max-h-48 flex-col overflow-y-auto rounded-[10px] border border-[var(--lg-border)] p-1">
      {people.map((person) => (
        <label
          key={person.id}
          className="flex min-h-10 shrink-0 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-[13px] text-[var(--lg-text)] hover:bg-[var(--lg-accent-soft)]"
        >
          <input
            type="checkbox"
            className="h-4 w-4 shrink-0 accent-[var(--lg-ink)]"
            checked={selected.includes(person.id)}
            onChange={(event) =>
              onChange(event.target.checked ? [...selected, person.id] : selected.filter((id) => id !== person.id))
            }
          />
          <span className="min-w-0 truncate">{person.name}</span>
        </label>
      ))}
    </div>
  );
}
