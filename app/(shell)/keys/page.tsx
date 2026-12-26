import type { Metadata } from 'next';
import { AdminGate } from '@/components/admin-gate';
import { KeysManager } from '@/components/keys-manager';
import { ViewPage } from '@/components/view-page';

export const metadata: Metadata = { title: 'API Key 与成员治理' };

export default function Page() {
  return (
    <ViewPage
      eyebrow="鉴权治理 · Scoped API Keys & Team Invitations"
      title="API Key、路径权限与团队成员"
      description="签发绑定到个人账号的最小权限 Bearer Token，管理一次性团队邀请与角色权限。"
    >
      <AdminGate>
        <KeysManager />
        {/* Wave 3 integration slot: mount <ImportExportPanel /> inside a px-5 pb-8 sm:px-7 section here */}
      </AdminGate>
    </ViewPage>
  );
}
