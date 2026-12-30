import { errorResponse, readBody } from '../auth/guard';
import { assertTrustedRequest } from '../auth/network';
import { cacheControlFor, resolvePrincipal } from '../auth/principal';
import type { Principal } from '../auth/types';

/** Trusted origin, resolved principal, JSON in and out, never cached across identities. */
export async function collabRoute(
  request: Request,
  task: (principal: Principal, body: () => Promise<Record<string, unknown>>) => Promise<unknown>,
): Promise<Response> {
  let response: Response;
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const result = await task(principal, () => readBody(request));
    response =
      result instanceof Response
        ? result
        : Response.json(result, { headers: { 'Cache-Control': cacheControlFor(principal) } });
  } catch (error) {
    response = errorResponse(error);
  }
  response.headers.set('Vary', 'Authorization, Cookie');
  return response;
}
