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
  // Exclude /api/admin/import so >10 MiB ZIP uploads stream directly to the route handler,
  // which enforces assertTrustedRequest (Host/Origin allowlist) and requireAdmin directly.
  matcher: ['/((?!api/admin/import(?:/|$)).*)'],
};
