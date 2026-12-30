import type { Metadata } from 'next';
import { AdminGate } from '@/components/admin-gate';
import { InboxView } from '@/components/collab/inbox-view';
import { ViewPage } from '@/components/view-page';

export const metadata: Metadata = { title: '通知' };

export default function InboxPage() {
  return (
    <ViewPage eyebrow="收件箱 · Inbox" title="通知" description="提及、审阅请求、提案变化和 Webhook 投递失败。">
      <AdminGate>
        <InboxView />
      </AdminGate>
    </ViewPage>
  );
}
