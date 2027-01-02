'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { importExportHref, isLegacyImportExportLink } from '@/lib/client/import-export-links';
import { CLIENT_SPACE_SLUG_REGEX, useRememberedSpace } from '@/lib/client/spaces';

/** Sends old `/keys#import`-style links to the space settings that now hold import and export. Query forms are redirected on the server. */
export function LegacyImportExportRedirect() {
  const router = useRouter();
  const remembered = useRememberedSpace();
  useEffect(() => {
    if (!isLegacyImportExportLink({ hash: window.location.hash })) return;
    const asked = new URLSearchParams(window.location.search).get('space')?.trim().toLowerCase();
    router.replace(importExportHref(asked && CLIENT_SPACE_SLUG_REGEX.test(asked) ? asked : remembered));
  }, [remembered, router]);
  return null;
}
