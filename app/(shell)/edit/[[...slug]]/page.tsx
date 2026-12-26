import type { Metadata } from 'next';
import { AdminGate } from '@/components/admin-gate';
import { Editor } from '@/components/editor';
import { ViewPage } from '@/components/view-page';

export const metadata: Metadata = { title: '在线编辑与回滚' };

export default async function Page(props: PageProps<'/edit/[[...slug]]'>) {
  const { slug = [] } = await props.params;
  return (
    <ViewPage compact>
      <AdminGate>
        <Editor initialUrl={['/docs', ...slug].join('/')} />
      </AdminGate>
    </ViewPage>
  );
}
