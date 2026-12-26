import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { AdminGate } from '@/components/admin-gate';
import { Editor } from '@/components/editor';
import { ViewPage } from '@/components/view-page';
import { resolvePrincipal } from '@/lib/auth/principal';
import { ensureDbReady } from '@/lib/db';
import { DEFAULT_SPACE_SLUG, parseDocsRouteSlug } from '@/lib/docs/paths';
import { listKnownSpaceSlugs, resolveAuthorizedSpace } from '@/lib/docs/service';
import { DocsError } from '@/lib/errors';

export const metadata: Metadata = { title: '在线编辑与回滚' };

export default async function Page(props: PageProps<'/edit/[[...slug]]'>) {
  const { slug } = await props.params;
  const principal = await resolvePrincipal();
  const db = await ensureDbReady();
  const knownSpaces = await listKnownSpaceSlugs(db);

  let parsed: ReturnType<typeof parseDocsRouteSlug>;
  try {
    parsed = parseDocsRouteSlug(slug, knownSpaces);
  } catch {
    notFound();
  }

  // Never leak private space existence to unauthenticated or unauthorized visitors
  if (parsed.spaceSlug !== DEFAULT_SPACE_SLUG || principal.kind !== 'anonymous') {
    try {
      await resolveAuthorizedSpace(db, principal, parsed.spaceSlug, 'read');
    } catch (error) {
      if (error instanceof DocsError && (error.code === 'not_found' || error.code === 'forbidden')) {
        notFound();
      }
      throw error;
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
