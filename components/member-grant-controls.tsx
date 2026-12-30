'use client';

import { useId, useState } from 'react';
import { CalendarClock } from 'lucide-react';
import { toast } from 'sonner';
import { formatTime } from '@/lib/client/api';
import {
  dateInputValue,
  endOfDayIso,
  GRANT_SOURCE_LABELS,
  isExpired,
  todayInputValue,
} from '@/lib/client/governance';
import { updateSpaceMemberGrant, type SpaceMemberItem } from '@/lib/client/spaces';
import { PrimaryActionButton } from './ui/liquid-primitives';
import { ModalDialog } from './ui/modal-dialog';

/** Source, expiry and renewal controls of one explicit space membership. */
export function MemberGrantControls({
  spaceSlug,
  member,
  canEdit,
  onChanged,
}: {
  spaceSlug: string;
  member: SpaceMemberItem;
  canEdit: boolean;
  onChanged: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const expired = member.expired ?? isExpired(member.expiresAt);

  if (!member.source) return null;

  async function makeManual() {
    setBusy(true);
    try {
      await updateSpaceMemberGrant(spaceSlug, { userId: member.userId, role: member.role });
      await onChanged();
      toast.success('已转为手动授予', { description: member.name });
    } catch (cause) {
      toast.error((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5">
      <span className="lg-chip !text-[10px]" data-tone={member.source === 'oidc' ? 'green' : undefined}>
        {GRANT_SOURCE_LABELS[member.source]}
      </span>
      {expired && (
        <span className="lg-chip !text-[10px]" data-tone="red">
          已过期
        </span>
      )}
      <span className="text-[11px] text-[var(--lg-text-3)]">
        {member.expiresAt ? `到期 ${formatTime(member.expiresAt)}` : '长期有效'}
      </span>
      {canEdit && member.source === 'oidc' && (
        <button type="button" className="lg-btn lg-btn-sm" disabled={busy} onClick={() => void makeManual()}>
          转为手动授予
        </button>
      )}
      {canEdit && member.role !== 'owner' && (
        <button type="button" className="lg-btn lg-btn-sm" onClick={() => setOpen(true)}>
          <CalendarClock className="h-3.5 w-3.5" />
          {member.expiresAt ? '续期 / 清除' : '设置到期'}
        </button>
      )}
      {open && (
        <GrantExpiryDialog
          spaceSlug={spaceSlug}
          member={member}
          onClose={() => setOpen(false)}
          onChanged={onChanged}
        />
      )}
    </div>
  );
}

function GrantExpiryDialog({
  spaceSlug,
  member,
  onClose,
  onChanged,
}: {
  spaceSlug: string;
  member: SpaceMemberItem;
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const titleId = useId();
  const today = todayInputValue();
  const current = dateInputValue(member.expiresAt);
  const [date, setDate] = useState(current >= today ? current : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(patch: { expiresAt?: string | null; source?: 'oidc' }, message: string) {
    setBusy(true);
    setError(null);
    try {
      await updateSpaceMemberGrant(spaceSlug, { userId: member.userId, role: member.role, ...patch });
      await onChanged();
      toast.success(message, { description: member.name });
      onClose();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function save() {
    if (!date || date < today) {
      setError('请选择今天或之后的到期日期');
      return;
    }
    void submit({ expiresAt: endOfDayIso(date) }, '到期时间已更新');
  }

  return (
    <ModalDialog labelledBy={titleId} className="max-w-[440px]" busy={busy} onClose={onClose} onSubmit={save}>
      <h2 id={titleId} className="text-[16px] font-semibold text-[var(--lg-text)]">
        授权期限 · {member.name}
      </h2>
      <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--lg-text-2)]">
        到期后该成员立即失去本空间的授权。当日 23:59 到期。
        {member.source === 'oidc' && '修改期限后，该授权转为手动授予，不再随组变化。'}
      </p>
      <label className="mt-4 flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
        到期日期
        <input
          type="date"
          className="lg-input"
          min={today}
          value={date}
          onChange={(event) => setDate(event.target.value)}
          data-autofocus
        />
      </label>

      {member.source === 'manual' && (
        <div className="mt-4 rounded-[10px] border border-[var(--lg-border)] p-3 text-[12px] text-[var(--lg-text-2)]">
          <p>仅在配置了 OIDC 组同步时需要：交还后，该成员的角色随组变化，离开组会被撤销。</p>
          <button
            type="button"
            className="lg-btn lg-btn-sm mt-2"
            disabled={busy}
            onClick={() => void submit({ source: 'oidc' }, '已交还给组同步管理')}
          >
            交还给组同步管理
          </button>
        </div>
      )}

      {error && <p className="mt-3 text-[12px] text-[var(--lg-red)]" role="alert">{error}</p>}
      <div className="mt-5 flex flex-wrap justify-end gap-2.5">
        {member.expiresAt && (
          <button
            type="button"
            className="lg-btn me-auto"
            disabled={busy}
            onClick={() => void submit({ expiresAt: null }, '已改为长期有效')}
          >
            清除到期（长期）
          </button>
        )}
        <button type="button" className="lg-btn" disabled={busy} onClick={onClose}>
          取消
        </button>
        <PrimaryActionButton type="submit" loading={busy} disabled={!date}>
          {member.expiresAt ? '续期' : '设置到期'}
        </PrimaryActionButton>
      </div>
    </ModalDialog>
  );
}
