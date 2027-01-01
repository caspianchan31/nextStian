/** Display text for audit events. Shared by the panel and by the server-side label search. */
export const AUDIT_EVENT_LABELS: Record<string, string> = {
  'space.created': '创建空间',
  'space.updated': '修改空间设置',
  'member.added': '添加成员',
  'member.role_changed': '修改成员角色或到期',
  'member.removed': '移除成员',
  'member.revoked': '组同步移除成员',
  'page.access_changed': '修改页面权限',
  'page.purged': '彻底删除页面',
  'editor.block_saved': '块编辑保存',
  'key.issued': '创建 Key',
  'key.updated': '修改 Key',
  'key.revoked': '撤销 Key',
  'key.rotated': '轮换 Key',
  'key.transferred': '变更 Key 负责人',
  'api_key.secret_revealed': '取回 Key 明文',
  'access_review.started': '发起访问复查',
  'access_review.completed': '完成访问复查',
  'access_review.cancelled': '取消访问复查',
  'audit.exported': '导出操作记录',
  'audit.purged': '清理过期记录',
  'user.site_role_changed': '修改站点角色',
  'user.access_revoked': '紧急撤销访问',
  'user.disabled': '停用账号',
  'user.enabled': '启用账号',
  'user.removed': '删除账号',
  'user.password_reset': '重置密码',
  'user.password_recovered': '恢复账号',
  'auth.signed_in': '登录',
  'auth.signed_out': '退出登录',
  'auth.password_changed': '修改密码',
};

export const auditEventLabel = (eventType: string) => AUDIT_EVENT_LABELS[eventType] ?? eventType;

/** Event types whose label contains the search text, so searching “移除” finds removals. */
export function auditEventTypesMatching(text: string): string[] {
  const needle = text.trim().toLowerCase();
  if (!needle) return [];
  return Object.entries(AUDIT_EVENT_LABELS)
    .filter(([, label]) => label.toLowerCase().includes(needle))
    .map(([type]) => type);
}

const ROLE_LABELS: Record<string, string> = {
  owner: '所有者',
  admin: '管理员',
  editor: '编辑者',
  viewer: '只读',
  manager: '可管理',
  member: '成员',
};

const ACCESS_MODE_LABELS: Record<string, string> = { inherit: '跟随空间', restricted: '仅限指定成员' };

const VISIBILITY_LABELS: Record<string, string> = { public: '公开', internal: '站内', private: '私有' };

const SCOPE_LABELS: Record<string, string> = { read: '读', write: '写', tree: '目录', delete: '删除', admin: '全部' };

const roleText = (value: unknown) => (typeof value === 'string' ? (ROLE_LABELS[value] ?? value) : '无');

const dateText = (value: unknown) =>
  typeof value === 'string' && value ? new Date(value).toLocaleDateString('zh-CN') : '不过期';

const arrow = (from: string, to: string) => `${from} → ${to}`;

interface FromTo {
  from?: unknown;
  to?: unknown;
}

const isFromTo = (value: unknown): value is FromTo =>
  Boolean(value) && typeof value === 'object' && ('from' in (value as object) || 'to' in (value as object));

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

interface GrantView {
  subjectType?: string;
  subjectId?: string;
  role?: string;
  expiresAt?: string | null;
}

const grantList = (value: unknown): GrantView[] => (Array.isArray(value) ? (value as GrantView[]) : []);

/**
 * One line per change, in plain words. `name` turns a user, key or page ID into what people call it.
 * Unknown shapes produce nothing rather than raw JSON.
 */
export function describeAuditChanges(
  eventType: string,
  metadata: Record<string, unknown> | undefined,
  name: (id: string) => string,
): string[] {
  const data = metadata ?? {};
  const lines: string[] = [];
  const subject = (grant: GrantView) =>
    grant.subjectId ? `${grant.subjectType === 'api_key' ? 'Key ' : ''}${name(grant.subjectId)}` : '未知对象';

  switch (eventType) {
    case 'member.added':
      lines.push(`角色：${roleText(data.role)}`);
      if (data.expiresAt) lines.push(`到期：${dateText(data.expiresAt)}`);
      if (data.via === 'invitation') {
        lines.push(typeof data.invitedBy === 'string' ? `通过 ${name(data.invitedBy)} 的邀请链接加入` : '通过邀请链接加入');
      }
      break;
    case 'member.removed':
    case 'member.revoked':
      if (data.role) lines.push(`原角色：${roleText(data.role)}`);
      break;
    case 'member.role_changed':
    case 'user.site_role_changed':
      if (!sameJson(data.from, data.to)) lines.push(`角色：${arrow(roleText(data.from), roleText(data.to))}`);
      if (isFromTo(data.expiresAt) && !sameJson(data.expiresAt.from, data.expiresAt.to)) {
        lines.push(`到期：${arrow(dateText(data.expiresAt.from), dateText(data.expiresAt.to))}`);
      }
      break;
    case 'page.access_changed': {
      if (isFromTo(data.accessMode) && !sameJson(data.accessMode.from, data.accessMode.to)) {
        const mode = (value: unknown) => (typeof value === 'string' ? (ACCESS_MODE_LABELS[value] ?? value) : '无');
        lines.push(`可见范围：${arrow(mode(data.accessMode.from), mode(data.accessMode.to))}`);
      }
      for (const grant of grantList(data.added)) lines.push(`添加 ${subject(grant)}（${roleText(grant.role)}）`);
      for (const grant of grantList(data.removed)) lines.push(`移除 ${subject(grant)}（原为${roleText(grant.role)}）`);
      for (const change of Array.isArray(data.changed) ? (data.changed as { from?: GrantView; to?: GrantView }[]) : []) {
        if (!change.from || !change.to) continue;
        const parts = [];
        if (change.from.role !== change.to.role) parts.push(arrow(roleText(change.from.role), roleText(change.to.role)));
        if (!sameJson(change.from.expiresAt, change.to.expiresAt)) {
          parts.push(`到期 ${arrow(dateText(change.from.expiresAt), dateText(change.to.expiresAt))}`);
        }
        if (parts.length) lines.push(`${subject(change.to)}：${parts.join('，')}`);
      }
      break;
    }
    case 'space.updated': {
      const changes = (data.changes && typeof data.changes === 'object' ? data.changes : {}) as Record<string, unknown>;
      const fields: [string, string, (value: unknown) => string][] = [
        ['name', '名称', (value) => String(value ?? '')],
        ['description', '简介', (value) => String(value ?? '') || '空'],
        ['visibility', '可见性', (value) => (typeof value === 'string' ? (VISIBILITY_LABELS[value] ?? value) : '无')],
        ['allowMcpWrite', 'MCP 写入', (value) => (value ? '允许' : '禁止')],
        ['blockEditor', '块编辑器', (value) => (value ? '开启' : '关闭')],
      ];
      for (const [key, label, show] of fields) {
        const value = changes[key] ?? data[key];
        if (isFromTo(value)) {
          if (!sameJson(value.from, value.to)) lines.push(`${label}：${arrow(show(value.from), show(value.to))}`);
        } else if (value === true && (key === 'name' || key === 'description')) {
          lines.push(`修改了${label}`);
        } else if (value !== null && value !== undefined && !(value === false && (key === 'name' || key === 'description'))) {
          lines.push(`${label}：${show(value)}`);
        }
      }
      break;
    }
    case 'key.issued':
      if (Array.isArray(data.scopes)) lines.push(`权限：${scopeText(data.scopes)}`);
      if (data.writeMode) lines.push(`写入方式：${writeModeText(data.writeMode)}`);
      break;
    case 'key.updated':
      if (isFromTo(data.scopes) && !sameJson(data.scopes.from, data.scopes.to)) {
        lines.push(`权限：${arrow(scopeText(data.scopes.from), scopeText(data.scopes.to))}`);
      }
      if (isFromTo(data.writeMode) && !sameJson(data.writeMode.from, data.writeMode.to)) {
        lines.push(`写入方式：${arrow(writeModeText(data.writeMode.from), writeModeText(data.writeMode.to))}`);
      }
      if (isFromTo(data.spaceIds) && !sameJson(data.spaceIds.from, data.spaceIds.to)) {
        lines.push(Array.isArray(data.spaceIds.to) && data.spaceIds.to.length ? '授权了本空间' : '取消了本空间的授权');
      }
      if (data.removedSpace) lines.push(data.revoked ? '访问复查移除本空间，Key 已撤销' : '访问复查移除本空间');
      break;
    case 'key.transferred':
      if (typeof data.from === 'string' && typeof data.to === 'string') {
        lines.push(`负责人：${arrow(name(data.from), name(data.to))}`);
      }
      break;
    case 'page.purged':
      if (typeof data.path === 'string') lines.push(`路径：${data.path}`);
      break;
  }
  return lines;
}

function scopeText(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return '无';
  return value.map((scope) => SCOPE_LABELS[String(scope)] ?? String(scope)).join('、');
}

function writeModeText(value: unknown): string {
  return value === 'propose' ? '先提交提案' : value === 'direct' ? '直接写入' : String(value ?? '无');
}
