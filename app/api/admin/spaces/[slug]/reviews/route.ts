import { asUser } from '@/lib/auth/guard';
import { listAccessReviews, startAccessReview } from '@/lib/governance/access-review';

type Context = { params: Promise<{ slug: string }> };

export async function GET(request: Request, context: Context) {
  return asUser(request, async (user) => ({ reviews: await listAccessReviews(user, (await context.params).slug) }));
}

export async function POST(request: Request, context: Context) {
  return asUser(request, async (user) => ({ review: await startAccessReview(user, (await context.params).slug) }));
}
