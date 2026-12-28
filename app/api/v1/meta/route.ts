import { createHash } from 'node:crypto';
import { platformContractPayload } from '@/lib/platform/contract';
import { assertTrustedRequest } from '@/lib/auth/network';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  assertTrustedRequest(request.headers);
  const forwardedHost = request.headers.get('x-forwarded-host')?.trim() || request.headers.get('host')?.trim();
  const forwardedProto = request.headers.get('x-forwarded-proto')?.trim().split(',')[0]?.trim();
  const requestUrl = new URL(request.url);
  const origin = forwardedHost
    ? `${forwardedProto === 'http' ? 'http' : 'https'}://${forwardedHost}`
    : requestUrl.origin;
  const payload = platformContractPayload(origin);
  const body = JSON.stringify(payload);
  const etag = `\"${createHash('sha256').update(body).digest('hex').slice(0, 32)}\"`;
  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        'Cache-Control': 'public, max-age=300, must-revalidate',
        Vary: 'Host, X-Forwarded-Host, X-Forwarded-Proto',
      },
    });
  }
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ETag: etag,
      'Cache-Control': 'public, max-age=300, must-revalidate',
      Vary: 'Host, X-Forwarded-Host, X-Forwarded-Proto',
    },
  });
}

