import type { Metadata } from 'next';
import { AdminGate } from '@/components/admin-gate';
import { SessionManager } from '@/components/session-manager';
import { ViewPage } from '@/components/view-page';

export const metadata: Metadata = { title: '账号与登录设备' };

export default function AccountPage() {
  return (
    <ViewPage
      eyebrow="账号安全 · Session Devices"
      title="账号与登录设备"
      description="管理当前账号的登录会话。发现不认识的设备时，可以直接撤销它。"
    >
      <AdminGate>
        <SessionManager />
      </AdminGate>
    </ViewPage>
  );
}
