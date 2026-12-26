import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { AdminGate } from '@/components/admin-gate';
import { Editor } from '@/components/editor';
import { ViewPage } from '@/components/view-page';
import { resolvePrincipal } from '@/lib/auth/principal';
import { ensureDbReady } from '@/lib/db';
import { DEFAULT_SPACE_SLUG, parseDocsRouteSlug } from '@/lib/docs/paths';
import { listVisibleSpaceSlugs, resolveAuthorizedSpace } from '@/lib/docs/service';
import { getSource } from '@/lib/docs/source';
import { DocsError } from '@/lib/errors';

export const metadata: Metadata = { title: '在线编辑与回滚' };

export default async function Page(props: PageProps<'/edit/[[...slug]]'>) {
  const { slug } = await props.params;
  const principal = await resolvePrincipal();
  const db = await ensureDbReady();
  const visibleSpaces = await listVisibleSpaceSlugs(principal, db);

  let parsed: ReturnType<typeof parseDocsRouteSlug>;
  try {
    parsed = parseDocsRouteSlug(slug, visibleSpaces);
  } catch {
    notFound();
  }

  // Never leak private space existence: an invisible private space and a non-existent space
  // both fall through `!hasExplicitSpace` and return 404 unless a matching doc exists in `main`.
  if (parsed.hasExplicitSpace) {
    try {
      await resolveAuthorizedSpace(db, principal, parsed.spaceSlug, 'read');
    } catch (error) {
      if (error instanceof DocsError && (error.code === 'not_found' || error.code === 'forbidden')) {
        notFound();
      }
      throw error;
    }
  } else if (parsed.docSlug.length > 0) {
    let source;
    try {
      source = await getSource(principal, DEFAULT_SPACE_SLUG);
    } catch (error) {
      if (error instanceof DocsError && (error.code === 'not_found' || error.code === 'forbidden')) {
        notFound();
      }
      throw error;
    }
    if (!source.getPage(parsed.docSlug)) {
      notFound();
    }
  }

  const initialUrl = ['/docs', parsed.spaceSlug, ...parsed.docSlug].join('/');

  return (
    <ViewPage compact>
      <AdminGate>
        <Editor initialUrl={initialUrl} />
      </AdminGate>
    </ViewPage>
  );
}
