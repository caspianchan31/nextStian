import { getSource, searchServer } from '@/lib/docs/source';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  return searchServer(await getSource()).GET(request);
}
