'use client';

import { api } from './api';

export interface AuditEventItem {
  id: string;
  actorType: 'user' | 'api_key' | 'system';
  actorName: string;
  eventType: string;
  targetType: string;
  targetId: string | null;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export function fetchSpaceAudit(slug: string, q = '', eventType = '') {
  const params = new URLSearchParams();
  if (q.trim()) params.set('q', q.trim());
  if (eventType) params.set('eventType', eventType);
  const query = params.toString() ? `?${params}` : '';
  return api<{ events: AuditEventItem[]; nextBefore: string | null; names?: Record<string, string> }>(
    `/api/admin/spaces/${encodeURIComponent(slug)}/audit${query}`,
  );
}
