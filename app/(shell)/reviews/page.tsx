import type { Metadata } from 'next';
import { AdminGate } from '@/components/admin-gate';
import { ReviewsView } from '@/components/collab/reviews-view';
import { ViewPage } from '@/components/view-page';

export const metadata: Metadata = { title: '评审' };

export default async function ReviewsPage(props: {
  searchParams: Promise<{ id?: string | string[]; new?: string | string[]; space?: string | string[] }>;
}) {
  const search = await props.searchParams;
  const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

  return (
    <ViewPage eyebrow="评审 · Reviews" title="评审" description="把相关页面修改和提案打包，交给指定的人审阅。">
      <AdminGate>
        <ReviewsView bundleId={first(search.id)} creating={first(search.new) !== undefined} initialSpace={first(search.space)} />
      </AdminGate>
    </ViewPage>
  );
}
