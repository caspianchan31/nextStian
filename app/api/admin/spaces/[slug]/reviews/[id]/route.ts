import { asUser, readBody, str } from '@/lib/auth/guard';
import { DocsError } from '@/lib/errors';
import {
  approveAccessReview,
  cancelAccessReview,
  decideAccessReview,
  getAccessReview,
} from '@/lib/governance/access-review';

type Context = { params: Promise<{ slug: string; id: string }> };

export async function GET(request: Request, context: Context) {
  return asUser(request, async (user) => {
    const { slug, id } = await context.params;
    return { review: await getAccessReview(user, slug, id) };
  });
}

export async function PATCH(request: Request, context: Context) {
  return asUser(request, async (user) => {
    const { slug, id } = await context.params;
    const body = await readBody(request);
    return { review: await decideAccessReview(user, slug, id, body.decisions) };
  });
}

export async function POST(request: Request, context: Context) {
  return asUser(request, async (user) => {
    const { slug, id } = await context.params;
    if (str(await readBody(request), 'action') !== 'approve') {
      throw new DocsError('bad_request', 'Unsupported action; use "approve"');
    }
    return { review: await approveAccessReview(user, slug, id) };
  });
}

export async function DELETE(request: Request, context: Context) {
  return asUser(request, async (user) => {
    const { slug, id } = await context.params;
    return { review: await cancelAccessReview(user, slug, id) };
  });
}
