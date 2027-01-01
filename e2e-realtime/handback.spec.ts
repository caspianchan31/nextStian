import type { Page, WebSocketRoute } from '@playwright/test';
import { expect, openInRoom, prose, roomStatus, savedContent, seedPage, test, typeAfter } from './fixtures';

/*
 * What a writer gets back when their connection drops: typing made offline reaches the room when
 * it comes back, unless the room moved on (a write from outside) or their access changed, in which
 * case the editor hands the unsaved text back as a diff.
 */

const TWO_PARAGRAPHS = '第一段。\n\n第二段。';
const RECONNECT = { timeout: 40_000 };
const handBack = (page: Page) => page.locator('section[aria-label="草稿对比"]');
/* Codes a close frame may carry; 1005 and 1006 only describe a close that had none. */
const sendable = (code: number | undefined) => (code === 1000 || (code !== undefined && code >= 3000 && code <= 4999) ? code : undefined);

/**
 * Passes the page's realtime sockets through to the server until `drop()`, which cuts them and
 * refuses new ones, as a lost network would, until `restore()`.
 */
async function network(page: Page) {
  let blocked = false;
  const open = new Set<{ socket: WebSocketRoute; server: WebSocketRoute }>();
  await page.routeWebSocket(/\/api\/realtime/, (socket) => {
    if (blocked) {
      void socket.close({ code: 1011, reason: 'offline' });
      return;
    }
    const server = socket.connectToServer();
    const pair = { socket, server };
    open.add(pair);
    socket.onClose((code, reason) => {
      open.delete(pair);
      void server.close({ code: sendable(code), reason });
    });
    server.onClose((code, reason) => {
      open.delete(pair);
      void socket.close({ code: sendable(code), reason });
    });
  });
  return {
    async drop() {
      blocked = true;
      const pairs = [...open];
      open.clear();
      await Promise.allSettled(pairs.flatMap(({ socket, server }) => [server.close(), socket.close({ code: 1011, reason: 'offline' })]));
    },
    restore() {
      blocked = false;
    },
  };
}

async function goOffline(peer: Page, link: Awaited<ReturnType<typeof network>>) {
  await link.drop();
  await expect(roomStatus(peer)).toHaveAttribute('data-state', 'offline');
}

async function docOf(page: Page, path: string) {
  const response = await page.request.get('/api/admin/doc', { params: { space: 'main', path } });
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()) as { docId: string; content: string; version: number };
}

test('typing during a network drop reaches the room once the connection is back', async ({ page, peer, tag }) => {
  const path = `rt-${tag}-offline.mdx`;
  const url = await seedPage(page, { path, title: `RT Offline ${tag}`, content: TWO_PARAGRAPHS });
  const link = await network(peer);
  await openInRoom(page, url);
  await openInRoom(peer, url);

  await goOffline(peer, link);
  await typeAfter(peer, '第二段。', '断网时写的');
  await expect(roomStatus(peer)).toHaveAttribute('data-state', 'offline');
  await expect(prose(page)).not.toContainText('断网时写的');

  link.restore();
  await expect(roomStatus(peer)).toHaveAttribute('data-state', 'live', RECONNECT);
  await expect(prose(page)).toContainText('第二段。断网时写的');
  await expect.poll(() => savedContent(page, path), { timeout: 25_000 }).toMatch(/第二段。断网时写的\r?\n?$/);
  for (const view of [page, peer]) await expect(handBack(view)).toHaveCount(0);
});

test('a write from outside while a writer is offline rebuilds the room and hands their typing back', async ({ page, peer, tag }) => {
  const path = `rt-${tag}-rebuilt.mdx`;
  const url = await seedPage(page, { path, title: `RT Rebuilt ${tag}`, content: TWO_PARAGRAPHS });
  const link = await network(peer);
  await openInRoom(page, url);
  await openInRoom(peer, url);

  await goOffline(peer, link);
  await typeAfter(peer, '第一段。', '离线时写的');

  const { content, version } = await docOf(page, path);
  const put = await page.request.put('/api/admin/doc', {
    data: { space: 'main', path, content: `${content.trimEnd()}\n\n外部写入的段落\n`, expectedVersion: version },
  });
  expect(put.status(), await put.text()).toBe(200);
  await expect(prose(page)).toContainText('外部写入的段落');

  link.restore();
  const shown = handBack(peer);
  await expect(shown).toBeVisible(RECONNECT);
  await expect(shown).toContainText('房间已按新版本重建');
  await expect(shown).toContainText('离线时写的');
  await expect(handBack(page)).toHaveCount(0);

  const saved = await savedContent(page, path);
  expect(saved).toContain('外部写入的段落');
  expect(saved).not.toContain('离线时写的');
});

test('losing edit access while offline refuses the reconnect and hands the typing back', async ({ page, peer, tag }) => {
  const path = `rt-${tag}-revoked.mdx`;
  const url = await seedPage(page, { path, title: `RT Revoked ${tag}`, content: TWO_PARAGRAPHS });
  const link = await network(peer);
  await openInRoom(page, url);
  await openInRoom(peer, url);
  const { docId } = await docOf(page, path);
  const params = { space: 'main', documentId: docId };
  const mine = await peer.request.get('/api/admin/doc/permissions', { params });
  expect(mine.status(), await mine.text()).toBe(200);
  const { self } = (await mine.json()) as { self: { subjectType: 'user'; subjectId: string } };

  await goOffline(peer, link);
  await typeAfter(peer, '第一段。', '撤权前离线写的');

  /* Only this page turns read-only for the second editor; the space role stays, so other tests are unaffected. */
  const restricted = await page.request.put('/api/admin/doc/permissions', {
    params,
    data: { accessMode: 'restricted', grants: [{ subjectType: self.subjectType, subjectId: self.subjectId, role: 'viewer' }] },
  });
  expect(restricted.status(), await restricted.text()).toBe(200);

  link.restore();
  const shown = handBack(peer);
  await expect(shown).toBeVisible(RECONNECT);
  await expect(shown).toContainText('你的编辑权限有变化');
  await expect(shown).toContainText('撤权前离线写的');

  await expect(roomStatus(page)).toHaveAttribute('data-state', 'live');
  await expect(handBack(page)).toHaveCount(0);
  expect(await savedContent(page, path)).not.toContain('撤权前离线写的');
});
