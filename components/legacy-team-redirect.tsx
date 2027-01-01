'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { isLegacyTeamLink, TEAM_HREF } from '@/lib/client/team-links';

/** Sends old `/keys#members`-style links to the team page. Query forms are redirected on the server. */
export function LegacyTeamRedirect() {
  const router = useRouter();
  useEffect(() => {
    if (isLegacyTeamLink({ hash: window.location.hash })) router.replace(TEAM_HREF);
  }, [router]);
  return null;
}
