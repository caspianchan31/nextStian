import { asAdmin, int, readBody, str } from '@/lib/auth/guard';
import { webAdmin } from '@/lib/docs/principal';
import { listDeleted, readDoc, replaceDoc, summaries } from '@/lib/docs/service';

export async function GET(request: Request) {
  const path = new URL(request.url).searchParams.get('path');
  return asAdmin(request, async () =>
    path ? readDoc(webAdmin, path) : { docs: await summaries(webAdmin), deleted: await listDeleted(webAdmin) },
  );
}

export async function PUT(request: Request) {
  return asAdmin(request, async () => {
    const body = await readBody(request);
    return replaceDoc(webAdmin, {
      path: str(body, 'path'),
      content: str(body, 'content'),
      expectedVersion: int(body, 'expectedVersion'),
      summary: 'Web 在线编辑保存',
    });
  });
}
