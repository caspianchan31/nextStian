import { docsLlms } from '@/lib/docs/source';

export const dynamic = 'force-dynamic';

export async function GET() {
  return (await docsLlms.serve('/llms-full.txt'))!;
}
