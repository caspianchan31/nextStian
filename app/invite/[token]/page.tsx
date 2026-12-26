import type { Metadata } from 'next';
import { InvitePageView } from '@/components/auth-pages';

export const metadata: Metadata = {
  title: '接受团队邀请',
};

export default async function InvitePage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  return <InvitePageView token={token} />;
}
