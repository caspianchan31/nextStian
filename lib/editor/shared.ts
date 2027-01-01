/**
 * The block editor's realtime extensions: Tiptap's own Yjs binding and other people's carets.
 * Loaded only when a page joins a room, so single-user editing does not ship Yjs.
 */
import type { Extensions } from '@tiptap/core';
import { Collaboration, isChangeOrigin } from '@tiptap/extension-collaboration';
import { CollaborationCaret } from '@tiptap/extension-collaboration-caret';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { Transaction } from '@tiptap/pm/state';
import type { Doc } from 'yjs';
import { colorSlot } from '@/lib/client/person-color';
import { FIELD } from '@/lib/realtime/protocol';

/** A change that came from the room rather than from this writer. */
export const fromRoom = (transaction: Transaction) => isChangeOrigin(transaction);

/* The server fills in `user` from the session; a browser never names itself. */
const personOf = (user: Record<string, unknown>) => ({
  id: typeof user.id === 'string' ? user.id : '',
  name: typeof user.name === 'string' && user.name ? user.name : '协作者',
});

export function sharedExtensions({ provider, ydoc }: { provider: HocuspocusProvider; ydoc: Doc }): Extensions {
  return [
    Collaboration.configure({ document: ydoc, field: FIELD, provider }),
    CollaborationCaret.configure({
      provider,
      user: {},
      render: (user) => {
        const person = personOf(user);
        const caret = document.createElement('span');
        caret.className = 'ns-caret';
        caret.dataset.color = String(colorSlot(person.id));
        const label = document.createElement('span');
        label.className = 'ns-caret-label';
        label.textContent = person.name;
        caret.append(label);
        return caret;
      },
      selectionRender: (user) => ({
        nodeName: 'span',
        class: 'ns-caret-selection',
        'data-color': String(colorSlot(personOf(user).id)),
      }),
    }),
  ];
}
