import type {
  CreatedPage,
  CreatePageRequest,
  DeletedPage,
  ErrorBody,
  operations,
  PageActionList,
  PageActionRun,
  PageList,
  PageResponse,
  PlatformMeta,
  ProposedPage,
  ProposedPageUpdate,
  RunPageActionRequest,
  SearchPage,
  SearchResults,
  UpdatedPage,
  UpdatePageRequest,
} from './generated/rest.js';

type QueryOf<Operation extends keyof operations> = NonNullable<operations[Operation]['parameters']['query']>;

export type ListPagesQuery = QueryOf<'listPages'>;
export type GetPageQuery = QueryOf<'getPage'>;
export type DeletePageQuery = QueryOf<'deletePage'>;
export type ListPageActionsQuery = QueryOf<'listPageActions'>;
export type SearchQuery = QueryOf<'search'>;

export interface RestClientOptions {
  /** Origin of the instance, such as `https://docs.example.com`. */
  baseUrl: string;
  /** API key or OAuth access token. Leave out to read public content anonymously. */
  token?: string;
  fetch?: typeof globalThis.fetch;
}

export class NextStianApiError extends Error {
  readonly status: number;
  /** The `error` field of the response, or `redirect_not_followed`, `http_error`, `invalid_response`. */
  readonly code: string;
  /** The whole error body, with details such as `currentVersion`. */
  readonly body: ErrorBody | undefined;

  constructor(status: number, code: string, message: string, body?: ErrorBody) {
    super(message);
    this.name = 'NextStianApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

type QueryValue = string | number | string[] | undefined;

function segment(value: string): string {
  if (value === '' || value === '.' || value === '..') throw new TypeError(`Invalid path segment "${value}"`);
  return encodeURIComponent(value);
}

export function createRestClient(options: RestClientOptions) {
  const base = new URL(options.baseUrl);
  if (base.protocol !== 'http:' && base.protocol !== 'https:') {
    throw new TypeError('baseUrl must be an http or https URL');
  }
  const root = base.href.replace(/\/+$/, '');
  const send = options.fetch ?? globalThis.fetch.bind(globalThis);

  async function request<T>(
    method: string,
    path: string,
    input: { query?: object; body?: object } = {},
  ): Promise<T> {
    const url = new URL(`${root}${path}`);
    for (const [key, value] of Object.entries((input.query ?? {}) as Record<string, QueryValue>)) {
      if (value !== undefined) url.searchParams.set(key, Array.isArray(value) ? value.join(',') : String(value));
    }
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    if (input.body) headers['Content-Type'] = 'application/json';

    // A redirect could carry the token or the document body to another host.
    const response = await send(url.href, {
      method,
      headers,
      redirect: 'manual',
      ...(input.body ? { body: JSON.stringify(input.body) } : {}),
    });
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      throw new NextStianApiError(response.status, 'redirect_not_followed', 'The server answered with a redirect');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(await response.text());
    } catch {
      parsed = undefined;
    }
    if (!response.ok) {
      const body = parsed as Partial<ErrorBody> | undefined;
      if (typeof body?.error === 'string') {
        throw new NextStianApiError(response.status, body.error, body.message ?? body.error, body as ErrorBody);
      }
      throw new NextStianApiError(response.status, 'http_error', `HTTP ${response.status}`);
    }
    if (parsed === undefined) {
      throw new NextStianApiError(response.status, 'invalid_response', 'The response is not JSON');
    }
    return parsed as T;
  }

  return {
    getMeta: () => request<PlatformMeta>('GET', '/api/v1/meta'),
    listPages: (query: ListPagesQuery = {}) => request<PageList>('GET', '/api/v1/pages', { query }),
    createPage: (body: CreatePageRequest) =>
      request<CreatedPage | ProposedPage>('POST', '/api/v1/pages', { body }),
    getPage: (id: string, query: GetPageQuery = {}) =>
      request<PageResponse>('GET', `/api/v1/pages/${segment(id)}`, { query }),
    updatePage: (id: string, body: UpdatePageRequest) =>
      request<UpdatedPage | ProposedPageUpdate>('PUT', `/api/v1/pages/${segment(id)}`, { body }),
    deletePage: (id: string, query: DeletePageQuery = {}) =>
      request<DeletedPage>('DELETE', `/api/v1/pages/${segment(id)}`, { query }),
    listPageActions: (id: string, query: ListPageActionsQuery = {}) =>
      request<PageActionList>('GET', `/api/v1/pages/${segment(id)}/actions`, { query }),
    runPageAction: (id: string, actionId: string, body: RunPageActionRequest = {}) =>
      request<PageActionRun>('POST', `/api/v1/pages/${segment(id)}/actions/${segment(actionId)}`, { body }),
    search: (query: Omit<SearchQuery, 'format' | 'page' | 'pageSize' | 'facets'>) =>
      request<SearchResults>('GET', '/api/search', { query }),
    searchPaged: (query: Omit<SearchQuery, 'format' | 'limit'>) =>
      request<SearchPage>('GET', '/api/search', { query: { ...query, format: 'notion' } }),
  };
}

export type RestClient = ReturnType<typeof createRestClient>;
