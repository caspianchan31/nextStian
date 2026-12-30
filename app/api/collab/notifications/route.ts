import { listInbox, updateInbox } from '@/lib/collab/inbox';
import { collabRoute } from '@/lib/collab/route';

export const dynamic = 'force-dynamic';

export const GET = (request: Request) => collabRoute(request, (principal) => listInbox(principal));

export const POST = (request: Request) =>
  collabRoute(request, async (principal, body) => updateInbox(principal, await body()));
