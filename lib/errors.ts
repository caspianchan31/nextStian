export type ErrorCode =
  | 'bad_request'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'already_exists'
  | 'has_children'
  | 'confirmation_required'
  | 'version_conflict'
  | 'invalid_content';

const statusByCode: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  already_exists: 409,
  has_children: 409,
  confirmation_required: 409,
  version_conflict: 409,
  invalid_content: 422,
};

export class DocsError extends Error {
  /** Extra HTTP response headers, such as `Retry-After`. */
  responseHeaders?: Record<string, string>;

  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'DocsError';
  }

  get status(): number {
    return statusByCode[this.code];
  }

  toJSON() {
    return { error: this.code, message: this.message, ...this.details };
  }
}
