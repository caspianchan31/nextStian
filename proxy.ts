import { NextRequest, NextResponse } from 'next/server';
import { isMarkdownPreferred, rewritePath } from 'fumadocs-core/negotiation';
import { allowedHosts } from '@/lib/auth/network';

const { rewrite: rewriteDocs } = rewritePath('/docs{/*path}', '/llms.mdx/docs{/*path}.md');

export default function proxy(request: NextRequest) {
  const host = (request.headers.get('host') ?? '').toLowerCase().replace(/:\d+$/, '');
  if (!allowedHosts().includes(host)) {
    return new NextResponse('Host is not allowed. Add it to NEXTSTIAN_ALLOWED_HOSTS to serve it.', { status: 403 });
  }
  const { pathname } = request.nextUrl;
  const normalizedPath = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  const target =
    isMarkdownPreferred(request) && !/\.(md|txt)$/.test(normalizedPath) && rewriteDocs(normalizedPath);
  if (target) {
    return NextResponse.rewrite(new URL(target, request.nextUrl), {
      headers: { Vary: 'Accept, Authorization, Cookie' },
    });
  }
  return NextResponse.next();
}

export const config = {
  // Exclude large binary upload routes (/api/admin/import, /api/spaces/[slug]/assets,
  // /api/assets/upload/[token]) so >10 MiB payloads stream directly to the route handlers
  // without Next.js proxy body buffering truncation. Each excluded route enforces
  // assertTrustedRequest (Host/Origin allowlist) and authorization directly.
  matcher: [
    '/((?!api/admin/import(?:/|$)|api/spaces/[^/]+/assets(?:/|$)|api/assets/upload(?:/|$)).*)',
  ],
};
