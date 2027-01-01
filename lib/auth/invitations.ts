import { createHash, randomBytes } from 'node:crypto';
import { hashPassword } from 'better-auth/crypto';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import { DEFAULT_SPACE_ID, ensureDbReady, schema, type AppDbOrTx } from '@/lib/db';
import type { InvitationRow } from '@/lib/db/schema';
import { recordAuditEventSafe } from '@/lib/audit/service';
import { DocsError } from '../errors';
import { normalizeEmail, normalizeUserName, validatePassword } from './setup';
import {
  createUserPrincipal,
  isAdminRole,
  isOwnerRole,
  type UserPrincipal,
  type UserRole,
} from './types';

export type InvitationStatus = 'pending' | 'accepted' | 'revoked' | 'expired';
export type InvitableRole = 'admin' | 'member';
export type InvitableSpaceRole = 'viewer' | 'editor';
export type InvitedMainRole = InvitableSpaceRole | 'admin';

export interface PublicInvitation {
  id: string;
  email: string | null;
  role: UserRole;
  spaceRole: InvitedMainRole;
  createdBy: string;
  createdByName?: string;
  expiresAt: string;
  acceptedBy: string | null;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  status: InvitationStatus;
}

export interface InvitationInspection {
  valid: boolean;
  reason?: 'not_found' | 'revoked' | 'expired' | 'accepted';
  email?: string | null;
  role?: UserRole;
  spaceRole?: InvitedMainRole;
  expiresAt?: string;
}

const DEFAULT_EXPIRES_DAYS = 7;
const MAX_EXPIRES_DAYS = 30;

export function invitationTokenDigest(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function canCreatorIssueRole(creatorRole: UserRole | null | undefined, inviteRole: UserRole): boolean {
  if (inviteRole === 'admin') return creatorRole === 'owner';
  if (inviteRole === 'member') return creatorRole === 'owner' || creatorRole === 'admin';
  return false;
}

/**
 * Atomically revokes all pending (unaccepted, unrevoked) invitations issued by `userId`.
 * Intended to be called inside the same transaction when demoting, disabling, or removing a user.
 */
export async function revokePendingInvitationsByCreatorTx(
  tx: AppDbOrTx,
  userId: string,
  now = new Date(),
): Promise<number> {
  const revoked = await tx
    .update(schema.invitations)
    .set({ revokedAt: now })
    .where(
      and(
        eq(schema.invitations.createdBy, userId),
        isNull(schema.invitations.acceptedAt),
        isNull(schema.invitations.revokedAt),
      ),
    )
    .returning({ id: schema.invitations.id });
  return revoked.length;
}

function invitationStatus(row: InvitationRow, now = Date.now()): InvitationStatus {
  if (row.acceptedAt) return 'accepted';
  if (row.revokedAt) return 'revoked';
  if (row.expiresAt.getTime() <= now) return 'expired';
  return 'pending';
}

/** Member invitations issued before `space_role` existed carry null and keep their editor grant. */
function invitedMainRole(invitation: Pick<InvitationRow, 'role' | 'spaceRole'>): InvitedMainRole {
  return invitation.role === 'admin' ? 'admin' : (invitation.spaceRole ?? 'editor');
}

function toPublicInvitation(row: InvitationRow, createdByName?: string): PublicInvitation {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    spaceRole: invitedMainRole(row),
    createdBy: row.createdBy,
    createdByName,
    expiresAt: row.expiresAt.toISOString(),
    acceptedBy: row.acceptedBy ?? null,
    acceptedAt: row.acceptedAt ? row.acceptedAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    status: invitationStatus(row),
  };
}

function assertCanManageInvitations(actor: UserPrincipal): void {
  if (!isAdminRole(actor.role)) {
    throw new DocsError('forbidden', 'Only owners and administrators can manage invitations');
  }
}

export interface CreateInvitationInput {
  email?: string | null;
  role?: string;
  spaceRole?: string;
  expiresInDays?: number;
}

export async function createInvitation(
  actor: UserPrincipal,
  input: CreateInvitationInput = {},
): Promise<{ token: string; invitePath: string; invitation: PublicInvitation }> {
  assertCanManageInvitations(actor);

  const requestedRole = input.role ?? 'member';
  if (requestedRole === 'owner') {
    throw new DocsError('forbidden', 'Invitations cannot grant the owner role');
  }
  if (requestedRole !== 'admin' && requestedRole !== 'member') {
    throw new DocsError('bad_request', 'Invitation role must be "admin" or "member"');
  }
  if (requestedRole === 'admin' && !isOwnerRole(actor.role)) {
    throw new DocsError('forbidden', 'Only the site owner can issue admin invitations');
  }
  const role: InvitableRole = requestedRole;

  if (input.spaceRole !== undefined && role === 'admin') {
    throw new DocsError('bad_request', '"spaceRole" only applies to member invitations');
  }
  const requestedSpaceRole = input.spaceRole ?? 'viewer';
  if (requestedSpaceRole !== 'viewer' && requestedSpaceRole !== 'editor') {
    throw new DocsError('bad_request', 'Invitation spaceRole must be "viewer" or "editor"');
  }
  const spaceRole: InvitableSpaceRole | null = role === 'admin' ? null : requestedSpaceRole;

  let email: string | null = null;
  if (typeof input.email === 'string') {
    if (input.email.includes('\0')) {
      throw new DocsError('bad_request', 'Please provide a valid email address');
    }
    if (input.email.trim() !== '') {
      email = normalizeEmail(input.email);
    }
  }

  const expiresInDays = input.expiresInDays ?? DEFAULT_EXPIRES_DAYS;
  if (!Number.isFinite(expiresInDays) || expiresInDays <= 0 || expiresInDays > MAX_EXPIRES_DAYS) {
    throw new DocsError('bad_request', `Invitation expiry must be between 1 and ${MAX_EXPIRES_DAYS} days`);
  }

  const token = `inv_${randomBytes(32).toString('base64url')}`;
  const hash = invitationTokenDigest(token);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + expiresInDays * 24 * 60 * 60 * 1000);
  const id = `inv_${randomBytes(8).toString('hex')}`;

  const db = await ensureDbReady();
  const [inserted] = await db
    .insert(schema.invitations)
    .values({
      id,
      email,
      role,
      spaceRole,
      tokenHash: hash,
      createdBy: actor.userId,
      expiresAt,
      createdAt: now,
    })
    .returning();

  return {
    token,
    invitePath: `/invite/${token}`,
    invitation: toPublicInvitation(inserted, actor.name),
  };
}

export async function listInvitations(actor: UserPrincipal): Promise<PublicInvitation[]> {
  assertCanManageInvitations(actor);
  const db = await ensureDbReady();
  const rows = await db
    .select({
      invitation: schema.invitations,
      creatorName: schema.user.name,
    })
    .from(schema.invitations)
    .leftJoin(schema.user, eq(schema.invitations.createdBy, schema.user.id))
    .orderBy(desc(schema.invitations.createdAt));

  return rows.map((row) => toPublicInvitation(row.invitation, row.creatorName ?? undefined));
}

export async function revokeInvitation(actor: UserPrincipal, id: string): Promise<PublicInvitation> {
  assertCanManageInvitations(actor);
  const db = await ensureDbReady();

  const existing = await db
    .select({
      invitation: schema.invitations,
      creatorName: schema.user.name,
    })
    .from(schema.invitations)
    .leftJoin(schema.user, eq(schema.invitations.createdBy, schema.user.id))
    .where(eq(schema.invitations.id, id))
    .limit(1);

  const found = existing[0];
  if (!found) {
    throw new DocsError('not_found', 'Invitation not found');
  }
  if (found.invitation.acceptedAt) {
    throw new DocsError('bad_request', 'Cannot revoke an invitation that has already been accepted');
  }

  const revokedAt = found.invitation.revokedAt ?? new Date();
  const [updated] = await db
    .update(schema.invitations)
    .set({ revokedAt })
    .where(eq(schema.invitations.id, id))
    .returning();

  return toPublicInvitation(updated, found.creatorName ?? undefined);
}

export async function inspectInvitation(token: string): Promise<InvitationInspection> {
  if (typeof token !== 'string' || token.includes('\0')) {
    return { valid: false, reason: 'not_found' };
  }
  const trimmed = token.trim();
  if (!trimmed || trimmed.length > 200) {
    return { valid: false, reason: 'not_found' };
  }

  const db = await ensureDbReady();
  const hash = invitationTokenDigest(trimmed);
  const rows = await db
    .select({
      invitation: schema.invitations,
      creatorRole: schema.user.role,
      creatorDisabledAt: schema.user.disabledAt,
    })
    .from(schema.invitations)
    .leftJoin(schema.user, eq(schema.invitations.createdBy, schema.user.id))
    .where(eq(schema.invitations.tokenHash, hash))
    .limit(1);

  const row = rows[0];
  if (!row) return { valid: false, reason: 'not_found' };
  const inv = row.invitation;
  if (inv.revokedAt) return { valid: false, reason: 'revoked' };
  if (inv.acceptedAt) return { valid: false, reason: 'accepted' };
  if (inv.expiresAt.getTime() <= Date.now()) return { valid: false, reason: 'expired' };
  if (row.creatorDisabledAt !== null || !canCreatorIssueRole(row.creatorRole, inv.role)) {
    return { valid: false, reason: 'revoked' };
  }

  return {
    valid: true,
    email: inv.email,
    role: inv.role,
    spaceRole: invitedMainRole(inv),
    expiresAt: inv.expiresAt.toISOString(),
  };
}

export interface AcceptInvitationInput {
  token: string;
  email: string;
  name: string;
  password: string;
}

export async function acceptInvitation(input: AcceptInvitationInput): Promise<UserPrincipal> {
  if (typeof input.token !== 'string' || input.token.includes('\0')) {
    throw new DocsError('bad_request', 'Invitation token is invalid');
  }
  const trimmedToken = input.token.trim();
  if (!trimmedToken || trimmedToken.length > 200) {
    throw new DocsError('not_found', 'Invitation link is invalid');
  }

  const email = normalizeEmail(input.email);
  const name = normalizeUserName(input.name);
  const password = validatePassword(input.password);
  const hash = invitationTokenDigest(trimmedToken);
  const passwordHash = await hashPassword(password);

  const db = await ensureDbReady();
  const now = new Date();
  const userId = `usr_${randomBytes(12).toString('hex')}`;
  const accountId = `acc_${randomBytes(12).toString('hex')}`;

  const { createdRole, joinedMain } = await db.transaction(async (tx) => {
    const [inv] = await tx
      .select()
      .from(schema.invitations)
      .where(eq(schema.invitations.tokenHash, hash))
      .limit(1);

    if (!inv) throw new DocsError('not_found', 'Invitation link is invalid');
    if (inv.revokedAt) throw new DocsError('forbidden', 'Invitation has been revoked');
    if (inv.acceptedAt) throw new DocsError('forbidden', 'Invitation has already been used');
    if (inv.expiresAt.getTime() <= now.getTime()) throw new DocsError('forbidden', 'Invitation has expired');
    if (inv.email && inv.email.toLowerCase() !== email) {
      throw new DocsError('forbidden', 'This invitation is bound to a different email address');
    }

    // Re-verify issuer's live status and role inside the transaction to prevent
    // demoted or disabled users from minting privileged accounts via stale invites.
    const [creator] = await tx
      .select({
        id: schema.user.id,
        role: schema.user.role,
        disabledAt: schema.user.disabledAt,
      })
      .from(schema.user)
      .where(eq(schema.user.id, inv.createdBy))
      .limit(1);

    if (!creator || creator.disabledAt !== null) {
      throw new DocsError('forbidden', 'Invitation issuer is no longer active');
    }
    if (!canCreatorIssueRole(creator.role, inv.role)) {
      throw new DocsError(
        'forbidden',
        'Invitation issuer no longer has permission to grant this role',
      );
    }

    const existingUser = await tx
      .select({ id: schema.user.id })
      .from(schema.user)
      .where(eq(schema.user.email, email))
      .limit(1);
    if (existingUser.length > 0) {
      throw new DocsError('already_exists', 'An account with this email already exists');
    }

    const assignedRole: UserRole = inv.role === 'admin' ? 'admin' : 'member';
    // Only mark emailVerified=true when the invitation was explicitly bound to this email.
    // Open (email-unbound) invitations stay emailVerified=false to prevent unverified OAuth hijacking.
    const emailVerified = inv.email !== null;

    await tx.insert(schema.user).values({
      id: userId,
      name,
      email,
      emailVerified,
      role: assignedRole,
      createdAt: now,
      updatedAt: now,
    });

    await tx.insert(schema.account).values({
      id: accountId,
      accountId: userId,
      providerId: 'credential',
      userId,
      password: passwordHash,
      createdAt: now,
      updatedAt: now,
    });

    // Atomically mark invitation consumed only if still pending and unexpired.
    // Any concurrent race sees 0 updated rows and rolls back the entire transaction.
    const consumed = await tx
      .update(schema.invitations)
      .set({ acceptedAt: now, acceptedBy: userId })
      .where(
        and(
          eq(schema.invitations.id, inv.id),
          isNull(schema.invitations.acceptedAt),
          isNull(schema.invitations.revokedAt),
          gt(schema.invitations.expiresAt, now),
        ),
      )
      .returning({ id: schema.invitations.id });

    if (consumed.length === 0) {
      throw new DocsError('forbidden', 'Invitation has already been used or expired');
    }

    // Automatically grant access to the default `main` space only; never auto-join private spaces.
    const [joined] = await tx
      .insert(schema.spaceMemberGrants)
      .values({
        spaceId: DEFAULT_SPACE_ID,
        userId,
        role: invitedMainRole(inv),
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: [schema.spaceMemberGrants.spaceId, schema.spaceMemberGrants.userId] })
      .returning({ role: schema.spaceMemberGrants.role });

    return { createdRole: assignedRole, joinedMain: joined ? { role: joined.role, invitedBy: creator.id } : null };
  });

  if (joinedMain) {
    await recordAuditEventSafe(db, {
      spaceId: DEFAULT_SPACE_ID,
      actorType: 'user',
      actorId: userId,
      actorName: name,
      eventType: 'member.added',
      targetType: 'user',
      targetId: userId,
      metadata: { role: joinedMain.role, expiresAt: null, via: 'invitation', invitedBy: joinedMain.invitedBy },
    });
  }

  return createUserPrincipal({
    id: userId,
    email,
    name,
    role: createdRole,
  });
}
