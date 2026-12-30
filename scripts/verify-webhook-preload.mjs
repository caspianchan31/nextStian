/**
 * Loaded into the `verify.mjs` server process with `--import`. It routes the webhook
 * requests for one public test address to a local receiver, so the check needs no
 * outbound network and production SSRF rules stay unchanged.
 */
import http from 'node:http';
import https from 'node:https';

const receiver = process.env.NEXTSTIAN_VERIFY_WEBHOOK_RECEIVER;

if (receiver) {
  const { hostname, port } = new URL(receiver);
  const realRequest = https.request;
  https.request = function request(options, ...rest) {
    if (options?.hostname !== '203.0.114.10') return realRequest.call(https, options, ...rest);
    const { method, path, headers } = options;
    return http.request({ method, path, headers, hostname, port }, ...rest);
  };
}
