'use server';

import 'server-only';
import type { ReactNode } from 'react';
import { headers } from 'next/headers';
import { assertTrustedRequest } from '@/lib/auth/network';
import { resolvePrincipal } from '@/lib/auth/principal';
import { consumeRateLimitBucket } from '@/lib/auth/rate-limit';
import { canWriteSpaceWithRole } from '@/lib/auth/types';
import { ensureDbReady } from '@/lib/db';
import { DocsError } from '@/lib/errors';
import { renderMarkdown } from './render';
import { resolveAuthorizedSpaceWithRole } from './service';
import { MAX_DOC_BYTES, splitFrontmatter } from './validate';

export type DraftPreviewResult =
  | { ok: true; body: ReactNode }
  | { ok: false; error: string; retryAfter?: number };

/* Typing is debounced in the editor; this bounds a caller that skips it. */
const PREVIEWS_PER_MINUTE = 120;
const MAX_SPACE_SLUG_LENGTH = 128;
const busyUsers = new Set<string>();

const NO_ACCESS = '没有权限预览这个空间';

/**
 * Renders an unsaved draft the way the reading page renders a saved page: the same pipeline,
 * components and limits. Only people who may edit the space can call it.
 */
export async function renderDraftPreview(input: {
  space: unknown;
  format: unknown;
  content: unknown;
}): Promise<DraftPreviewResult> {
  const { space, format, content } = input ?? {};
  if (
    typeof space !== 'string' ||
    !space.trim() ||
    space.length > MAX_SPACE_SLUG_LENGTH ||
    (format !== 'md' && format !== 'mdx') ||
    typeof content !== 'string'
  ) {
    return { ok: false, error: '预览请求无效' };
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_DOC_BYTES) {
    return { ok: false, error: `内容超过 ${MAX_DOC_BYTES / 1024} KiB，无法预览` };
  }

  let userId: string;
  try {
    assertTrustedRequest(await headers());
    const principal = await resolvePrincipal();
    if (principal.kind !== 'user') return { ok: false, error: NO_ACCESS };
    const authorized = await resolveAuthorizedSpaceWithRole(await ensureDbReady(), principal, space, 'read');
    if (!canWriteSpaceWithRole(principal, authorized.space, 'write', authorized.memberRole)) {
      return { ok: false, error: NO_ACCESS };
    }
    userId = principal.userId;
  } catch (error) {
    if (error instanceof DocsError) return { ok: false, error: NO_ACCESS };
    throw error;
  }

  const limit = consumeRateLimitBucket(`editor_preview:${userId}`, PREVIEWS_PER_MINUTE, 60);
  if (!limit.allowed) return { ok: false, error: '预览太频繁，稍后自动刷新', retryAfter: limit.retryAfter };
  if (busyUsers.has(userId)) return { ok: false, error: '上一次预览还没完成', retryAfter: 1 };

  busyUsers.add(userId);
  try {
    const { body } = await renderMarkdown(splitFrontmatter(content).body, format);
    return { ok: true, body };
  } catch (error) {
    if (error instanceof DocsError) return { ok: false, error: `这个页面无法解析：${error.message}` };
    console.error('Draft preview failed:', error instanceof Error ? error.message : 'unknown error');
    return { ok: false, error: '预览暂时不可用' };
  } finally {
    busyUsers.delete(userId);
  }
}
