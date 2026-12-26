import type { Metadata } from 'next';
import { Playground } from '@/components/playground';
import { ViewPage } from '@/components/view-page';

export const metadata: Metadata = { title: 'MCP 演练台' };

export default function Page() {
  return (
    <ViewPage
      eyebrow="POST /api/mcp · Streamable HTTP · Bearer"
      title="MCP 实时演练台"
      description="使用已签发的 Bearer API Key 向 Streamable HTTP MCP 端点发起 JSON-RPC 工具调用，实时验证权限交集与文档变更。"
    >
      <Playground />
    </ViewPage>
  );
}
