import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { SkyHome } from '@/components/sky/home';
import { resolvePrincipal } from '@/lib/auth/principal';
import { SKY_THEME, SKY_THEME_COOKIE } from '@/lib/client/theme';
import { DEFAULT_SPACE_SLUG } from '@/lib/docs/paths';

export default async function Page() {
  const cookieStore = await cookies();
  if (cookieStore.get(SKY_THEME_COOKIE)?.value !== SKY_THEME) {
    redirect(`/docs/${DEFAULT_SPACE_SLUG}`);
  }

  const principal = await resolvePrincipal();
  return <SkyHome signedIn={principal.kind === 'user'} />;
}
