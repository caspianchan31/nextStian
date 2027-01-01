// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseView } from '@/components/database/database-view';
import { dropEventOnDay } from '@/components/database/calendar-view';
import type { DatabaseResult } from '@/lib/docs/database';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const result = (canEdit: boolean): DatabaseResult => ({
  database: {
    docId: 'db1',
    path: 'tasks.mdx',
    url: '/docs/main/tasks',
    title: '任务',
    version: 3,
    canEdit,
    properties: [
      { key: 'status', name: '状态', type: 'select', options: ['未开始', '完成'] },
      { key: 'done', name: '完成', type: 'checkbox' },
    ],
  },
  views: [],
  viewId: null,
  config: {},
  rows: [
    {
      docId: 'r1',
      path: 'tasks/a.mdx',
      url: '/docs/main/tasks/a',
      title: '第一行',
      version: 5,
      updatedAt: '2027-01-01T00:00:00.000Z',
      canEdit,
      properties: { status: '完成' },
      invalid: { done: 'yes' },
    },
  ],
  total: 1,
  truncated: false,
  limit: 500,
});

let root: Root;
let container: HTMLElement;
let calls: Array<{ url: string; method: string; body: Record<string, unknown> | null }>;

function mount(canEdit: boolean, shape: (value: DatabaseResult) => DatabaseResult = (value) => value) {
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, method, body });
    if (method === 'PATCH') return Response.json({ version: 6, path: 'tasks/a.mdx' });
    if (method === 'PUT') return Response.json({ moved: body?.docId, updated: 1 });
    return Response.json(shape(result(canEdit)));
  });
}

const asBoard = (value: DatabaseResult): DatabaseResult => ({
  ...value,
  views: [{ id: 'v1', name: '看板', type: 'board', config: { groupBy: 'status' }, position: 0, version: 1, updatedAt: value.rows[0]!.updatedAt }],
  viewId: 'v1',
  config: { groupBy: 'status' },
  rows: [
    ...value.rows,
    { ...value.rows[0]!, docId: 'r2', path: 'tasks/b.mdx', url: '/docs/main/tasks/b', title: '第二行', properties: {}, invalid: { status: '旧选项' } },
  ],
  total: 2,
});

async function render() {
  await act(async () => {
    root.render(createElement(DatabaseView, { space: 'main', documentId: 'db1' }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  calls = [];
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('database table', () => {
  it('shows rows, marks invalid values and saves an edit with the row version', async () => {
    mount(true);
    await render();
    expect(calls[0]).toMatchObject({ url: '/api/spaces/main/databases/db1', method: 'POST' });
    expect(container.querySelector('a[href="/docs/main/tasks/a"]')?.textContent).toBe('第一行');
    expect(container.textContent).toContain('共 1 行');
    expect(container.querySelector('[title="这个值不符合当前的属性设置"]')?.textContent).toBe('yes');

    const select = container.querySelector<HTMLSelectElement>('select[aria-label="状态"]')!;
    await act(async () => {
      select.value = '未开始';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(calls.at(-1)).toMatchObject({
      url: '/api/spaces/main/pages/r1/properties',
      method: 'PATCH',
      body: { set: { status: '未开始' }, expectedVersion: 5 },
    });

    await act(async () => {
      select.value = '完成';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(calls.at(-1)?.body).toMatchObject({ set: { status: '完成' }, expectedVersion: 6 });
    expect(container.textContent).toContain('属性');
    expect(container.textContent).toContain('新建一行');
  });

  it('gives readers no edit controls', async () => {
    mount(false);
    await render();
    expect(container.querySelector('select[aria-label="状态"]')).toBeNull();
    expect(container.textContent).not.toContain('新建一行');
    expect(container.querySelector('button[aria-label="新建视图"]')).toBeNull();
    expect(container.textContent).toContain('完成');
  });
});

describe('database board', () => {
  const column = (name: string) => container.querySelector<HTMLElement>(`[data-board-column="${name}"]`)!;

  it('puts cards in one column per option and moves them with the card select', async () => {
    mount(true, asBoard);
    await render();
    expect([...container.querySelectorAll('[data-board-column]')].map((item) => item.getAttribute('data-board-column'))).toEqual([
      '未开始',
      '完成',
      '',
    ]);
    expect(column('完成').textContent).toContain('第一行');
    expect(column('').textContent).toContain('第二行');
    expect(column('').getAttribute('aria-label')).toBe('未设置（1）');

    const select = column('').querySelector<HTMLSelectElement>('select[aria-label="状态"]')!;
    await act(async () => {
      select.value = '完成';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(column('完成').textContent).toContain('第二行');
    expect(calls.at(-2)).toMatchObject({
      url: '/api/spaces/main/pages/r2/properties',
      method: 'PATCH',
      body: { set: { status: '完成' }, expectedVersion: 5 },
    });
    expect(calls.at(-1)).toMatchObject({
      url: '/api/spaces/main/databases/db1/views/v1/order',
      method: 'PUT',
      body: { docId: 'r2', order: ['r1', 'r2'] },
    });
  });

  it('shows readers the board without move controls', async () => {
    mount(false, asBoard);
    await render();
    expect(column('完成').textContent).toContain('第一行');
    expect(container.querySelector('select[aria-label="状态"]')).toBeNull();
  });
});

const localToday = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
};

const asCalendar = (value: DatabaseResult): DatabaseResult => ({
  ...value,
  database: { ...value.database, properties: [...value.database.properties, { key: 'due', name: '截止', type: 'date' }] },
  views: [{ id: 'v2', name: '日历', type: 'calendar', config: { dateProperty: 'due' }, position: 0, version: 1, updatedAt: value.rows[0]!.updatedAt }],
  viewId: 'v2',
  config: { dateProperty: 'due' },
  rows: [
    { ...value.rows[0]!, properties: { status: '完成', due: localToday() } },
    { ...value.rows[0]!, docId: 'r2', path: 'tasks/b.mdx', url: '/docs/main/tasks/b', title: '第二行', properties: {}, invalid: { due: '不是日期' } },
  ],
  total: 2,
});

describe('database calendar', () => {
  it('saves a dropped event on its new day and puts it back when the save fails', async () => {
    const row = result(true).rows[0]!;
    const rows = new Map([[row.docId, row]]);
    const drop = (id: string) => ({ event: { id, startStr: '2027-01-09' }, revert: vi.fn() });

    const saved = drop('r1');
    const change = vi.fn(async () => true);
    await dropEventOnDay(saved, rows, change);
    expect(change).toHaveBeenCalledWith(row, '2027-01-09');
    expect(saved.revert).not.toHaveBeenCalled();

    const failed = drop('r1');
    await dropEventOnDay(failed, rows, async () => false);
    expect(failed.revert).toHaveBeenCalledOnce();

    const unknown = drop('missing');
    const untouched = vi.fn(async () => true);
    await dropEventOnDay(unknown, rows, untouched);
    expect(unknown.revert).toHaveBeenCalledOnce();
    expect(untouched).not.toHaveBeenCalled();

    const readOnly = drop('r1');
    await dropEventOnDay(readOnly, new Map([[row.docId, { ...row, canEdit: false }]]), untouched);
    expect(readOnly.revert).toHaveBeenCalledOnce();
    expect(untouched).not.toHaveBeenCalled();
  });

  it('lists rows by date and changes a date without dragging on touch screens', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('max-width'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    mount(true, asCalendar);
    await render();
    for (let tries = 0; tries < 100 && !container.querySelector('[data-calendar]'); tries += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }
    const calendar = container.querySelector('[data-calendar]')!;
    expect(calendar.textContent).toContain('第一行');
    const list = container.querySelector('section[aria-label="改日期"]')!;
    expect(list.querySelector('[data-calendar-row="r1"]')).not.toBeNull();
    expect(list.querySelector('[data-calendar-row="r2"]')).not.toBeNull();

    const input = list.querySelector<HTMLInputElement>('[data-calendar-row="r2"] input[aria-label="截止"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '2027-03-04');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(calls.at(-1)).toMatchObject({
      url: '/api/spaces/main/pages/r2/properties',
      method: 'PATCH',
      body: { set: { due: '2027-03-04' }, expectedVersion: 5 },
    });
  });

  it('asks for a date property when there is none', async () => {
    mount(false, (value) => ({ ...asCalendar(value), database: value.database }));
    await render();
    expect(container.textContent).toContain('这个数据库还没有日期属性');
    expect(container.querySelector('[data-calendar]')).toBeNull();
  });
});
