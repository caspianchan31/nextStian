export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const healthHeaders = {
  'Cache-Control': 'no-store, max-age=0',
  'Content-Type': 'application/json; charset=utf-8',
};

/** Process liveness probe. It deliberately does not touch the database. */
export async function GET() {
  return Response.json(
    { status: 'ok', service: 'nextstian', check: 'live' },
    { status: 200, headers: healthHeaders },
  );
}
