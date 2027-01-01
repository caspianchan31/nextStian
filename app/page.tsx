import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { SkyHome } from '@/components/sky/home';
import { resolvePrincipal } from '@/lib/auth/principal';
import { loginHref } from '@/lib/auth/return-to';
import type { Principal } from '@/lib/auth/types';
import { SKY_THEME, SKY_THEME_COOKIE } from '@/lib/client/theme';
import { DEFAULT_SPACE_SLUG } from '@/lib/docs/paths';
import { listVisibleSpaceSlugs } from '@/lib/docs/service';

const DEFAULT_DOCS_HREF = `/docs/${DEFAULT_SPACE_SLUG}`;

/**
 * Where the docs link leads. A visitor who cannot read the default space goes to a space they can
 * read, or to sign-in, instead of a missing page. Only spaces the visitor can already see are used.
 */
async function docsHrefFor(principal: Principal): Promise<string> {
  if (principal.kind !== 'anonymous') return DEFAULT_DOCS_HREF;
  const visible = await listVisibleSpaceSlugs(principal);
  if (visible.includes(DEFAULT_SPACE_SLUG)) return DEFAULT_DOCS_HREF;
  return visible[0] ? `/docs/${encodeURIComponent(visible[0])}` : loginHref('/');
}

export default async function Page() {
  const cookieStore = await cookies();
  const principal = await resolvePrincipal();
  const docsHref = await docsHrefFor(principal);
  if (cookieStore.get(SKY_THEME_COOKIE)?.value !== SKY_THEME) {
    redirect(docsHref);
  }

  return <SkyHome signedIn={principal.kind === 'user'} docsHref={docsHref} />;
}
