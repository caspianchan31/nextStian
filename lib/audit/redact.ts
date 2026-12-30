const SENSITIVE_KEY = /secret|token|password|passwd|hash|authorization|cookie|credential|api_?key|user_?agent|^ip(_?address)?$/i;
const EMAIL = /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const SECRET_VALUE = /\b(?:sk_doc_|nt_oat_|nt_ort_|code_|secret_|whsec_)[A-Za-z0-9_-]{16,}/g;
const URL_DETAIL = /(https?:\/\/)(?:[^\s/@]+@)?([^\s/?#]+)[^\s]*/g;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;

export function redactText(value: string): string {
  return value
    .replace(SECRET_VALUE, '[redacted]')
    .replace(URL_DETAIL, '$1$2')
    .replace(EMAIL, '$1***@$2')
    .replace(IPV4, '[ip]');
}

/** Removes secrets and personal contact details before audit data leaves the server. */
export function redactValue(value: unknown, key = '', depth = 0): unknown {
  if (typeof value === 'string') return SENSITIVE_KEY.test(key) ? '[redacted]' : redactText(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= 8) return '[truncated]';
  if (Array.isArray(value)) return value.map((item) => redactValue(item, key, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, redactValue(item, name, depth + 1)]));
}
