import { and, eq, isNull } from 'drizzle-orm';
import { assertNoNul } from '../auth/guard';
import { canManageSpace, type PagePermissionSubjectType, type Principal, type SpaceRole } from '../auth/types';
import { schema } from '../db';
import type { AppDbOrTx } from '../db/types';
import { DocsError } from '../errors';
import type { PagePermissionGrant } from './page-permissions';

export interface GrantCandidate {
  subjectType: PagePermissionSubjectType;
  subjectId: string;
  label: string;
}

const subjectKey = (subject: { subjectType: string; subjectId: string }) =>
  `${subject.subjectType}:${subject.subjectId}`;

/** Active members (and site owners) plus unrevoked API keys bound to the space. */
async function loadSpaceSubjects(db: AppDbOrTx, spaceId: string) {
  const person = { id: schema.user.id, name: schema.user.name, email: schema.user.email };
  const [members, owners, keys] = await Promise.all([
    db
      .select(person)
      .from(schema.spaceMembers)
      .innerJoin(schema.user, eq(schema.spaceMembers.userId, schema.user.id))
      .where(and(eq(schema.spaceMembers.spaceId, spaceId), isNull(schema.user.disabledAt))),
    db.select(person).from(schema.user).where(and(eq(schema.user.role, 'owner'), isNull(schema.user.disabledAt))),
    db
      .select({
        id: schema.apiKeys.id,
        name: schema.apiKeys.name,
        userId: schema.apiKeys.userId,
        userName: schema.user.name,
        spaceIds: schema.apiKeys.spaceIds,
      })
      .from(schema.apiKeys)
      .innerJoin(schema.user, eq(schema.apiKeys.userId, schema.user.id))
      .where(and(isNull(schema.apiKeys.revokedAt), isNull(schema.user.disabledAt))),
  ]);
  return {
    users: [...new Map([...members, ...owners].map((row) => [row.id, row])).values()],
    keys: keys.filter((key) => Array.isArray(key.spaceIds) && key.spaceIds.includes(spaceId)),
  };
}

/**
 * Choices for the permission dialog. Like the member and key pages, only space admins see
 * email addresses and other people's keys.
 */
export async function listGrantCandidates(
  db: AppDbOrTx,
  input: {
    principal: Principal;
    spaceId: string;
    memberRole: SpaceRole | null;
    grants: readonly PagePermissionGrant[];
  },
): Promise<GrantCandidate[] | null> {
  const { principal, spaceId, memberRole, grants } = input;
  if (principal.kind !== 'user') return null;
  const spaceAdmin = canManageSpace(principal, memberRole);
  const granted = new Set(grants.map(subjectKey));
  const { users, keys } = await loadSpaceSubjects(db, spaceId);
  const candidates: GrantCandidate[] = [
    ...users.map((row) => ({
      subjectType: 'user' as const,
      subjectId: row.id,
      label: spaceAdmin ? `${row.name} · ${row.email}` : row.name,
    })),
    ...keys
      .filter(
        (key) =>
          spaceAdmin || key.userId === principal.userId || granted.has(`api_key:${key.id}`),
      )
      .map((key) => ({
        subjectType: 'api_key' as const,
        subjectId: key.id,
        label: `${key.name} · ${key.userName}`,
      })),
  ];
  const labelCounts = new Map<string, number>();
  for (const { label } of candidates) labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  return candidates
    .map((candidate) =>
      labelCounts.get(candidate.label) === 1
        ? candidate
        : { ...candidate, label: `${candidate.label}（${candidate.subjectId.slice(-6)}）` },
    )
    .sort((left, right) => left.label.localeCompare(right.label));
}

/**
 * Rejects grants whose subject does not exist or is outside the space. A grant already stored
 * on the page is accepted unchanged, so saving never forces an older one to be dropped.
 */
export async function checkGrantSubjects(
  db: AppDbOrTx,
  spaceId: string,
  grants: readonly unknown[],
  stored: readonly PagePermissionGrant[],
): Promise<PagePermissionGrant[]> {
  const seen = new Set<string>();
  const checked = grants.map((value) => {
    const grant = (value ?? {}) as Partial<PagePermissionGrant>;
    if (grant.subjectType !== 'user' && grant.subjectType !== 'api_key') {
      throw new DocsError('bad_request', 'Invalid page permission subject type');
    }
    const subjectId = typeof grant.subjectId === 'string' ? assertNoNul(grant.subjectId, 'subjectId').trim() : '';
    if (!subjectId) throw new DocsError('bad_request', 'Page permission subject is required');
    const result = { subjectType: grant.subjectType, subjectId, role: grant.role!, expiresAt: grant.expiresAt };
    if (seen.has(subjectKey(result))) {
      throw new DocsError('bad_request', `Duplicate page permission subject "${subjectId}"`);
    }
    seen.add(subjectKey(result));
    return result;
  });

  const unchanged = new Set(stored.map((grant) => `${subjectKey(grant)}:${grant.role}`));
  const added = checked.filter((grant) => !unchanged.has(`${subjectKey(grant)}:${grant.role}`));
  if (added.length === 0) return checked;
  const { users, keys } = await loadSpaceSubjects(db, spaceId);
  const known = new Set([...users.map((row) => `user:${row.id}`), ...keys.map((key) => `api_key:${key.id}`)]);
  const unknown = added.find((grant) => !known.has(subjectKey(grant)));
  if (unknown) {
    throw new DocsError(
      'bad_request',
      `"${unknown.subjectId}" is not a member or an active API key of this space`,
    );
  }
  return checked;
}
