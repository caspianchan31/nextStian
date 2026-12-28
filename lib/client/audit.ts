'use client';

import { api } from './api';

export interface AuditEventItem {
  id: string;
  actorType: 'user' | 'api_key' | 'system';
  actorName: string;
  eventType: string;
  targetType: string;
  targetId: string | null;
  createdAt: string;
}

export function fetchSpaceAudit(slug: string, q = '') {
  const query = q.trim() ? `?q=${encodeURIComponent(q.trim())}` : '';
  return api<{ events: AuditEventItem[]; nextBefore: string | null }>(
    `/api/admin/spaces/${encodeURIComponent(slug)}/audit${query}`,
  );
}
