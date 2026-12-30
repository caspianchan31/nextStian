import { createHash, timingSafeEqual } from 'node:crypto';
import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { requireAdmin } from '@/lib/auth/principal';
import { renderMetrics } from '@/lib/metrics/exposition';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MIN_TOKEN_LENGTH = 32;
const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();

/** Scraper credential. Disabled unless NEXTSTIAN_METRICS_TOKEN is set to at least 32 characters. */
function hasMetricsToken(headers: Headers): boolean {
  const expected = process.env.NEXTSTIAN_METRICS_TOKEN?.trim() ?? '';
  if (expected.length < MIN_TOKEN_LENGTH) return false;
  const presented = /^Bearer\s+(.+)$/i.exec(headers.get('authorization')?.trim() ?? '')?.[1];
  return Boolean(presented) && timingSafeEqual(digest(presented!), digest(expected));
}

export async function GET(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    if (!hasMetricsToken(request.headers)) await requireAdmin(request);
    return new Response(renderMetrics(), {
      headers: {
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
        'Cache-Control': 'private, no-store',
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
