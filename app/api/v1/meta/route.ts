import { createHash } from 'node:crypto';
import { platformContractPayload } from '@/lib/platform/contract';

export const dynamic = 'force-static';

export async function GET(request: Request) {
  const origin = new URL(request.url).origin;
  const payload = platformContractPayload(origin);
  const body = JSON.stringify(payload);
  const etag = `\"${createHash('sha256').update(body).digest('hex').slice(0, 32)}\"`;
  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, {
      status: 304,
      headers: { ETag: etag, 'Cache-Control': 'public, max-age=300, must-revalidate' },
    });
  }
  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ETag: etag,
      'Cache-Control': 'public, max-age=300, must-revalidate',
    },
  });
}

