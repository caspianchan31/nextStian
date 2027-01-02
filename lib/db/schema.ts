import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type {
  ActorType,
  ApiKeyWriteMode,
  ProposalAction,
  ProposalStatus,
  Scope,
  SpaceRole,
  SpaceVisibility,
  PageAccessMode,
  PagePermissionSubjectType,
  PageRole,
  UserRole,
  WebhookEvent,
  GrantSource,
  AccessReviewStatus,
  AccessReviewItemKind,
} from '../auth/types';

// ---------------------------------------------------------------------------
// Better Auth core tables (aligned with better-auth@1.7.x + drizzleAdapter)
// ---------------------------------------------------------------------------

export const user = pgTable('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  role: text('role').$type<UserRole>().notNull().default('member'),
  disabledAt: timestamp('disabled_at', { withTimezone: true }),
  oidcGroups: jsonb('oidc_groups').$type<string[]>().notNull().default([]),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const session = pgTable(
  'session',
  {
    id: text('id').primaryKey(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    token: text('token').notNull().unique(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
  },
  (table) => [index('session_user_id_idx').on(table.userId)],
);

export const account = pgTable(
  'account',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }),
    scope: text('scope'),
    password: text('password'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('account_user_id_idx').on(table.userId)],
);

export const verification = pgTable(
  'verification',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('verification_identifier_idx').on(table.identifier)],
);

// ---------------------------------------------------------------------------
// NextStian domain tables (space_id reserved across all content tables)
// ---------------------------------------------------------------------------

export const spaces = pgTable('spaces', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  visibility: text('visibility').$type<SpaceVisibility>().notNull().default('private'),
  allowMcpWrite: boolean('allow_mcp_write').notNull().default(true),
  blockEditor: boolean('block_editor').notNull().default(true),
  createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
  version: integer('version').notNull().default(1),
  seededAt: timestamp('seeded_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

const spaceMemberColumns = () => ({
  spaceId: text('space_id')
    .notNull()
    .references(() => spaces.id, { onDelete: 'cascade' }),
  userId: text('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  role: text('role').$type<SpaceRole>().notNull().default('viewer'),
  source: text('source').$type<GrantSource>().notNull().default('manual'),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Unexpired memberships: an auto-updatable database view over `space_member_grants` (0016).
 * Every permission check reads this, so an expired grant stops working without any job running.
 */
export const spaceMembers = pgTable('space_members', spaceMemberColumns());

/** Every membership row, expired ones included. For management screens and grant maintenance. */
export const spaceMemberGrants = pgTable('space_member_grants', spaceMemberColumns(), (table) => [
  primaryKey({ columns: [table.spaceId, table.userId] }),
  index('space_members_user_idx').on(table.userId),
]);

/** Memberships managed by the OIDC group synchronizer. Manual grants are kept separate. */
export const oidcGroupMemberships = pgTable(
  'oidc_group_memberships',
  {
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    groupName: text('group_name').notNull(),
    role: text('role').$type<SpaceRole>().notNull(),
    createdMember: boolean('created_member').notNull().default(false),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.spaceId, table.groupName] }),
    index('oidc_group_memberships_user_idx').on(table.userId),
  ],
);

export const documents = pgTable(
  'documents',
  {
    id: text('id').primaryKey(),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    parentId: text('parent_id').references((): AnyPgColumn => documents.id, { onDelete: 'set null' }),
    path: text('path').notNull(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    accessMode: text('access_mode').$type<PageAccessMode>().notNull().default('inherit'),
    content: text('content').notNull(),
    frontmatter: jsonb('frontmatter').$type<Record<string, unknown>>().notNull().default({}),
    contentHash: text('content_hash').notNull(),
    version: integer('version').notNull().default(1),
    updatedByType: text('updated_by_type').$type<ActorType>().notNull().default('system'),
    updatedById: text('updated_by_id'),
    updatedByName: text('updated_by_name').notNull().default('system'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('documents_space_lower_path_live_uidx')
      .on(table.spaceId, sql`lower(${table.path})`)
      .where(sql`${table.deletedAt} IS NULL`),
    uniqueIndex('documents_space_lower_stem_live_uidx')
      .on(table.spaceId, sql`lower(regexp_replace(${table.path}, '\\.(mdx|md)$', '', 'i'))`)
      .where(sql`${table.deletedAt} IS NULL`),
    index('documents_space_deleted_idx').on(table.spaceId, table.deletedAt),
    index('documents_space_parent_idx').on(table.spaceId, table.parentId),
    index('documents_space_updated_idx').on(table.spaceId, table.updatedAt),
  ],
);

/** Page-level grants. A missing row means the page follows its space role. */
const documentPermissionColumns = () => ({
  spaceId: text('space_id')
    .notNull()
    .references(() => spaces.id, { onDelete: 'cascade' }),
  documentId: text('document_id')
    .notNull()
    .references(() => documents.id, { onDelete: 'cascade' }),
  subjectType: text('subject_type').$type<PagePermissionSubjectType>().notNull(),
  subjectId: text('subject_id').notNull(),
  role: text('role').$type<PageRole>().notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Unexpired page grants: a view over `document_permission_grants`, like `spaceMembers`. */
export const documentPermissions = pgTable('document_permissions', documentPermissionColumns());

export const documentPermissionGrants = pgTable('document_permission_grants', documentPermissionColumns(), (table) => [
  primaryKey({ columns: [table.spaceId, table.documentId, table.subjectType, table.subjectId] }),
  index('document_permissions_document_idx').on(table.spaceId, table.documentId),
  index('document_permissions_subject_idx').on(table.subjectType, table.subjectId),
]);

/**
 * Old page URLs that keep pointing at a page after its path changed. Only the target page ID is
 * stored, so chains stay current and every visit is authorized against the target page.
 */
export const documentRedirects = pgTable(
  'document_redirects',
  {
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    fromSlug: text('from_slug').notNull(),
    documentId: text('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.spaceId, table.fromSlug] }),
    index('document_redirects_document_idx').on(table.documentId),
  ],
);

export const revisions = pgTable(
  'revisions',
  {
    id: text('id').primaryKey(),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    documentId: text('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    path: text('path').notNull(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    content: text('content').notNull(),
    frontmatter: jsonb('frontmatter').$type<Record<string, unknown>>().notNull().default({}),
    contentHash: text('content_hash').notNull(),
    version: integer('version').notNull(),
    action: text('action').notNull(),
    summary: text('summary').notNull().default(''),
    actorType: text('actor_type').$type<ActorType>().notNull(),
    actorId: text('actor_id'),
    actorName: text('actor_name').notNull(),
    restoredFrom: text('restored_from'),
    /** Written by a block editor save, which the rollback command undoes. Audit events expire. */
    blockSaved: boolean('block_saved').notNull().default(false),
    /**
     * User IDs who changed the content of a realtime room save; the actor is the one it was saved
     * as. Empty for every other write, whose only author is the actor.
     */
    participants: jsonb('participants').$type<string[]>().notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('revisions_space_doc_version_uidx').on(table.spaceId, table.documentId, table.version),
    index('revisions_space_created_idx').on(table.spaceId, table.createdAt),
  ],
);

export const folderMeta = pgTable(
  'folder_meta',
  {
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    folder: text('folder').notNull(),
    meta: jsonb('meta').$type<Record<string, unknown>>().notNull(),
    version: integer('version').notNull().default(1),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.spaceId, table.folder] })],
);

export const apiKeys = pgTable(
  'api_keys',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    keyPrefix: text('key_prefix').notNull(),
    keyHash: text('key_hash').notNull().unique(),
    secretCiphertext: text('secret_ciphertext'),
    scopes: jsonb('scopes').$type<Scope[]>().notNull(),
    pathPrefixes: jsonb('path_prefixes').$type<string[]>().notNull(),
    spaceIds: jsonb('space_ids').$type<string[]>().notNull().default(['space_main']),
    writeMode: text('write_mode').$type<ApiKeyWriteMode>().notNull().default('direct'),
    /** Null never expires, which is what every key issued before expiry existed keeps. */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    rotatedAt: timestamp('rotated_at', { withTimezone: true }),
  },
  (table) => [index('api_keys_user_id_idx').on(table.userId)],
);

/** OAuth 2.1 public clients used by MCP and other API integrations. */
export const oauthClients = pgTable(
  'oauth_clients',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    redirectUris: jsonb('redirect_uris').$type<string[]>().notNull(),
    allowedScopes: jsonb('allowed_scopes').$type<string[]>().notNull(),
    clientSecretHash: text('client_secret_hash'),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (table) => [index('oauth_clients_created_by_idx').on(table.createdBy)],
);

export const oauthAuthorizationCodes = pgTable(
  'oauth_authorization_codes',
  {
    id: text('id').primaryKey(),
    codeHash: text('code_hash').notNull().unique(),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClients.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    redirectUri: text('redirect_uri').notNull(),
    scopes: jsonb('scopes').$type<string[]>().notNull(),
    spaceIds: jsonb('space_ids').$type<string[]>().notNull(),
    pathPrefixes: jsonb('path_prefixes').$type<string[]>().notNull(),
    writeMode: text('write_mode').$type<ApiKeyWriteMode>().notNull().default('direct'),
    codeChallenge: text('code_challenge').notNull(),
    requestedScopes: jsonb('requested_scopes').$type<string[]>(),
    requestedPathPrefixes: jsonb('requested_path_prefixes').$type<string[]>(),
    requestedWriteMode: text('requested_write_mode').$type<ApiKeyWriteMode>(),
    grantExpiresAt: timestamp('grant_expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
  },
  (table) => [index('oauth_codes_expires_idx').on(table.expiresAt)],
);

/**
 * One row per OAuth token family: what the user granted the app and what the app asked for.
 * `id` is the token family id. Tokens in the family follow the current row.
 */
export const oauthGrants = pgTable(
  'oauth_grants',
  {
    id: text('id').primaryKey(),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClients.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    requestedScopes: jsonb('requested_scopes').$type<string[]>().notNull(),
    requestedPathPrefixes: jsonb('requested_path_prefixes').$type<string[]>().notNull().default([]),
    requestedWriteMode: text('requested_write_mode').$type<ApiKeyWriteMode>().notNull().default('direct'),
    scopes: jsonb('scopes').$type<string[]>().notNull(),
    spaceIds: jsonb('space_ids').$type<string[]>().notNull(),
    pathPrefixes: jsonb('path_prefixes').$type<string[]>().notNull(),
    writeMode: text('write_mode').$type<ApiKeyWriteMode>().notNull().default('direct'),
    /** `null` for grants made before choices existed: refresh keeps sliding until the user edits it. */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (table) => [index('oauth_grants_user_idx').on(table.userId), index('oauth_grants_client_idx').on(table.clientId)],
);

/**
 * Pairing-code requests (RFC 8628). Only hashes of the device code and the user code are kept.
 * The user's choices are written on approval; redeeming creates the grant and its access token.
 */
export const oauthDeviceCodes = pgTable(
  'oauth_device_codes',
  {
    id: text('id').primaryKey(),
    deviceCodeHash: text('device_code_hash').notNull().unique(),
    userCodeHash: text('user_code_hash').notNull().unique(),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClients.id, { onDelete: 'cascade' }),
    requestedScopes: jsonb('requested_scopes').$type<string[]>().notNull(),
    requestedPathPrefixes: jsonb('requested_path_prefixes').$type<string[]>().notNull().default([]),
    requestedWriteMode: text('requested_write_mode').$type<ApiKeyWriteMode>().notNull().default('direct'),
    /** `pending`, `approved`, `denied` or `redeemed`. */
    status: text('status').notNull().default('pending'),
    userId: text('user_id').references(() => user.id, { onDelete: 'cascade' }),
    scopes: jsonb('scopes').$type<string[]>(),
    spaceIds: jsonb('space_ids').$type<string[]>(),
    pathPrefixes: jsonb('path_prefixes').$type<string[]>(),
    writeMode: text('write_mode').$type<ApiKeyWriteMode>(),
    grantExpiresAt: timestamp('grant_expires_at', { withTimezone: true }),
    requestIp: text('request_ip'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    lastPolledAt: timestamp('last_polled_at', { withTimezone: true }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
  },
  (table) => [index('oauth_device_codes_expires_idx').on(table.expiresAt), index('oauth_device_codes_client_idx').on(table.clientId)],
);

export const oauthAccessTokens = pgTable(
  'oauth_access_tokens',
  {
    id: text('id').primaryKey(),
    tokenHash: text('token_hash').notNull().unique(),
    tokenPrefix: text('token_prefix').notNull(),
    familyId: text('family_id').notNull(),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClients.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    scopes: jsonb('scopes').$type<string[]>().notNull(),
    spaceIds: jsonb('space_ids').$type<string[]>().notNull(),
    pathPrefixes: jsonb('path_prefixes').$type<string[]>().notNull(),
    writeMode: text('write_mode').$type<ApiKeyWriteMode>().notNull().default('direct'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (table) => [index('oauth_access_tokens_user_idx').on(table.userId)],
);

export const oauthRefreshTokens = pgTable(
  'oauth_refresh_tokens',
  {
    id: text('id').primaryKey(),
    tokenHash: text('token_hash').notNull().unique(),
    familyId: text('family_id').notNull(),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClients.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    scopes: jsonb('scopes').$type<string[]>().notNull(),
    spaceIds: jsonb('space_ids').$type<string[]>().notNull(),
    pathPrefixes: jsonb('path_prefixes').$type<string[]>().notNull(),
    writeMode: text('write_mode').$type<ApiKeyWriteMode>().notNull().default('direct'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (table) => [index('oauth_refresh_tokens_family_idx').on(table.familyId)],
);

export const invitations = pgTable(
  'invitations',
  {
    id: text('id').primaryKey(),
    email: text('email'),
    role: text('role').$type<UserRole>().notNull().default('member'),
    spaceRole: text('space_role').$type<'viewer' | 'editor'>(),
    tokenHash: text('token_hash').notNull().unique(),
    createdBy: text('created_by')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    acceptedBy: text('accepted_by').references(() => user.id, { onDelete: 'set null' }),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('invitations_created_by_idx').on(table.createdBy)],
);

export const spaceStats = pgTable('space_stats', {
  spaceId: text('space_id')
    .primaryKey()
    .references(() => spaces.id, { onDelete: 'cascade' }),
  version: integer('version').notNull().default(1),
  docCount: integer('doc_count').notNull().default(0),
  revisionCount: integer('revision_count').notNull().default(0),
  mcpCallCount: integer('mcp_call_count').notNull().default(0),
  contentSignature: text('content_signature').notNull().default(''),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const proposals = pgTable(
  'proposals',
  {
    id: text('id').primaryKey(),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    documentId: text('document_id').references(() => documents.id, { onDelete: 'set null' }),
    path: text('path').notNull(),
    title: text('title').notNull().default(''),
    targetHeading: text('target_heading'),
    action: text('action').$type<ProposalAction>().notNull(),
    baseVersion: integer('base_version'),
    proposedContent: text('proposed_content').notNull(),
    summary: text('summary').notNull().default(''),
    status: text('status').$type<ProposalStatus>().notNull().default('pending'),
    authorKeyId: text('author_key_id').references(() => apiKeys.id, { onDelete: 'set null' }),
    authorName: text('author_name').notNull(),
    reviewerId: text('reviewer_id').references(() => user.id, { onDelete: 'set null' }),
    reviewerName: text('reviewer_name'),
    reviewNote: text('review_note'),
    mergedVersion: integer('merged_version'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  },
  (table) => [
    index('proposals_space_status_created_idx').on(table.spaceId, table.status, table.createdAt),
    index('proposals_document_idx').on(table.documentId),
    index('proposals_author_key_idx').on(table.authorKeyId),
  ],
);

export const assets = pgTable(
  'assets',
  {
    id: text('id').primaryKey(),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    documentId: text('document_id').references(() => documents.id, { onDelete: 'set null' }),
    filename: text('filename').notNull(),
    mimeType: text('mime_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    sha256: text('sha256').notNull(),
    storageKey: text('storage_key').notNull(),
    uploadedByType: text('uploaded_by_type').$type<ActorType>().notNull(),
    uploadedById: text('uploaded_by_id'),
    uploadedByName: text('uploaded_by_name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    deletedByName: text('deleted_by_name'),
    /**
     * Set while the asset waits for a proposal review: only this uploader and the reviewers may
     * see it. `key:<api key id>` or `oauth:<grant family id>`. Cleared when a proposal is approved.
     */
    pendingOwner: text('pending_owner'),
    /**
     * Set when the page the asset belonged to, or the pending proposal that used it, was deleted
     * permanently. From then on only space owners and admins may see or manage the asset.
     */
    pagePurgedAt: timestamp('page_purged_at', { withTimezone: true }),
  },
  (table) => [
    index('assets_space_created_idx').on(table.spaceId, table.createdAt),
    index('assets_space_sha256_idx').on(table.spaceId, table.sha256),
    index('assets_space_document_idx').on(table.spaceId, table.documentId),
    index('assets_deleted_at_idx').on(table.deletedAt),
    index('assets_pending_owner_idx').on(table.pendingOwner),
  ],
);

/** Pending assets a proposal's content uses, linked when the proposal is submitted. */
export const proposalAssets = pgTable(
  'proposal_assets',
  {
    proposalId: text('proposal_id')
      .notNull()
      .references(() => proposals.id, { onDelete: 'cascade' }),
    assetId: text('asset_id')
      .notNull()
      .references(() => assets.id, { onDelete: 'cascade' }),
  },
  (table) => [
    primaryKey({ columns: [table.proposalId, table.assetId] }),
    index('proposal_assets_asset_idx').on(table.assetId),
  ],
);

/** Stored objects waiting to be removed. Not tied to a space, so the rows outlive a deleted space. */
export const assetPurges = pgTable(
  'asset_purges',
  {
    storageKey: text('storage_key').primaryKey(),
    purgeAfter: timestamp('purge_after', { withTimezone: true }).notNull(),
    attempts: integer('attempts').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('asset_purges_purge_after_idx').on(table.purgeAfter),
  ],
);

export const assetUploadTokens = pgTable(
  'asset_upload_tokens',
  {
    id: text('id').primaryKey(),
    tokenHash: text('token_hash').notNull().unique(),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    documentId: text('document_id').references(() => documents.id, { onDelete: 'set null' }),
    assetId: text('asset_id').notNull(),
    filename: text('filename').notNull(),
    principalType: text('principal_type').$type<ActorType>().notNull(),
    principalId: text('principal_id').notNull(),
    principalName: text('principal_name').notNull(),
    creatorUserId: text('creator_user_id'),
    maxBytes: integer('max_bytes').notNull().default(10485760),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('asset_upload_tokens_space_idx').on(table.spaceId),
    index('asset_upload_tokens_expires_idx').on(table.expiresAt),
    index('asset_upload_tokens_space_document_idx').on(table.spaceId, table.documentId),
  ],
);

export const webhooks = pgTable(
  'webhooks',
  {
    id: text('id').primaryKey(),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    url: text('url').notNull(),
    secret: text('secret').notNull(),
    events: jsonb('events').$type<WebhookEvent[]>().notNull().default([]),
    enabled: boolean('enabled').notNull().default(true),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('webhooks_space_created_idx').on(table.spaceId, table.createdAt)],
);

export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: text('id').primaryKey(),
    webhookId: text('webhook_id')
      .notNull()
      .references(() => webhooks.id, { onDelete: 'cascade' }),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    event: text('event').notNull(),
    requestId: text('request_id').notNull(),
    statusCode: integer('status_code'),
    ok: boolean('ok').notNull(),
    durationMs: integer('duration_ms').notNull(),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('webhook_deliveries_webhook_created_idx').on(table.webhookId, table.createdAt),
    index('webhook_deliveries_space_created_idx').on(table.spaceId, table.createdAt),
  ],
);

/** Durable retry queue for failed webhook deliveries. A completed row is kept as a dead-letter record. */
export const webhookOutbox = pgTable(
  'webhook_outbox',
  {
    id: text('id').primaryKey(),
    webhookId: text('webhook_id')
      .notNull()
      .references(() => webhooks.id, { onDelete: 'cascade' }),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    event: text('event').notNull(),
    spaceSlug: text('space_slug').notNull(),
    actorType: text('actor_type').$type<ActorType>().notNull(),
    actorId: text('actor_id'),
    actorName: text('actor_name').notNull(),
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
    attempts: integer('attempts').notNull().default(1),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull(),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    lastError: text('last_error'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('webhook_outbox_due_idx').on(table.nextAttemptAt, table.lockedUntil),
    index('webhook_outbox_space_created_idx').on(table.spaceId, table.createdAt),
  ],
);

const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' });

/** Derived search data for one page. Rows can be dropped and rebuilt at any time. */
export const documentSearchIndex = pgTable(
  'document_search_index',
  {
    documentId: text('document_id')
      .primaryKey()
      .references(() => documents.id, { onDelete: 'cascade' }),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    sourceHash: text('source_hash').notNull(),
    tsv: tsvector('tsv').notNull(),
    sections: jsonb('sections')
      .$type<{ headings: Array<{ id: string; content: string }>; contents: Array<{ heading?: string; content: string }> }>()
      .notNull(),
    truncated: boolean('truncated').notNull().default(false),
    indexedAt: timestamp('indexed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('document_search_index_tsv_idx').using('gin', table.tsv),
    index('document_search_index_space_idx').on(table.spaceId),
  ],
);

/** When a page's links were last read, and the heading anchors other pages may link to. */
export const documentLinkSources = pgTable(
  'document_link_sources',
  {
    documentId: text('document_id')
      .primaryKey()
      .references(() => documents.id, { onDelete: 'cascade' }),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    sourceHash: text('source_hash').notNull(),
    anchors: jsonb('anchors').$type<string[]>().notNull().default([]),
    truncated: boolean('truncated').notNull().default(false),
    indexedAt: timestamp('indexed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('document_link_sources_space_idx').on(table.spaceId)],
);

/** Internal links of a page as written, resolved against the reader's view only when asked. */
export const documentLinks = pgTable(
  'document_links',
  {
    sourceDocumentId: text('source_document_id')
      .notNull()
      .references(() => documentLinkSources.documentId, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    kind: text('kind').$type<'page' | 'asset'>().notNull(),
    href: text('href').notNull(),
    label: text('label').notNull().default(''),
    line: integer('line'),
    /** Path after `/docs/`, still URL-encoded. Null when the address cannot name a page. */
    targetRoute: text('target_route'),
    /** `targetRoute` decoded and lowercased, to find the links that may point at a page. */
    targetKey: text('target_key'),
    anchor: text('anchor'),
    assetSpace: text('asset_space'),
    assetId: text('asset_id'),
  },
  (table) => [
    primaryKey({ columns: [table.sourceDocumentId, table.position] }),
    index('document_links_target_key_idx').on(table.targetKey),
  ],
);

/** Structured, space-scoped operational and security events. */
export const auditEvents = pgTable(
  'audit_events',
  {
    id: text('id').primaryKey(),
    /** Null for account and instance level events. */
    spaceId: text('space_id').references(() => spaces.id, { onDelete: 'cascade' }),
    actorType: text('actor_type').$type<ActorType>().notNull(),
    actorId: text('actor_id'),
    actorName: text('actor_name').notNull().default('system'),
    eventType: text('event_type').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('audit_events_space_created_idx').on(table.spaceId, table.createdAt),
    index('audit_events_space_event_idx').on(table.spaceId, table.eventType, table.createdAt),
    index('audit_events_target_idx').on(table.targetType, table.targetId),
  ],
);

// ---------------------------------------------------------------------------
// Collaboration and review (v1.4). Anchored to stable page IDs; visibility always follows the page.
// ---------------------------------------------------------------------------

export const commentThreads = pgTable(
  'comment_threads',
  {
    id: text('id').primaryKey(),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    documentId: text('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    status: text('status').$type<'open' | 'resolved'>().notNull().default('open'),
    statusSeq: integer('status_seq').notNull().default(0),
    pageVersion: integer('page_version').notNull(),
    createdBy: text('created_by'),
    resolvedByName: text('resolved_by_name'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('comment_threads_page_idx').on(table.spaceId, table.documentId, table.createdAt)],
);

export const comments = pgTable(
  'comments',
  {
    id: text('id').primaryKey(),
    threadId: text('thread_id')
      .notNull()
      .references(() => commentThreads.id, { onDelete: 'cascade' }),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    authorId: text('author_id').notNull(),
    authorName: text('author_name').notNull(),
    body: text('body').notNull(),
    mentions: jsonb('mentions').$type<string[]>().notNull().default([]),
    requestId: text('request_id').notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('comments_author_request_uidx').on(table.authorId, table.requestId),
    index('comments_thread_idx').on(table.threadId, table.createdAt),
  ],
);

export const reviewBundles = pgTable(
  'review_bundles',
  {
    id: text('id').primaryKey(),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    note: text('note').notNull().default(''),
    status: text('status').$type<'open' | 'closed'>().notNull().default('open'),
    statusSeq: integer('status_seq').notNull().default(0),
    createdBy: text('created_by').notNull(),
    createdByName: text('created_by_name').notNull(),
    requestId: text('request_id').notNull(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('review_bundles_creator_request_uidx').on(table.createdBy, table.requestId),
    index('review_bundles_space_idx').on(table.spaceId, table.createdAt),
  ],
);

export const reviewItems = pgTable(
  'review_items',
  {
    id: text('id').primaryKey(),
    bundleId: text('bundle_id')
      .notNull()
      .references(() => reviewBundles.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    documentId: text('document_id').references(() => documents.id, { onDelete: 'cascade' }),
    proposalId: text('proposal_id').references(() => proposals.id, { onDelete: 'cascade' }),
    fromVersion: integer('from_version'),
    toVersion: integer('to_version'),
  },
  (table) => [
    index('review_items_bundle_idx').on(table.bundleId, table.position),
    index('review_items_document_idx').on(table.documentId),
    index('review_items_proposal_idx').on(table.proposalId),
  ],
);

export const reviewReviewers = pgTable(
  'review_reviewers',
  {
    bundleId: text('bundle_id')
      .notNull()
      .references(() => reviewBundles.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    status: text('status').$type<'pending' | 'approved' | 'changes_requested'>().notNull().default('pending'),
    requestSeq: integer('request_seq').notNull().default(1),
    note: text('note').notNull().default(''),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.bundleId, table.userId] })],
);

export const reviewEvents = pgTable(
  'review_events',
  {
    id: text('id').primaryKey(),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    documentId: text('document_id'),
    bundleId: text('bundle_id'),
    threadId: text('thread_id'),
    eventType: text('event_type').notNull(),
    actorId: text('actor_id'),
    actorName: text('actor_name').notNull(),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('review_events_space_idx').on(table.spaceId, table.createdAt)],
);

/** References only. Title, link and visibility are computed from the live source on every read. */
export const notifications = pgTable(
  'notifications',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    type: text('type')
      .$type<
        | 'mention'
        | 'review_request'
        | 'review_decision'
        | 'proposal'
        | 'webhook_failure'
        | 'api_key_expiry'
        | 'direct_write_request'
      >()
      .notNull(),
    sourceId: text('source_id').notNull(),
    actorName: text('actor_name').notNull().default(''),
    metadata: jsonb('metadata').$type<Record<string, string>>().notNull().default({}),
    dedupeKey: text('dedupe_key').notNull(),
    readAt: timestamp('read_at', { withTimezone: true }),
    /** Set by the system when the source is withdrawn; a repeat of the source may revive it. */
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    /** Set by the recipient; never revived. */
    dismissedAt: timestamp('dismissed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('notifications_user_dedupe_uidx').on(table.userId, table.dedupeKey),
    index('notifications_user_created_idx').on(table.userId, table.createdAt),
  ],
);

export const collaborationSettings = pgTable('collaboration_settings', {
  spaceId: text('space_id')
    .primaryKey()
    .references(() => spaces.id, { onDelete: 'cascade' }),
  retentionDays: integer('retention_days'),
  updatedByName: text('updated_by_name').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** A certification pass over one space's grants. Items are a snapshot taken when it starts. */
export const accessReviews = pgTable(
  'access_reviews',
  {
    id: text('id').primaryKey(),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    status: text('status').$type<AccessReviewStatus>().notNull().default('open'),
    createdByName: text('created_by_name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedByName: text('completed_by_name'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('access_reviews_one_open_uidx').on(table.spaceId).where(sql`${table.status} = 'open'`),
    index('access_reviews_space_idx').on(table.spaceId, table.createdAt),
  ],
);

export const accessReviewItems = pgTable(
  'access_review_items',
  {
    id: text('id').primaryKey(),
    reviewId: text('review_id')
      .notNull()
      .references(() => accessReviews.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<AccessReviewItemKind>().notNull(),
    subjectType: text('subject_type').$type<PagePermissionSubjectType>().notNull(),
    subjectId: text('subject_id').notNull(),
    subjectName: text('subject_name').notNull(),
    documentId: text('document_id'),
    pageTitle: text('page_title'),
    role: text('role').notNull(),
    source: text('source').$type<GrantSource>(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    /** What else an API key item covered at snapshot time, to notice later changes. */
    grantState: text('grant_state'),
    ownerName: text('owner_name'),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    decision: text('decision').$type<'keep' | 'revoke'>(),
    outcome: text('outcome').$type<'kept' | 'revoked' | 'changed' | 'gone'>(),
  },
  (table) => [index('access_review_items_review_idx').on(table.reviewId)],
);

/**
 * Saved views of a database page (v2.5). The page is the database and its child pages are the
 * rows, so a view only stores how to show them. Visibility always follows the page.
 */
export const databaseViews = pgTable(
  'database_views',
  {
    id: text('id').primaryKey(),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    documentId: text('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    type: text('type').$type<'table' | 'board' | 'calendar'>().notNull().default('table'),
    config: jsonb('config').$type<Record<string, unknown>>().notNull().default({}),
    position: integer('position').notNull().default(0),
    version: integer('version').notNull().default(1),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('database_views_page_idx').on(table.spaceId, table.documentId, table.position)],
);

/**
 * Manual card order of a board view, as fractional index keys. Only rows someone has moved have
 * a key; the rest follow them. Keys are read only for rows the reader can see.
 */
export const databaseViewPositions = pgTable(
  'database_view_positions',
  {
    viewId: text('view_id')
      .notNull()
      .references(() => databaseViews.id, { onDelete: 'cascade' }),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    documentId: text('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    position: text('position').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.viewId, table.documentId] })],
);

/**
 * Folders and pages where one proposal-mode API key or OAuth grant may write directly. Only changes
 * how a write lands, never what the credential may reach. `credentialId` is the API key id or the
 * OAuth grant family id, which stays the same when access tokens are refreshed.
 */
export const directWriteAllowlist = pgTable(
  'direct_write_allowlist',
  {
    id: text('id').primaryKey(),
    credentialType: text('credential_type').$type<'api_key' | 'oauth_grant'>().notNull(),
    credentialId: text('credential_id').notNull(),
    /** The credential owner when the entry was made; a different owner never matches it. */
    ownerUserId: text('owner_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    targetType: text('target_type').$type<'folder' | 'page'>().notNull(),
    /** Space-relative folder, set when `targetType` is `folder`. */
    folder: text('folder'),
    /** Set when `targetType` is `page`. */
    documentId: text('document_id').references(() => documents.id, { onDelete: 'cascade' }),
    status: text('status').$type<'pending' | 'approved' | 'rejected' | 'revoked'>().notNull().default('pending'),
    reason: text('reason').notNull().default(''),
    requestedByName: text('requested_by_name').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    decidedById: text('decided_by_id').references(() => user.id, { onDelete: 'set null' }),
    decidedByName: text('decided_by_name'),
    /** When an approved entry stops applying. */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
  },
  (table) => [
    index('direct_write_allowlist_credential_idx').on(table.credentialType, table.credentialId, table.status),
    index('direct_write_allowlist_owner_idx').on(table.ownerUserId),
    index('direct_write_allowlist_space_idx').on(table.spaceId),
  ],
);

/** Table names that are views, so test truncation skips them. */
export const VIEW_TABLE_NAMES = ['space_members', 'document_permissions'];

export const schema = {
  user,
  session,
  account,
  verification,
  spaces,
  spaceMembers,
  spaceMemberGrants,
  oidcGroupMemberships,
  documents,
  documentPermissions,
  documentPermissionGrants,
  documentRedirects,
  documentSearchIndex,
  documentLinkSources,
  documentLinks,
  revisions,
  folderMeta,
  apiKeys,
  oauthClients,
  oauthAuthorizationCodes,
  oauthGrants,
  oauthDeviceCodes,
  oauthAccessTokens,
  oauthRefreshTokens,
  invitations,
  spaceStats,
  proposals,
  assets,
  proposalAssets,
  assetUploadTokens,
  assetPurges,
  webhooks,
  webhookDeliveries,
  webhookOutbox,
  auditEvents,
  commentThreads,
  comments,
  reviewBundles,
  reviewItems,
  reviewReviewers,
  reviewEvents,
  notifications,
  collaborationSettings,
  accessReviews,
  accessReviewItems,
  databaseViews,
  databaseViewPositions,
  directWriteAllowlist,
};

export type Schema = typeof schema;

export type UserRow = typeof user.$inferSelect;
export type NewUserRow = typeof user.$inferInsert;
export type SessionRow = typeof session.$inferSelect;
export type AccountRow = typeof account.$inferSelect;
export type VerificationRow = typeof verification.$inferSelect;
export type SpaceRow = typeof spaces.$inferSelect;
export type NewSpaceRow = typeof spaces.$inferInsert;
export type SpaceMemberRow = typeof spaceMembers.$inferSelect;
export type NewSpaceMemberRow = typeof spaceMembers.$inferInsert;
export type OidcGroupMembershipRow = typeof oidcGroupMemberships.$inferSelect;
export type DocumentRow = typeof documents.$inferSelect;
export type NewDocumentRow = typeof documents.$inferInsert;
export type DocumentPermissionRow = typeof documentPermissions.$inferSelect;
export type NewDocumentPermissionRow = typeof documentPermissions.$inferInsert;
export type RevisionRow = typeof revisions.$inferSelect;
export type NewRevisionRow = typeof revisions.$inferInsert;
export type FolderMetaRow = typeof folderMeta.$inferSelect;
export type ApiKeyRow = typeof apiKeys.$inferSelect;
export type NewApiKeyRow = typeof apiKeys.$inferInsert;
export type OAuthClientRow = typeof oauthClients.$inferSelect;
export type OAuthAuthorizationCodeRow = typeof oauthAuthorizationCodes.$inferSelect;
export type OAuthGrantRow = typeof oauthGrants.$inferSelect;
export type OAuthDeviceCodeRow = typeof oauthDeviceCodes.$inferSelect;
export type OAuthAccessTokenRow = typeof oauthAccessTokens.$inferSelect;
export type OAuthRefreshTokenRow = typeof oauthRefreshTokens.$inferSelect;
export type InvitationRow = typeof invitations.$inferSelect;
export type NewInvitationRow = typeof invitations.$inferInsert;
export type SpaceStatsRow = typeof spaceStats.$inferSelect;
export type ProposalRow = typeof proposals.$inferSelect;
export type NewProposalRow = typeof proposals.$inferInsert;
export type AssetRow = typeof assets.$inferSelect;
export type NewAssetRow = typeof assets.$inferInsert;
export type AssetUploadTokenRow = typeof assetUploadTokens.$inferSelect;
export type NewAssetUploadTokenRow = typeof assetUploadTokens.$inferInsert;
export type WebhookRow = typeof webhooks.$inferSelect;
export type NewWebhookRow = typeof webhooks.$inferInsert;
export type WebhookDeliveryRow = typeof webhookDeliveries.$inferSelect;
export type NewWebhookDeliveryRow = typeof webhookDeliveries.$inferInsert;
export type WebhookOutboxRow = typeof webhookOutbox.$inferSelect;
export type NewWebhookOutboxRow = typeof webhookOutbox.$inferInsert;
export type AuditEventRow = typeof auditEvents.$inferSelect;
export type NewAuditEventRow = typeof auditEvents.$inferInsert;
