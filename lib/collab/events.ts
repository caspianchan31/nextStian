import { eq, inArray } from 'drizzle-orm';
import { sanitizeErrorForLog } from '../auth/guard';
import { canManageSpace, canWriteSpaceWithRole } from '../auth/types';
import { ensureDbReady, schema } from '../db';
import { loadSpacePages, loadSpacePeople, pageAllows } from './access';
import { notify } from './store';

/**
 * Notifications raised by other services after their own commit. They never fail that
 * action, and their dedupe keys make a repeated call harmless.
 */
async function quietly(task: () => Promise<void>): Promise<void> {
  try {
    await task();
  } catch (error) {
    console.error('[collab] notification_failed', sanitizeErrorForLog(error));
  }
}

export function notifyProposalChange(proposalId: string, actor?: { id: string; name: string }): Promise<void> {
  return quietly(async () => {
    const db = await ensureDbReady();
    const [row] = await db
      .select({ proposal: schema.proposals, space: schema.spaces })
      .from(schema.proposals)
      .innerJoin(schema.spaces, eq(schema.proposals.spaceId, schema.spaces.id))
      .where(eq(schema.proposals.id, proposalId))
      .limit(1);
    if (!row) return;
    const { proposal, space } = row;
    const pages = await loadSpacePages(db, space);
    const page = proposal.documentId ? pages.live.get(proposal.documentId) : undefined;
    let people = await loadSpacePeople(db, space.id);
    if (proposal.status === 'pending') {
      people = people.filter(
        (person) =>
          canWriteSpaceWithRole(person.principal, space, 'write', person.memberRole) &&
          (!page || pageAllows(pages, person.principal, person.memberRole, page.id, 'edit')),
      );
    } else {
      const interested = new Set<string>();
      if (proposal.authorKeyId) {
        const [key] = await db
          .select({ userId: schema.apiKeys.userId })
          .from(schema.apiKeys)
          .where(eq(schema.apiKeys.id, proposal.authorKeyId))
          .limit(1);
        if (key) interested.add(key.userId);
      }
      const bundles = await db
        .select({ bundleId: schema.reviewItems.bundleId })
        .from(schema.reviewItems)
        .where(eq(schema.reviewItems.proposalId, proposal.id));
      if (bundles.length > 0) {
        const reviewers = await db
          .select({ userId: schema.reviewReviewers.userId })
          .from(schema.reviewReviewers)
          .where(inArray(schema.reviewReviewers.bundleId, bundles.map((bundle) => bundle.bundleId)));
        for (const reviewer of reviewers) interested.add(reviewer.userId);
      }
      people = people.filter(
        (person) =>
          interested.has(person.principal.userId) &&
          (!page || pageAllows(pages, person.principal, person.memberRole, page.id)),
      );
    }
    await notify(db, {
      userIds: people.map((person) => person.principal.userId).filter((userId) => userId !== actor?.id),
      spaceId: space.id,
      type: 'proposal',
      sourceId: proposal.id,
      actorName: actor?.name ?? proposal.authorName,
      metadata: { status: proposal.status },
      dedupeKey: `proposal:${proposal.id}:${proposal.status}`,
    });
  });
}

export function notifyWebhookFailure(input: {
  spaceId: string;
  webhookId: string;
  /** Set once the retry queue gives up on a delivery. */
  deadLetterId?: string;
}): Promise<void> {
  return quietly(async () => {
    const db = await ensureDbReady();
    const people = await loadSpacePeople(db, input.spaceId);
    const day = new Date().toISOString().slice(0, 10);
    await notify(db, {
      userIds: people
        .filter((person) => canManageSpace(person.principal, person.memberRole))
        .map((person) => person.principal.userId),
      spaceId: input.spaceId,
      type: 'webhook_failure',
      sourceId: input.webhookId,
      actorName: 'system',
      metadata: { final: input.deadLetterId ? '1' : '' },
      dedupeKey: input.deadLetterId ? `webhook-dead:${input.deadLetterId}` : `webhook:${input.webhookId}:${day}`,
    });
  });
}
