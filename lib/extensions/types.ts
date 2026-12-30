import type { ActorType } from '../auth/types';
import type { WebhookMessage } from '../webhooks/envelope';

/*
 * Extensions are trusted code compiled into the app. These interfaces limit the data an
 * extension receives and what the core does with its answer. They are not a sandbox.
 */

export interface SearchProviderPage {
  pageId: string;
  spaceSlug: string;
  url: string;
  title: string;
  version: number;
}

export interface SearchProviderHit {
  pageId: string;
  /** Heading anchor without `#`. An anchor in another format is ignored. */
  anchor?: string;
}

export interface SearchProvider {
  id: string;
  /**
   * Ranks pages from `pages`, which holds only what the caller may read. IDs outside that list
   * are discarded. Return `null` to let the built-in search answer.
   */
  search(request: {
    query: string;
    limit: number;
    pages: ReadonlyArray<SearchProviderPage>;
    signal: AbortSignal;
  }): Promise<ReadonlyArray<SearchProviderHit> | null>;
}

export interface WebhookSink {
  id: string;
  /** Best effort: a failure is logged and never retried. */
  receive(event: WebhookMessage, context: { signal: AbortSignal }): Promise<void> | void;
}

export interface PageActionContext {
  page: {
    pageId: string;
    spaceSlug: string;
    path: string;
    title: string;
    url: string;
    version: number;
    content: string;
  };
  actor: { type: ActorType; name: string };
  signal: AbortSignal;
}

export interface PageActionResult {
  message?: string;
  /** Only `http:` and `https:` URLs reach the client. */
  url?: string;
}

export interface PageAction {
  /** URL segment: lowercase letters, digits, `-` and `_`. */
  id: string;
  label: string;
  /** `write` also requires edit permission on the page. Neither level lets the action edit it. */
  requires: 'read' | 'write';
  run(context: PageActionContext): Promise<PageActionResult | void>;
}

export interface Extensions {
  searchProvider?: SearchProvider;
  webhookSinks: ReadonlyArray<WebhookSink>;
  pageActions: ReadonlyArray<PageAction>;
}
