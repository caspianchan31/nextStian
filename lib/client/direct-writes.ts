import { api } from './api';

export type DirectWriteCredentialType = 'api_key' | 'oauth_grant';

export type DirectWriteTarget =
  | { type: 'folder'; folder: string }
  | { type: 'page'; documentId: string; title: string; path: string };

export interface DirectWriteEntry {
  id: string;
  credential: { type: DirectWriteCredentialType; id: string; name: string };
  space: { id: string; slug: string; name: string };
  target: DirectWriteTarget;
  status: 'pending' | 'approved';
  /** Written by the requester. Render as plain text only. */
  reason: string;
  requestedByName: string;
  createdAt: string;
  requestExpiresAt: string | null;
  expiresAt: string | null;
  decidedByName: string | null;
}

export interface DirectWriteCredentialOption {
  type: DirectWriteCredentialType;
  id: string;
  name: string;
  allowlistable: boolean;
  spaces: { id: string; slug: string; name: string }[];
}

export interface DirectWriteList {
  entries: DirectWriteEntry[];
  credentials: DirectWriteCredentialOption[];
  days: number[];
  defaultDays: number;
}

const ENDPOINT = '/api/admin/direct-writes';

export const credentialKey = (credential: { type: DirectWriteCredentialType; id: string }) =>
  `${credential.type}:${credential.id}`;

export const fetchDirectWrites = () => api<DirectWriteList>(ENDPOINT);

export const approveDirectWrite = (id: string, days: number) =>
  api<{ entry: DirectWriteEntry }>(ENDPOINT, 'PATCH', { id, action: 'approve', days });

export const rejectDirectWrite = (id: string) => api(ENDPOINT, 'PATCH', { id, action: 'reject' });

export const removeDirectWrite = (id: string) => api(ENDPOINT, 'DELETE', { id });

export const addDirectWrite = (input: {
  credentialType: DirectWriteCredentialType;
  credentialId: string;
  space: string;
  folder?: string;
  path?: string;
  days: number;
}) => api<{ entry: DirectWriteEntry }>(ENDPOINT, 'POST', input);
