'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ClipboardCheck, X } from 'lucide-react';
import { toast } from 'sonner';
import { formatTime } from '@/lib/client/api';
import { collabErrorMessage, fetchInbox, updateInbox } from '@/lib/client/collab';
import type { Inbox, NotificationItem, NotificationType } from '@/lib/collab/types';

const TYPE_LABELS: Record<NotificationType, string> = {
  mention: '提及',
  review_request: '审阅请求',
  review_decision: '审阅结论',
  proposal: '提案变化',
  webhook_failure: 'Webhook 失败',
  api_key_expiry: 'Key 到期',
  direct_write_request: '直写申请',
};

export function InboxView() {
  const router = useRouter();
  const [inbox, setInbox] = useState<Inbox | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    fetchInbox()
      .then(setInbox)
      .catch((err) => setError(collabErrorMessage(err)));
  }, []);
  useEffect(load, [load]);

  function update(action: 'read' | 'unread' | 'dismiss' | 'read_all', ids?: string[]) {
    return updateInbox(action, ids)
      .then(setInbox)
      .catch((err) => void toast.error('操作失败', { description: collabErrorMessage(err) }));
  }

  async function open(item: NotificationItem) {
    if (!item.read) await update('read', [item.id]);
    router.push(item.url);
  }

  return (
    <div className="mx-auto flex w-full min-w-0 max-w-[860px] flex-col gap-3.5 px-3 pb-10 sm:px-7">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[12.5px] text-[var(--lg-text-2)]">{inbox ? `${inbox.unread} 条未读` : ''}</span>
        <Link href="/reviews" className="lg-btn ms-auto">
          <ClipboardCheck className="h-3.5 w-3.5" strokeWidth={1.9} />
          <span>查看评审</span>
        </Link>
        <button type="button" className="lg-btn" disabled={!inbox?.unread} onClick={() => void update('read_all')}>
          全部已读
        </button>
      </div>

      {error ? (
        <div className="flex flex-wrap items-center gap-3 rounded-[14px] border border-[var(--lg-border)] p-4 text-[13px] text-[var(--lg-text-2)]">
          <span>{error}</span>
          <button type="button" className="lg-btn" onClick={load}>
            重试
          </button>
        </div>
      ) : !inbox ? (
        <p className="p-4 text-[13px] text-[var(--lg-text-3)]">正在加载通知…</p>
      ) : inbox.items.length === 0 ? (
        <p className="rounded-[14px] border border-[var(--lg-border)] py-10 text-center text-[13px] text-[var(--lg-text-3)]">
          暂时没有通知
        </p>
      ) : (
        <ul className="divide-y divide-[var(--lg-hairline)] overflow-hidden rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] shadow-[var(--lg-shadow-xs)]">
          {inbox.items.map((item) => (
            <li key={item.id} className="flex items-start gap-1 px-2 py-1.5 sm:px-3">
              <button type="button" onClick={() => void open(item)} className="flex min-h-11 min-w-0 flex-1 items-start gap-2.5 rounded-lg px-1.5 py-1.5 text-start hover:bg-[var(--lg-accent-soft)]">
                <span
                  role="img"
                  aria-label={item.read ? '已读' : '未读'}
                  className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${item.read ? '' : 'bg-[var(--lg-red)]'}`}
                />
                <span className="min-w-0">
                  <span
                    className={`block text-[13px] leading-relaxed [overflow-wrap:anywhere] ${
                      item.read ? 'text-[var(--lg-text-2)]' : 'font-semibold text-[var(--lg-text)]'
                    }`}
                  >
                    {item.text}
                  </span>
                  <span className="block text-[11px] text-[var(--lg-text-3)]">
                    {TYPE_LABELS[item.type]} · {item.spaceSlug} · {formatTime(item.createdAt)}
                  </span>
                </span>
              </button>
              <button
                type="button"
                className="lg-btn mt-1 shrink-0"
                onClick={() => void update(item.read ? 'unread' : 'read', [item.id])}
              >
                {item.read ? '设为未读' : '已读'}
              </button>
              <button
                type="button"
                aria-label={`移除通知：${item.text}`}
                title="移除"
                className="lg-btn mt-1 !w-[34px] shrink-0 !px-0"
                onClick={() => void update('dismiss', [item.id])}
              >
                <X className="h-3.5 w-3.5" strokeWidth={1.9} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
