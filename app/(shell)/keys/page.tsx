import type { Metadata } from 'next';
import { AdminGate } from '@/components/admin-gate';
import { KeysManager } from '@/components/keys-manager';
import { ViewPage } from '@/components/view-page';

export const metadata: Metadata = { title: 'API Key 管理' };

export default function Page() {
  return (
    <ViewPage
      eyebrow="鉴权治理 · Scoped Static API Keys"
      title="MCP API Key 与路径权限"
      description="签发最小权限静态 Bearer Token，按读写域与目录前缀精准管控每个 AI Agent。"
    >
      <AdminGate>
        <KeysManager />
      </AdminGate>
    </ViewPage>
  );
}
