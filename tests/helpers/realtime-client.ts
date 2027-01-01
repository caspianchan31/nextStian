/** A browser stand-in for a realtime room: a Yjs document and the Hocuspocus provider. */
import { HocuspocusProvider, WebSocketStatus } from '@hocuspocus/provider';
import type { Schema } from '@tiptap/pm/model';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import {
  CLOSE_DELETED,
  CLOSE_REBUILT,
  CLOSE_REVOKED,
  DENY_STALE,
  FIELD,
  INJECTED,
  INJECTED_ACK,
  INJECTION_FIELD,
} from '@/lib/realtime/protocol';
import { socketWith } from './realtime-server';

export type ClientState = 'connecting' | 'synced' | 'stale' | 'revoked' | 'deleted' | 'denied';

/** What a signed-in browser tab sends with its upgrade. */
export interface Browser {
  url: string;
  origin: string;
  cookie: string;
}

export async function until(check: () => boolean, timeoutMs = 10_000, what = 'condition'): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export class TestClient {
  readonly ydoc = new Y.Doc();
  readonly provider: HocuspocusProvider;
  state: ClientState = 'connecting';
  reasons: string[] = [];
  /** When the server last told this client it was closed or refused. */
  closedAt = 0;
  /** The last injected version this client has applied and confirmed. */
  injected = 0;
  /** Injections the server announced before their content had arrived; must stay empty. */
  announcedEarly: number[] = [];
  /**
   * The document as it was before each remote change that arrived while this client still had
   * unconfirmed edits. A merge can drop those edits, so the hand back diff reads these too.
   */
  private unconfirmed: Uint8Array[] = [];
  private synced = false;
  private ready = false;

  constructor(browser: Browser, readonly name: string, readonly schema: Schema) {
    this.provider = new HocuspocusProvider({
      url: browser.url,
      name,
      WebSocketPolyfill: socketWith({ cookie: browser.cookie, origin: browser.origin }),
      document: this.ydoc,
      delay: 50,
      initialDelay: 0,
      factor: 1,
      minDelay: 50,
      maxDelay: 100,
      jitter: false,
      maxAttempts: 0,
      onSynced: ({ state }) => {
        this.synced = state;
        this.becomeReady();
      },
      onAuthenticationFailed: ({ reason }) => this.stop(reason),
      /*
       * Messages arrive in order, so every injected version is applied by the time this is read.
       * The first one after a sync also says the room is ready for typing.
       */
      onStateless: ({ payload }) => {
        const [kind, id] = payload.split(':');
        if (kind !== INJECTED) return;
        const applied = Number(this.ydoc.getMap(INJECTION_FIELD).get('count') ?? 0);
        if (applied < Number(id)) this.announcedEarly.push(Number(id));
        this.provider.sendStateless(`${INJECTED_ACK}:${id}`);
        this.injected = Number(id);
        this.ready = true;
        this.becomeReady();
      },
      onClose: ({ event }) => {
        /* Other closes, such as a server restart, are retried by the provider. */
        if (event.reason === CLOSE_REBUILT || event.reason === CLOSE_REVOKED || event.reason === CLOSE_DELETED) {
          this.stop(event.reason);
        } else {
          if (this.state === 'synced') this.state = 'connecting';
          this.synced = this.ready = false;
        }
      },
    });
    this.ydoc.on('beforeTransaction', (transaction) => {
      if (transaction.local) {
        if (this.state === 'synced' && !this.provider.hasUnsyncedChanges) this.unconfirmed = [];
      } else if (this.provider.hasUnsyncedChanges || this.state !== 'synced') {
        this.unconfirmed.push(Y.encodeStateAsUpdate(this.ydoc));
      }
    });
  }

  private becomeReady() {
    if (this.state === 'connecting' && this.synced && this.ready) this.state = 'synced';
  }

  private stop(reason: string) {
    this.reasons.push(reason);
    this.closedAt = Date.now();
    if (reason === DENY_STALE || reason === CLOSE_REBUILT) this.state = 'stale';
    else if (reason === CLOSE_REVOKED) this.state = 'revoked';
    else if (reason === CLOSE_DELETED) this.state = 'deleted';
    else if (this.state !== 'stale') this.state = 'denied';
    /* A stale or refused client stops talking to the room; its work is shown to the user instead. */
    this.provider.disconnect();
  }

  static async open(browser: Browser, name: string, schema: Schema): Promise<TestClient> {
    const client = new TestClient(browser, name, schema);
    await until(() => client.state !== 'connecting', 10_000, `${name} to sync`);
    return client;
  }

  get fragment() {
    return this.ydoc.getXmlFragment(FIELD);
  }

  offline() {
    this.provider.disconnect();
  }

  /** Reconnects once the old socket has closed; the provider ignores a connect before that. */
  async online() {
    const socket = this.provider.configuration.websocketProvider;
    await until(() => socket.status === WebSocketStatus.Disconnected, 5_000, `${this.name} to go offline`);
    void socket.connect();
  }

  doc() {
    return yXmlFragmentToProseMirrorRootNode(this.fragment, this.schema);
  }

  text(): string {
    return this.doc().textBetween(0, this.doc().content.size, '\n', '\n');
  }

  /** Everything this client showed while its edits were unconfirmed: what a hand back diff covers. */
  intended(): string {
    const texts = this.unconfirmed.map((update) => {
      const copy = new Y.Doc();
      Y.applyUpdate(copy, update);
      const node = yXmlFragmentToProseMirrorRootNode(copy.getXmlFragment(FIELD), this.schema);
      return node.textBetween(0, node.content.size, '\n', '\n');
    });
    return [this.text(), ...texts].join('\n');
  }

  /** The edits the editor binding makes for typing a new paragraph. */
  insertParagraph(index: number, text: string) {
    const count = this.fragment.length;
    const paragraph = new Y.XmlElement('paragraph');
    for (const [key, value] of Object.entries(this.schema.nodes.paragraph.create().attrs)) {
      if (value !== null) paragraph.setAttribute(key, value);
    }
    paragraph.insert(0, [new Y.XmlText(text)]);
    this.ydoc.transact(() => this.fragment.insert(Math.min(index, count), [paragraph]));
  }

  /** Typing at the end of a top level paragraph; false when the page has none. */
  appendToParagraph(index: number, text: string): boolean {
    const paragraphs = this.fragment.toArray().filter(
      (item): item is Y.XmlElement => item instanceof Y.XmlElement && item.nodeName === 'paragraph',
    );
    if (!paragraphs.length) return false;
    const paragraph = paragraphs[index % paragraphs.length];
    const last = paragraph.get(paragraph.length - 1);
    this.ydoc.transact(() => {
      if (last instanceof Y.XmlText) last.insert(last.length, text);
      else paragraph.insert(paragraph.length, [new Y.XmlText(text)]);
    });
    return true;
  }

  /** Every change of this client has reached the room, or the client knows it never will. */
  get settled() {
    if (this.state === 'synced') return this.provider.isSynced && !this.provider.hasUnsyncedChanges;
    return this.state !== 'connecting';
  }

  destroy() {
    this.provider.destroy();
    this.ydoc.destroy();
  }
}
