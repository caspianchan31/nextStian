import type { Metadata } from 'next';
import { AdminGate } from '@/components/admin-gate';
import { TeamManager } from '@/components/team-manager';
import { ViewPage } from '@/components/view-page';

export const metadata: Metadata = { title: '团队成员' };

export default function TeamPage() {
  return (
    <ViewPage
      eyebrow="团队成员"
      title="团队成员与邀请"
      description="生成一次性邀请链接，管理团队成员、站点角色和账号状态。空间内的角色在各空间设置里调整。"
    >
      <AdminGate requireAdmin>
        <TeamManager />
      </AdminGate>
    </ViewPage>
  );
}
