'use client';

import type { WebhookEvent } from '@/lib/auth/types';
import { api } from './api';

export interface WebhookItem {
  id: string;
  spaceId: string;
  name: string;
  url: string;
  secretPreview: string;
  events: WebhookEvent[];
  enabled: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WebhookDeliveryItem {
  id: string;
  webhookId: string;
  spaceId: string;
  event: string;
  requestId: string;
  statusCode: number | null;
  ok: boolean;
  durationMs: number;
  error: string | null;
  createdAt: string;
}

export interface CreateWebhookPayload {
  name: string;
  url: string;
  events: WebhookEvent[];
  secret?: string;
  enabled?: boolean;
}

export interface UpdateWebhookPayload {
  name?: string;
  url?: string;
  events?: WebhookEvent[];
  secret?: string;
  enabled?: boolean;
}

export interface CreateWebhookResult {
  webhook: WebhookItem;
  signingSecret: string | null;
}

export const WEBHOOK_EVENT_META: Record<
  WebhookEvent,
  { label: string; group: 'doc' | 'proposal'; description: string }
> = {
  'doc.created': {
    label: '新建文档',
    group: 'doc',
    description: '文档首次创建并写入空间时触发',
  },
  'doc.updated': {
    label: '更新文档',
    group: 'doc',
    description: '正文替换、章节 Patch、Frontmatter 更新或移动重命名时触发',
  },
  'doc.deleted': {
    label: '软删文档',
    group: 'doc',
    description: '文档被软删除移出发布视图时触发',
  },
  'doc.restored': {
    label: '恢复文档',
    group: 'doc',
    description: '从历史修订或软删状态恢复文档时触发',
  },
  'proposal.created': {
    label: '新建提案',
    group: 'proposal',
    description: 'AI Agent 在 propose 模式下提交新草稿提案时触发',
  },
  'proposal.approved': {
    label: '批准合并提案',
    group: 'proposal',
    description: '人类编辑批准并合并提案至正式文档时触发',
  },
  'proposal.rejected': {
    label: '驳回提案',
    group: 'proposal',
    description: '人类编辑驳回待审或过期提案时触发',
  },
};

export function formatWebhookEventLabel(event: string): string {
  if (event === 'webhook.test' || event === 'webhook.ping') return '测试 Ping';
  if (Object.hasOwn(WEBHOOK_EVENT_META, event)) {
    return WEBHOOK_EVENT_META[event as WebhookEvent].label;
  }
  return event;
}

export async function fetchSpaceWebhooks(slug: string): Promise<{
  webhooks: WebhookItem[];
  recentDeliveries: WebhookDeliveryItem[];
}> {
  const res = await api<{
    webhooks: WebhookItem[];
    recentDeliveries: WebhookDeliveryItem[];
  }>(`/api/admin/spaces/${encodeURIComponent(slug)}/webhooks`);
  return {
    webhooks: Array.isArray(res.webhooks) ? res.webhooks : [],
    recentDeliveries: Array.isArray(res.recentDeliveries) ? res.recentDeliveries : [],
  };
}

export async function createSpaceWebhook(
  slug: string,
  payload: CreateWebhookPayload,
): Promise<CreateWebhookResult> {
  const res = await api<{
    webhook: WebhookItem;
    signingSecret?: string;
    secret?: string;
  }>(`/api/admin/spaces/${encodeURIComponent(slug)}/webhooks`, 'POST', payload);
  const oneTimeSecret =
    typeof res.signingSecret === 'string' && res.signingSecret.length > 0
      ? res.signingSecret
      : typeof res.secret === 'string' && res.secret.length > 0
        ? res.secret
        : null;
  return {
    webhook: res.webhook,
    signingSecret: oneTimeSecret,
  };
}

export async function updateSpaceWebhook(
  slug: string,
  webhookId: string,
  payload: UpdateWebhookPayload,
): Promise<WebhookItem> {
  const res = await api<{ webhook: WebhookItem }>(
    `/api/admin/spaces/${encodeURIComponent(slug)}/webhooks/${encodeURIComponent(webhookId)}`,
    'PATCH',
    payload,
  );
  return res.webhook;
}

export async function deleteSpaceWebhook(
  slug: string,
  webhookId: string,
): Promise<{ deleted: true; id: string }> {
  return api<{ deleted: true; id: string }>(
    `/api/admin/spaces/${encodeURIComponent(slug)}/webhooks/${encodeURIComponent(webhookId)}`,
    'DELETE',
  );
}

export async function testSpaceWebhook(
  slug: string,
  webhookId: string,
): Promise<WebhookDeliveryItem> {
  const res = await api<{ delivery: WebhookDeliveryItem }>(
    `/api/admin/spaces/${encodeURIComponent(slug)}/webhooks/${encodeURIComponent(webhookId)}/test`,
    'POST',
    {},
  );
  return res.delivery;
}
