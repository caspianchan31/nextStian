import { PageLoading } from '@/components/page-loading';

/* Its own boundary: moving between pages only changes this segment, which the shell-level one does not cover. */
export default function Loading() {
  return <PageLoading />;
}
