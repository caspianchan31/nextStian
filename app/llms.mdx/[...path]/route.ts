import { docsLlms } from '@/lib/docs/source';

export const dynamic = 'force-dynamic';

export async function GET(_request: Request, { params }: RouteContext<'/llms.mdx/[...path]'>) {
  const { path } = await params;
  const response = await docsLlms.serve(`/${path.join('/')}`);
  if (!response) return new Response('Not found', { status: 404 });
  response.headers.set('Vary', 'Accept');
  return response;
}
