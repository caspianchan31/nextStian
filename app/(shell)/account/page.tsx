import type { Metadata } from 'next';
import { AdminGate } from '@/components/admin-gate';
import { OidcSyncPanel } from '@/components/oidc-sync-panel';
import { SiteAuditExport } from '@/components/site-audit-export';
import { SessionManager } from '@/components/session-manager';
import { UserCenterTools } from '@/components/user-center-tools';
import { ViewPage } from '@/components/view-page';

export const metadata: Metadata = { title: '用户中心' };

export default function AccountPage() {
  return (
    <ViewPage
      eyebrow="用户中心 · Account"
      title="用户中心"
      description="查看当前账号和登录设备，发现不认识的设备时可以直接撤销。"
    >
      <AdminGate>
        <UserCenterTools />
        <SessionManager />
        <OidcSyncPanel />
        <SiteAuditExport />
      </AdminGate>
    </ViewPage>
  );
}
