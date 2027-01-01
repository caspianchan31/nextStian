'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from '@tanstack/react-table';
import { ArrowDownUp, CalendarDays, Columns3, ExternalLink, Filter, Kanban, Plus, Settings2, Table, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { ModalDialog } from '@/components/ui/modal-dialog';
import type { DatabaseResult, DatabaseRowInfo, DatabaseViewInfo } from '@/lib/docs/database';
import {
  boardGroupProperty,
  calendarDateProperty,
  DATABASE_PROPERTY_TYPES,
  FILTER_OPERATORS,
  MAX_DATABASE_PROPERTIES,
  PROPERTY_KEY_PATTERN,
  TITLE_COLUMN,
  UPDATED_COLUMN,
  type DatabaseProperty,
  type DatabasePropertyType,
  type FilterOperator,
  type ViewConfig,
  type ViewFilter,
  type ViewType,
} from '@/lib/docs/database-schema';
import { boardGroupOf, BoardView, type BoardGroup } from './board-view';
import { valueText } from './format';

/** FullCalendar is only downloaded when a calendar view is opened. */
const CalendarView = dynamic(() => import('./calendar-view').then((module) => module.CalendarView), {
  ssr: false,
  loading: () => <div className="h-64 animate-pulse rounded-xl bg-[var(--lg-surface-subtle)]" aria-label="正在加载日历" />,
});

const TYPE_LABELS: Record<DatabasePropertyType, string> = {
  text: '文本',
  number: '数字',
  select: '单选',
  multi_select: '多选',
  date: '日期',
  checkbox: '复选框',
  url: '链接',
};

const OPERATOR_LABELS: Record<FilterOperator, string> = {
  eq: '等于',
  neq: '不等于',
  contains: '包含',
  not_contains: '不包含',
  empty: '为空',
  not_empty: '不为空',
  gt: '大于',
  lt: '小于',
};

const VIEW_LABELS: Record<ViewType, string> = { table: '表格', board: '看板', calendar: '日历' };
const VIEW_ICONS: Record<ViewType, typeof Table> = { table: Table, board: Kanban, calendar: CalendarDays };

/** Default property of a page that becomes a database. */
export const STARTER_PROPERTIES: DatabaseProperty[] = [
  { key: 'status', name: '状态', type: 'select', options: ['未开始', '进行中', '完成'] },
];

interface ApiError {
  error?: string;
  message?: string;
}

async function send<T>(url: string, method: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
  });
  const data = (await response.json().catch(() => ({}))) as T & ApiError;
  if (!response.ok) {
    const error = new Error(data.message || `请求失败（${response.status}）`) as Error & { code?: string };
    error.code = data.error;
    throw error;
  }
  return data;
}

const apiBase = (space: string) => `/api/spaces/${encodeURIComponent(space)}`;

function formatUpdated(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** A row with `set` applied locally. `null` clears a value. */
function withValues(row: DatabaseRowInfo, set: Record<string, unknown>): DatabaseRowInfo {
  const properties = { ...row.properties };
  const invalid = { ...row.invalid };
  for (const [key, value] of Object.entries(set)) {
    delete invalid[key];
    if (value === null) delete properties[key];
    else properties[key] = value;
  }
  return { ...row, properties, invalid };
}

/** Moves a row next to its new neighbors in `order` and applies `set` locally. */
function placeRow(rows: DatabaseRowInfo[], id: string, order: string[], set: Record<string, unknown>): DatabaseRowInfo[] {
  const moving = rows.find((row) => row.docId === id);
  if (!moving) return rows;
  const rest = rows.filter((row) => row.docId !== id);
  const at = order.indexOf(id);
  const next = order[at + 1];
  const previous = order[at - 1];
  let index = rest.length;
  if (next !== undefined) index = rest.findIndex((row) => row.docId === next);
  else if (previous !== undefined) index = rest.findIndex((row) => row.docId === previous) + 1;
  rest.splice(index < 0 ? rest.length : index, 0, withValues(moving, set));
  return rest;
}

/** A button with a panel below it. Outside clicks and Esc close it. */
function Popover({
  label,
  ariaLabel,
  icon,
  active,
  disabled,
  panelClassName = 'w-[min(340px,calc(100vw-2.5rem))]',
  children,
}: {
  label: string;
  ariaLabel?: string;
  icon: ReactNode;
  active?: boolean;
  disabled?: boolean;
  panelClassName?: string;
  children: ReactNode | ((close: () => void) => ReactNode);
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const panelId = useId();
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <div ref={root} className="relative">
      <button
        type="button"
        className={`lg-btn lg-btn-sm ${label ? '' : 'lg-btn-icon'} ${active ? '!text-[var(--lg-text)] !font-semibold' : ''}`}
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-controls={panelId}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
      >
        {icon}
        {label && <span>{label}</span>}
      </button>
      {open && (
        <div
          id={panelId}
          className={`lg-float absolute left-0 top-[calc(100%+6px)] z-[60] p-3 text-[12.5px] ${panelClassName}`}
        >
          {typeof children === 'function' ? children(() => setOpen(false)) : children}
        </div>
      )}
    </div>
  );
}

function TextCell({
  value,
  type,
  canEdit,
  onSave,
}: {
  value: unknown;
  type: 'text' | 'number' | 'url';
  canEdit: boolean;
  onSave: (value: unknown) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const shown = valueText(value);
  if (editing) {
    const commit = () => {
      setEditing(false);
      const trimmed = type === 'text' ? draft : draft.trim();
      if (trimmed === shown) return;
      if (trimmed === '') return onSave(null);
      if (type === 'number') {
        const number = Number(trimmed);
        if (!Number.isFinite(number)) {
          toast.error('请输入数字');
          return;
        }
        return onSave(number);
      }
      onSave(trimmed);
    };
    return (
      <input
        autoFocus
        className="lg-input !h-8 !min-w-[120px] !px-2 !text-[12.5px]"
        type={type === 'number' ? 'number' : type === 'url' ? 'url' : 'text'}
        inputMode={type === 'number' ? 'decimal' : undefined}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault();
            commit();
          } else if (event.key === 'Escape') {
            setEditing(false);
          }
        }}
      />
    );
  }
  const content =
    type === 'url' && typeof value === 'string' ? (
      <span className="inline-flex min-w-0 items-center gap-1">
        <span className="truncate">{shown}</span>
      </span>
    ) : (
      <span className={`truncate ${type === 'number' ? 'tabular-nums' : ''}`}>{shown}</span>
    );
  return (
    <span className="flex min-w-0 items-center gap-1">
      {canEdit ? (
        <button
          type="button"
          className="min-h-8 min-w-0 flex-1 cursor-text truncate rounded-md px-1 text-start hover:bg-[var(--lg-accent-soft)]"
          onClick={() => {
            setDraft(shown);
            setEditing(true);
          }}
        >
          {content}
        </button>
      ) : (
        <span className="min-w-0 flex-1 truncate px-1">{content}</span>
      )}
      {type === 'url' && typeof value === 'string' && (
        <a
          href={value}
          target="_blank"
          rel="noreferrer noopener"
          className="shrink-0 rounded p-1 text-[var(--lg-text-3)] hover:text-[var(--lg-text)]"
          aria-label="打开链接"
        >
          <ExternalLink className="h-3.5 w-3.5" />
        </a>
      )}
    </span>
  );
}

function MultiSelectCell({
  property,
  value,
  canEdit,
  onSave,
}: {
  property: DatabaseProperty;
  value: unknown;
  canEdit: boolean;
  onSave: (value: unknown) => void;
}) {
  const selected = Array.isArray(value) ? (value as string[]) : [];
  const chips = (
    <span className="flex min-w-0 flex-wrap gap-1">
      {selected.map((item) => (
        <span key={item} className="lg-chip !py-0 !text-[11.5px]">
          {item}
        </span>
      ))}
    </span>
  );
  if (!canEdit) return chips;
  return (
    <Popover label={selected.length ? selected.join(', ') : '选择'} icon={null}>
      <fieldset className="flex flex-col gap-1.5">
        <legend className="mb-1 text-[11.5px] text-[var(--lg-text-3)]">{property.name}</legend>
        {(property.options ?? []).map((option) => (
          <label key={option} className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={selected.includes(option)}
              onChange={(event) => {
                const next = event.target.checked
                  ? (property.options ?? []).filter((item) => item === option || selected.includes(item))
                  : selected.filter((item) => item !== option);
                onSave(next.length ? next : null);
              }}
            />
            <span>{option}</span>
          </label>
        ))}
        {(property.options ?? []).length === 0 && <span className="text-[var(--lg-text-3)]">还没有选项，先在“属性”里添加</span>}
      </fieldset>
    </Popover>
  );
}

function PropertyCell({
  property,
  row,
  onSave,
}: {
  property: DatabaseProperty;
  row: DatabaseRowInfo;
  onSave: (value: unknown) => void;
}) {
  const value = row.properties[property.key];
  const invalid = row.invalid[property.key];
  const canEdit = row.canEdit;
  if (invalid !== undefined && value === undefined) {
    return (
      <span className="flex min-w-0 items-center gap-1">
        <span
          className="truncate rounded border border-dashed border-[var(--lg-red)] px-1.5 text-[var(--lg-red)]"
          title="这个值不符合当前的属性设置"
        >
          {valueText(invalid)}
        </span>
        {canEdit && (
          <button type="button" className="shrink-0 rounded p-1 text-[var(--lg-text-3)] hover:text-[var(--lg-text)]" aria-label="清除无效值" onClick={() => onSave(null)}>
            <X className="h-3 w-3" />
          </button>
        )}
      </span>
    );
  }
  switch (property.type) {
    case 'checkbox':
      return (
        <input
          type="checkbox"
          className="h-4 w-4"
          aria-label={property.name}
          checked={value === true}
          disabled={!canEdit}
          onChange={(event) => onSave(event.target.checked ? true : null)}
        />
      );
    case 'date':
      return canEdit ? (
        <input
          type="date"
          aria-label={property.name}
          className="lg-input !h-8 !w-[150px] !px-2 !text-[12.5px]"
          value={typeof value === 'string' ? value : ''}
          onChange={(event) => onSave(event.target.value || null)}
        />
      ) : (
        <span className="tabular-nums">{valueText(value)}</span>
      );
    case 'select':
      return canEdit ? (
        <select
          aria-label={property.name}
          className="lg-input !h-8 !min-w-[110px] !px-2 !text-[12.5px]"
          value={typeof value === 'string' ? value : ''}
          onChange={(event) => onSave(event.target.value || null)}
        >
          <option value="">—</option>
          {(property.options ?? []).map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      ) : value ? (
        <span className="lg-chip !py-0 !text-[11.5px]">{valueText(value)}</span>
      ) : null;
    case 'multi_select':
      return <MultiSelectCell property={property} value={value} canEdit={canEdit} onSave={onSave} />;
    default:
      return <TextCell value={value} type={property.type} canEdit={canEdit} onSave={onSave} />;
  }
}

function suggestKey(name: string, taken: Set<string>): string {
  const ascii = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  let base = /^[a-z]/.test(ascii) ? ascii : `p_${ascii}`.replace(/_+$/, '');
  if (!PROPERTY_KEY_PATTERN.test(base) || base === 'p' || base === TITLE_COLUMN || base === UPDATED_COLUMN) base = 'prop';
  let key = base;
  for (let index = 2; taken.has(key); index += 1) key = `${base}_${index}`;
  return key;
}

interface DraftProperty {
  key: string;
  name: string;
  type: DatabasePropertyType;
  options: string;
  isNew: boolean;
}

function PropertiesDialog({
  properties,
  busy,
  onClose,
  onSave,
}: {
  properties: DatabaseProperty[];
  busy: boolean;
  onClose: () => void;
  onSave: (properties: DatabaseProperty[]) => void;
}) {
  const titleId = useId();
  const [drafts, setDrafts] = useState<DraftProperty[]>(() =>
    properties.map((property) => ({ ...property, options: (property.options ?? []).join('\n'), isNew: false })),
  );
  const update = (index: number, patch: Partial<DraftProperty>) =>
    setDrafts((current) => current.map((draft, at) => (at === index ? { ...draft, ...patch } : draft)));

  function submit() {
    const taken = new Set<string>();
    const out: DatabaseProperty[] = [];
    for (const draft of drafts) {
      const name = draft.name.trim();
      if (!name) {
        toast.error('每个属性都要有名称');
        return;
      }
      const key = draft.isNew ? suggestKey(name, taken) : draft.key;
      taken.add(key);
      const hasOptions = draft.type === 'select' || draft.type === 'multi_select';
      const options = [...new Set(draft.options.split(/\n|,|，/).map((item) => item.trim()).filter(Boolean))];
      out.push({ key, name, type: draft.type, ...(hasOptions ? { options } : {}) });
    }
    onSave(out);
  }

  return (
    <ModalDialog labelledBy={titleId} busy={busy} onClose={onClose} onSubmit={submit} className="max-w-[560px]">
      <h2 id={titleId} className="text-[16px] font-bold tracking-[-0.02em] text-[var(--lg-text)]">
        数据库属性
      </h2>
      <p className="mt-1 text-[12px] text-[var(--lg-text-3)]">
        属性定义保存在本页的 frontmatter 里，会留修订记录。已建好的属性不能改类型；删掉属性不会删掉各行里已有的值。
      </p>
      <div className="mt-4 flex flex-col gap-3">
        {drafts.map((draft, index) => (
          <div key={`${draft.key}-${index}`} className="rounded-xl border border-[var(--lg-border)] p-3">
            <div className="flex flex-wrap items-center gap-2">
              <input
                className="lg-input !h-9 min-w-0 flex-1"
                aria-label="属性名称"
                placeholder="属性名称"
                maxLength={60}
                value={draft.name}
                {...(index === drafts.length - 1 && draft.isNew ? { 'data-autofocus': true } : {})}
                onChange={(event) => update(index, { name: event.target.value })}
              />
              <select
                className="lg-input !h-9 !w-[110px]"
                aria-label="属性类型"
                value={draft.type}
                disabled={!draft.isNew}
                onChange={(event) => update(index, { type: event.target.value as DatabasePropertyType })}
              >
                {DATABASE_PROPERTY_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {TYPE_LABELS[type]}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="lg-btn lg-btn-sm lg-btn-icon"
                aria-label={`删除属性 ${draft.name}`}
                onClick={() => setDrafts((current) => current.filter((_, at) => at !== index))}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
            {(draft.type === 'select' || draft.type === 'multi_select') && (
              <textarea
                className="lg-input mt-2 !h-auto min-h-[64px] w-full !py-2 !text-[12.5px]"
                aria-label="选项"
                placeholder="选项，每行一个"
                rows={3}
                value={draft.options}
                onChange={(event) => update(index, { options: event.target.value })}
              />
            )}
            {!draft.isNew && <div className="lg-mono mt-1.5 text-[10.5px] text-[var(--lg-text-3)]">properties.{draft.key}</div>}
          </div>
        ))}
        {drafts.length < MAX_DATABASE_PROPERTIES && (
          <button
            type="button"
            className="lg-btn self-start"
            onClick={() => setDrafts((current) => [...current, { key: '', name: '', type: 'text', options: '', isNew: true }])}
          >
            <Plus className="h-3.5 w-3.5" />
            <span>添加属性</span>
          </button>
        )}
      </div>
      <div className="mt-5 flex justify-end gap-2 border-t border-[var(--lg-hairline)] pt-4">
        <button type="button" className="lg-btn" disabled={busy} onClick={onClose}>
          取消
        </button>
        <button type="submit" className="lg-btn lg-btn-primary" disabled={busy}>
          保存
        </button>
      </div>
    </ModalDialog>
  );
}

function columnName(properties: DatabaseProperty[], column: string): string {
  if (column === TITLE_COLUMN) return '标题';
  if (column === UPDATED_COLUMN) return '更新时间';
  return properties.find((property) => property.key === column)?.name ?? column;
}

function FilterEditor({
  properties,
  filters,
  onChange,
}: {
  properties: DatabaseProperty[];
  filters: ViewFilter[];
  onChange: (filters: ViewFilter[]) => void;
}) {
  const columns = [TITLE_COLUMN, ...properties.map((property) => property.key), UPDATED_COLUMN];
  const typeOf = (column: string) => properties.find((property) => property.key === column)?.type;
  const [draft, setDraft] = useState<ViewFilter>({ property: TITLE_COLUMN, op: 'contains', value: '' });
  const needsValue = draft.op !== 'empty' && draft.op !== 'not_empty';
  const draftType = typeOf(draft.property);

  return (
    <div className="flex flex-col gap-2">
      {filters.length === 0 && <span className="text-[var(--lg-text-3)]">没有筛选条件</span>}
      {filters.map((filter, index) => (
        <div key={index} className="flex items-center justify-between gap-2 rounded-lg bg-[var(--lg-surface-subtle)] px-2 py-1.5">
          <span className="min-w-0 truncate">
            {columnName(properties, filter.property)} {OPERATOR_LABELS[filter.op]} {filter.value === undefined ? '' : valueText(filter.value)}
          </span>
          <button type="button" className="shrink-0 rounded p-1 hover:bg-[var(--lg-accent-soft)]" aria-label="删除筛选" onClick={() => onChange(filters.filter((_, at) => at !== index))}>
            <X className="h-3 w-3" />
          </button>
        </div>
      ))}
      <div className="flex flex-wrap gap-1.5 border-t border-[var(--lg-hairline)] pt-2">
        <select
          className="lg-input !h-8 !w-auto !px-2 !text-[12px]"
          aria-label="筛选的列"
          value={draft.property}
          onChange={(event) => setDraft({ ...draft, property: event.target.value, value: typeOf(event.target.value) === 'checkbox' ? true : '' })}
        >
          {columns.map((column) => (
            <option key={column} value={column}>
              {columnName(properties, column)}
            </option>
          ))}
        </select>
        <select
          className="lg-input !h-8 !w-auto !px-2 !text-[12px]"
          aria-label="筛选方式"
          value={draft.op}
          onChange={(event) => setDraft({ ...draft, op: event.target.value as FilterOperator })}
        >
          {FILTER_OPERATORS.map((op) => (
            <option key={op} value={op}>
              {OPERATOR_LABELS[op]}
            </option>
          ))}
        </select>
        {needsValue &&
          (draftType === 'checkbox' ? (
            <select
              className="lg-input !h-8 !w-auto !px-2 !text-[12px]"
              aria-label="筛选值"
              value={draft.value === true ? 'true' : 'false'}
              onChange={(event) => setDraft({ ...draft, value: event.target.value === 'true' })}
            >
              <option value="true">已勾选</option>
              <option value="false">未勾选</option>
            </select>
          ) : (
            <input
              className="lg-input !h-8 min-w-0 flex-1 !px-2 !text-[12px]"
              aria-label="筛选值"
              type={draftType === 'date' ? 'date' : draftType === 'number' ? 'number' : 'text'}
              value={typeof draft.value === 'boolean' ? '' : String(draft.value ?? '')}
              onChange={(event) => setDraft({ ...draft, value: event.target.value })}
            />
          ))}
        <button
          type="button"
          className="lg-btn lg-btn-sm"
          onClick={() => {
            let value = needsValue ? draft.value : undefined;
            if (draftType === 'number' && typeof value === 'string') {
              if (value.trim() === '' || !Number.isFinite(Number(value))) {
                toast.error('请输入数字');
                return;
              }
              value = Number(value);
            }
            onChange([...filters, { property: draft.property, op: draft.op, ...(value === undefined ? {} : { value }) }]);
          }}
        >
          添加
        </button>
      </div>
    </div>
  );
}

/**
 * A database page shown as a table. Rows are the page's readable child pages. Editors save
 * column, sort and filter changes to the current view; readers change them for themselves only.
 */
export function DatabaseView({ space, documentId }: { space: string; documentId: string }) {
  const router = useRouter();
  const [data, setData] = useState<DatabaseResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [viewId, setViewId] = useState<string | null>(null);
  const [localConfig, setLocalConfig] = useState<ViewConfig | null>(null);
  const [editingProperties, setEditingProperties] = useState(false);
  const [busy, setBusy] = useState(false);
  const [newTitle, setNewTitle] = useState<string | null>(null);
  const versions = useRef(new Map<string, number>());
  const queues = useRef(new Map<string, Promise<unknown>>());
  const base = `${apiBase(space)}/databases/${encodeURIComponent(documentId)}`;

  const load = useCallback(
    async (nextView: string | null, config: ViewConfig | null) => {
      try {
        const result = await send<DatabaseResult>(base, 'POST', {
          ...(nextView ? { view: nextView } : {}),
          ...(config ? { config } : {}),
        });
        for (const row of result.rows) versions.current.set(row.docId, row.version);
        setData(result);
        setViewId(result.viewId);
        setError(null);
      } catch (cause) {
        setError((cause as Error).message);
      }
    },
    [base],
  );

  useEffect(() => {
    void load(null, null);
  }, [load]);

  const saveValue = useCallback(
    (row: DatabaseRowInfo, change: { set?: Record<string, unknown>; title?: string }): Promise<'saved' | 'proposed' | 'failed'> => {
      const previous = queues.current.get(row.docId) ?? Promise.resolve();
      const next = previous.then(async (): Promise<'saved' | 'proposed' | 'failed'> => {
        try {
          const result = await send<{ version?: number; proposed?: boolean }>(
            `${apiBase(space)}/pages/${encodeURIComponent(row.docId)}/properties`,
            'PATCH',
            { ...change, expectedVersion: versions.current.get(row.docId) ?? row.version },
          );
          if (result.proposed) {
            toast.success('已提交修改提议，等待审批');
            return 'proposed';
          }
          if (typeof result.version === 'number') versions.current.set(row.docId, result.version);
          setData((current) =>
            current && {
              ...current,
              rows: current.rows.map((item) => {
                if (item.docId !== row.docId) return item;
                const properties = { ...item.properties };
                const invalid = { ...item.invalid };
                for (const [key, value] of Object.entries(change.set ?? {})) {
                  delete invalid[key];
                  if (value === null) delete properties[key];
                  else properties[key] = value;
                }
                return { ...item, properties, invalid, title: change.title ?? item.title, version: result.version ?? item.version };
              }),
            },
          );
          return 'saved';
        } catch (cause) {
          const failure = cause as Error & { code?: string };
          toast.error(failure.code === 'version_conflict' ? '这一行刚被别人改过，已重新加载' : '保存失败', {
            description: failure.code === 'version_conflict' ? undefined : failure.message,
          });
          await load(viewId, localConfig);
          return 'failed';
        }
      });
      queues.current.set(row.docId, next);
      return next;
    },
    [space, load, viewId, localConfig],
  );

  const properties = useMemo(() => data?.database.properties ?? [], [data]);
  const config = data?.config ?? {};
  const viewType: ViewType = data?.views.find((view) => view.id === viewId)?.type ?? 'table';
  const visibleColumns = useMemo(() => {
    const all = [TITLE_COLUMN, ...properties.map((property) => property.key), UPDATED_COLUMN];
    const fallback = viewType === 'board' ? [] : all;
    const chosen = (config.columns ?? fallback).filter((column) => all.includes(column) && column !== TITLE_COLUMN);
    return [TITLE_COLUMN, ...chosen];
  }, [config.columns, properties, viewType]);

  const columns = useMemo<ColumnDef<DatabaseRowInfo>[]>(
    () =>
      visibleColumns.map((column) => ({
        id: column,
        header: columnName(properties, column),
        cell: ({ row }) => {
          const item = row.original;
          if (column === TITLE_COLUMN) {
            return (
              <Link href={item.url} className="font-medium text-[var(--lg-text)] [overflow-wrap:anywhere] hover:underline">
                {item.title}
              </Link>
            );
          }
          if (column === UPDATED_COLUMN) {
            return <span className="whitespace-nowrap tabular-nums text-[var(--lg-text-3)]">{formatUpdated(item.updatedAt)}</span>;
          }
          const property = properties.find((entry) => entry.key === column)!;
          return <PropertyCell property={property} row={item} onSave={(value) => saveValue(item, { set: { [column]: value } })} />;
        },
      })),
    [visibleColumns, properties, saveValue],
  );

  const table = useReactTable({
    data: data?.rows ?? [],
    columns,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (row) => row.docId,
  });

  if (error && !data) {
    return (
      <section className="not-prose mt-8 rounded-xl border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-4 py-3 text-[13px] text-[var(--lg-text-2)]">
        数据库加载失败：{error}
      </section>
    );
  }
  if (!data) {
    return <section className="not-prose mt-8 h-24 animate-pulse rounded-xl bg-[var(--lg-surface-subtle)]" aria-label="正在加载数据库" />;
  }

  const canEdit = data.database.canEdit;
  const currentView: DatabaseViewInfo | undefined = data.views.find((view) => view.id === viewId);
  const selectProperties = properties.filter((property) => property.type === 'select');
  const groupProperty = viewType === 'board' ? boardGroupProperty(data.database, config) : null;
  const dateProperty = viewType === 'calendar' ? calendarDateProperty(data.database, config) : null;
  const dateProperties = properties.filter((property) => property.type === 'date');
  const manualOrder = canEdit && currentView?.type === 'board' && !config.sort?.length;

  async function changeConfig(next: ViewConfig) {
    if (!canEdit) {
      setLocalConfig(next);
      await load(viewId, next);
      return;
    }
    setBusy(true);
    try {
      const saved = currentView
        ? await send<DatabaseViewInfo>(`${base}/views/${encodeURIComponent(currentView.id)}`, 'PATCH', {
            config: next,
            expectedVersion: currentView.version,
          })
        : await send<DatabaseViewInfo>(`${base}/views`, 'POST', { name: '表格', config: next });
      await load(saved.id, null);
    } catch (cause) {
      toast.error('视图保存失败', { description: (cause as Error).message });
      await load(viewId, null);
    } finally {
      setBusy(false);
    }
  }

  async function addView(type: ViewType) {
    setBusy(true);
    try {
      const groupBy = type === 'board' ? boardGroupProperty(data!.database, {})?.key : undefined;
      const byDate = type === 'calendar' ? calendarDateProperty(data!.database, {})?.key : undefined;
      const created = await send<DatabaseViewInfo>(`${base}/views`, 'POST', {
        name: `${VIEW_LABELS[type]} ${data!.views.filter((view) => view.type === type).length + 1}`,
        type,
        config: { ...(groupBy ? { groupBy } : {}), ...(byDate ? { dateProperty: byDate } : {}) },
      });
      await load(created.id, null);
    } catch (cause) {
      toast.error('新建视图失败', { description: (cause as Error).message });
    } finally {
      setBusy(false);
    }
  }

  /** Shows a board move at once, then saves the value and, for a manual order, the card's place. */
  async function moveCard(row: DatabaseRowInfo, group: BoardGroup, order: string[]) {
    if (!groupProperty || !currentView) return;
    const key = groupProperty.key;
    const valueChanges = boardGroupOf(row, groupProperty) !== group;
    setData((current) => current && { ...current, rows: placeRow(current.rows, row.docId, order, valueChanges ? { [key]: group } : {}) });
    if (valueChanges) {
      const outcome = await saveValue(row, { set: { [key]: group } });
      if (outcome === 'proposed') await load(viewId, localConfig);
      if (outcome !== 'saved') return;
    }
    if (!manualOrder) return;
    try {
      await send(`${base}/views/${encodeURIComponent(currentView.id)}/order`, 'PUT', { docId: row.docId, order });
    } catch (cause) {
      toast.error('排序保存失败', { description: (cause as Error).message });
      await load(viewId, null);
    }
  }

  /** Shows a calendar date change at once, then saves it. Resolves to whether it was saved. */
  async function changeDate(row: DatabaseRowInfo, date: string | null): Promise<boolean> {
    if (!dateProperty) return false;
    const set = { [dateProperty.key]: date };
    setData((current) => current && { ...current, rows: current.rows.map((item) => (item.docId === row.docId ? withValues(item, set) : item)) });
    const outcome = await saveValue(row, { set });
    if (outcome === 'proposed') await load(viewId, localConfig);
    return outcome === 'saved';
  }

  async function renameView(view: DatabaseViewInfo, name: string) {
    if (!name.trim() || name.trim() === view.name) return;
    try {
      await send(`${base}/views/${encodeURIComponent(view.id)}`, 'PATCH', { name: name.trim(), expectedVersion: view.version });
      await load(view.id, null);
    } catch (cause) {
      toast.error('重命名失败', { description: (cause as Error).message });
    }
  }

  async function removeView(view: DatabaseViewInfo) {
    if (!window.confirm(`删除视图「${view.name}」？各行的数据不受影响。`)) return;
    try {
      await send(`${base}/views/${encodeURIComponent(view.id)}`, 'DELETE');
      await load(null, null);
    } catch (cause) {
      toast.error('删除视图失败', { description: (cause as Error).message });
    }
  }

  async function saveProperties(next: DatabaseProperty[]) {
    setBusy(true);
    try {
      await send(base, 'PUT', { properties: next, expectedVersion: data!.database.version });
      setEditingProperties(false);
      await load(viewId, localConfig);
      router.refresh();
    } catch (cause) {
      const failure = cause as Error & { code?: string };
      toast.error(failure.code === 'version_conflict' ? '本页刚被修改过，请刷新后再试' : '属性保存失败', { description: failure.message });
    } finally {
      setBusy(false);
    }
  }

  async function createRow() {
    const title = newTitle?.trim();
    if (!title) {
      setNewTitle(null);
      return;
    }
    setBusy(true);
    try {
      await send('/api/admin/doc', 'POST', { space, parentId: documentId, title, content: '' });
      setNewTitle(null);
      await load(viewId, localConfig);
      router.refresh();
    } catch (cause) {
      toast.error('新建失败', { description: (cause as Error).message });
    } finally {
      setBusy(false);
    }
  }

  const allColumns = [...properties.map((property) => property.key), UPDATED_COLUMN];
  const columnChoices = viewType === 'board' ? properties.map((property) => property.key) : allColumns;
  const sort = config.sort?.[0];

  return (
    <section data-database aria-label={`${data.database.title} 数据库`} className="not-prose mt-8">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <div className="lg-tabs max-w-full" role="tablist" aria-label="视图">
          {(data.views.length ? data.views : [null]).map((view) => {
            const Icon = VIEW_ICONS[view?.type ?? 'table'];
            return (
              <button
                key={view?.id ?? 'default'}
                type="button"
                role="tab"
                className="lg-tab !px-3 !py-1 !text-[12.5px]"
                aria-selected={(view?.id ?? null) === viewId}
                aria-current={(view?.id ?? null) === viewId ? 'page' : undefined}
                onClick={() => {
                  setLocalConfig(null);
                  void load(view?.id ?? null, null);
                }}
              >
                <Icon className="h-3.5 w-3.5" />
                <span className="max-w-[140px] truncate">{view?.name ?? '表格'}</span>
              </button>
            );
          })}
        </div>
        {canEdit && (
          <Popover
            label=""
            ariaLabel="新建视图"
            icon={<Plus className="h-3.5 w-3.5" />}
            disabled={busy || data.views.length >= 20}
            panelClassName="w-40 !p-1.5"
          >
            {(close) => (
              <div className="flex flex-col gap-0.5">
                {(Object.keys(VIEW_LABELS) as ViewType[]).map((type) => {
                  const Icon = VIEW_ICONS[type];
                  return (
                    <button
                      key={type}
                      type="button"
                      className="flex min-h-9 items-center gap-2 rounded-lg px-2.5 text-start hover:bg-[var(--lg-accent-soft)]"
                      onClick={() => {
                        close();
                        void addView(type);
                      }}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      <span>{VIEW_LABELS[type]}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </Popover>
        )}
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-1.5">
        {viewType === 'board' && (
          <Popover label={groupProperty ? `按${groupProperty.name}分列` : '分列'} icon={<Kanban className="h-3.5 w-3.5" />}>
            {selectProperties.length ? (
              <select
                className="lg-input !h-8 !w-full !px-2 !text-[12px]"
                aria-label="分列的属性"
                disabled={busy}
                value={groupProperty?.key ?? ''}
                onChange={(event) => void changeConfig({ ...config, groupBy: event.target.value })}
              >
                {selectProperties.map((property) => (
                  <option key={property.key} value={property.key}>
                    {property.name}
                  </option>
                ))}
              </select>
            ) : (
              <span className="text-[var(--lg-text-3)]">还没有单选属性</span>
            )}
          </Popover>
        )}
        {viewType === 'calendar' && (
          <Popover label={dateProperty ? `按${dateProperty.name}排期` : '排期'} icon={<CalendarDays className="h-3.5 w-3.5" />}>
            {dateProperties.length ? (
              <select
                className="lg-input !h-8 !w-full !px-2 !text-[12px]"
                aria-label="排期的属性"
                disabled={busy}
                value={dateProperty?.key ?? ''}
                onChange={(event) => void changeConfig({ ...config, dateProperty: event.target.value })}
              >
                {dateProperties.map((property) => (
                  <option key={property.key} value={property.key}>
                    {property.name}
                  </option>
                ))}
              </select>
            ) : (
              <span className="text-[var(--lg-text-3)]">还没有日期属性</span>
            )}
          </Popover>
        )}
        {viewType !== 'calendar' && (
          <>
            <Popover
              label={viewType === 'board' ? '卡片' : '列'}
              icon={<Columns3 className="h-3.5 w-3.5" />}
              active={config.columns !== undefined}
            >
              <div className="flex flex-col gap-1.5">
                {columnChoices.map((column) => (
                  <label key={column} className="flex cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={visibleColumns.includes(column)}
                      onChange={(event) => {
                        const current = visibleColumns.filter((item) => item !== TITLE_COLUMN);
                        const chosen = event.target.checked
                          ? columnChoices.filter((item) => item === column || current.includes(item))
                          : current.filter((item) => item !== column);
                        void changeConfig({ ...config, columns: [TITLE_COLUMN, ...chosen] });
                      }}
                    />
                    <span>{columnName(properties, column)}</span>
                  </label>
                ))}
                {properties.length === 0 && <span className="text-[var(--lg-text-3)]">还没有属性</span>}
              </div>
            </Popover>
            <Popover label={sort ? `按${columnName(properties, sort.property)}` : '排序'} icon={<ArrowDownUp className="h-3.5 w-3.5" />} active={Boolean(sort)}>
              <div className="flex flex-wrap gap-1.5">
                <select
                  className="lg-input !h-8 !w-auto !px-2 !text-[12px]"
                  aria-label="排序的列"
                  disabled={busy}
                  value={sort?.property ?? ''}
                  onChange={(event) =>
                    void changeConfig({
                      ...config,
                      sort: event.target.value ? [{ property: event.target.value, direction: sort?.direction ?? 'asc' }] : [],
                    })
                  }
                >
                  <option value="">不排序</option>
                  {[TITLE_COLUMN, ...allColumns].map((column) => (
                    <option key={column} value={column}>
                      {columnName(properties, column)}
                    </option>
                  ))}
                </select>
                {sort && (
                  <select
                    className="lg-input !h-8 !w-auto !px-2 !text-[12px]"
                    aria-label="排序方向"
                    disabled={busy}
                    value={sort.direction}
                    onChange={(event) =>
                      void changeConfig({ ...config, sort: [{ property: sort.property, direction: event.target.value as 'asc' | 'desc' }] })
                    }
                  >
                    <option value="asc">升序</option>
                    <option value="desc">降序</option>
                  </select>
                )}
              </div>
            </Popover>
          </>
        )}
        <Popover
          label={config.filters?.length ? `筛选 ${config.filters.length}` : '筛选'}
          icon={<Filter className="h-3.5 w-3.5" />}
          active={Boolean(config.filters?.length)}
        >
          <FilterEditor properties={properties} filters={config.filters ?? []} onChange={(filters) => void changeConfig({ ...config, filters })} />
        </Popover>
        {canEdit && (
          <button type="button" className="lg-btn lg-btn-sm" onClick={() => setEditingProperties(true)}>
            <Settings2 className="h-3.5 w-3.5" />
            <span>属性</span>
          </button>
        )}
        {canEdit && currentView && (
          <Popover label="视图" icon={null}>
            <form
              className="flex flex-col gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                const name = new FormData(event.currentTarget).get('name');
                void renameView(currentView, typeof name === 'string' ? name : '');
              }}
            >
              <label className="flex flex-col gap-1">
                <span className="text-[11.5px] text-[var(--lg-text-3)]">视图名称</span>
                <input name="name" className="lg-input !h-8 !text-[12.5px]" maxLength={60} defaultValue={currentView.name} key={currentView.id + currentView.version} />
              </label>
              <div className="flex justify-between gap-2">
                <button type="button" className="lg-btn lg-btn-sm lg-btn-destructive" onClick={() => void removeView(currentView)}>
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>删除视图</span>
                </button>
                <button type="submit" className="lg-btn lg-btn-sm lg-btn-primary">
                  重命名
                </button>
              </div>
            </form>
          </Popover>
        )}
        {!canEdit && localConfig && (
          <button
            type="button"
            className="lg-btn lg-btn-sm"
            onClick={() => {
              setLocalConfig(null);
              void load(viewId, null);
            }}
          >
            还原视图
          </button>
        )}
      </div>

      {viewType === 'calendar' ? (
        dateProperty ? (
          <CalendarView rows={data.rows} property={dateProperty} onChangeDate={changeDate} />
        ) : (
          <div className="rounded-xl border border-dashed border-[var(--lg-border)] px-4 py-6 text-center text-[13px] text-[var(--lg-text-3)]">
            <p>日历按日期属性排，这个数据库还没有日期属性。</p>
            {canEdit && (
              <button type="button" className="lg-btn lg-btn-sm mt-3" onClick={() => setEditingProperties(true)}>
                <Settings2 className="h-3.5 w-3.5" />
                <span>添加属性</span>
              </button>
            )}
          </div>
        )
      ) : viewType === 'board' ? (
        groupProperty ? (
          <BoardView
            rows={data.rows}
            property={groupProperty}
            cardProperties={visibleColumns
              .map((column) => properties.find((property) => property.key === column))
              .filter((property): property is DatabaseProperty => Boolean(property))}
            canReorder={manualOrder}
            onMove={(row, group, order) => void moveCard(row, group, order)}
          />
        ) : (
          <div className="rounded-xl border border-dashed border-[var(--lg-border)] px-4 py-6 text-center text-[13px] text-[var(--lg-text-3)]">
            <p>看板按单选属性分列，这个数据库还没有单选属性。</p>
            {canEdit && (
              <button type="button" className="lg-btn lg-btn-sm mt-3" onClick={() => setEditingProperties(true)}>
                <Settings2 className="h-3.5 w-3.5" />
                <span>添加属性</span>
              </button>
            )}
          </div>
        )
      ) : (
        <div className="overflow-x-auto rounded-xl border border-[var(--lg-border)] bg-[var(--lg-glass)]">
          <table className="w-full min-w-[480px] border-separate border-spacing-0 text-[12.5px]">
            <thead>
              {table.getHeaderGroups().map((group) => (
                <tr key={group.id} className="bg-[var(--lg-surface-subtle)]">
                  {group.headers.map((header) => (
                    <th
                      key={header.id}
                      scope="col"
                      className={`whitespace-nowrap border-b border-[var(--lg-hairline)] px-3 py-2 text-start text-[11.5px] font-semibold text-[var(--lg-text-3)] ${
                        header.id === TITLE_COLUMN ? 'sticky left-0 z-[1] min-w-[160px] bg-[var(--lg-surface-subtle)]' : ''
                      }`}
                    >
                      {flexRender(header.column.columnDef.header, header.getContext())}
                    </th>
                  ))}
                </tr>
              ))}
            </thead>
            <tbody>
              {table.getRowModel().rows.map((row) => (
                <tr key={row.id} className="hover:bg-[var(--lg-surface-subtle)]/60">
                  {row.getVisibleCells().map((cell) => (
                    <td
                      key={cell.id}
                      className={`max-w-[320px] border-b border-[var(--lg-hairline)] px-3 py-1.5 align-middle text-[var(--lg-text-2)] ${
                        cell.column.id === TITLE_COLUMN ? 'sticky left-0 z-[1] min-w-[160px] bg-[var(--lg-glass)]' : ''
                      }`}
                    >
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </td>
                  ))}
                </tr>
              ))}
              {data.rows.length === 0 && (
                <tr>
                  <td colSpan={visibleColumns.length} className="px-3 py-6 text-center text-[var(--lg-text-3)]">
                    {config.filters?.length ? '没有符合筛选条件的行' : '还没有行'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[12px] text-[var(--lg-text-3)]">
        {canEdit ? (
          newTitle === null ? (
            <button type="button" className="lg-btn lg-btn-sm" onClick={() => setNewTitle('')}>
              <Plus className="h-3.5 w-3.5" />
              <span>新建一行</span>
            </button>
          ) : (
            <form
              className="flex min-w-0 flex-1 items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                void createRow();
              }}
            >
              <input
                autoFocus
                className="lg-input !h-8 min-w-0 flex-1 !text-[12.5px] sm:max-w-[320px]"
                placeholder="新页面的标题"
                aria-label="新页面的标题"
                maxLength={200}
                value={newTitle}
                disabled={busy}
                onChange={(event) => setNewTitle(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') setNewTitle(null);
                }}
              />
              <button type="submit" className="lg-btn lg-btn-sm lg-btn-primary" disabled={busy}>
                创建
              </button>
              <button type="button" className="lg-btn lg-btn-sm" disabled={busy} onClick={() => setNewTitle(null)}>
                取消
              </button>
            </form>
          )
        ) : (
          <span />
        )}
        <span aria-live="polite">
          {data.truncated ? `共 ${data.total} 行，只显示前 ${data.limit} 行` : `共 ${data.total} 行`}
        </span>
      </div>

      {editingProperties && (
        <PropertiesDialog properties={properties} busy={busy} onClose={() => setEditingProperties(false)} onSave={saveProperties} />
      )}
    </section>
  );
}

/** Turns the current page into a database with one status property. */
export function CreateDatabaseButton({ space, documentId, version }: { space: string; documentId: string; version: number }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="lg-btn"
      data-sky-keep
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await send(`${apiBase(space)}/databases/${encodeURIComponent(documentId)}`, 'PUT', {
            properties: STARTER_PROPERTIES,
            expectedVersion: version,
          });
          toast.success('已转为数据库', { description: '子页面就是表格里的行' });
          router.refresh();
        } catch (cause) {
          toast.error('转换失败', { description: (cause as Error).message });
        } finally {
          setBusy(false);
        }
      }}
    >
      <Table className="h-3.5 w-3.5 text-[var(--lg-text-2)]" strokeWidth={1.8} />
      <span>转为数据库</span>
    </button>
  );
}
