import { randomUUID } from 'node:crypto';

/** The few request/response members the controllers use (keeps express types out of the code). */
export interface HttpRequest {
  headers: Record<string, string | string[] | undefined>;
  method?: string;
  url?: string;
}

export interface HttpResponse {
  status(code: number): unknown;
  setHeader(name: string, value: string): unknown;
  headersSent?: boolean;
}

export function header(request: HttpRequest, name: string): string | undefined {
  const value = request.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

const CORRELATION_HEADER = 'x-correlation-id';
const VALID_CORRELATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Correlation id from `X-Correlation-Id` (if well-formed) or a new one; echoed on the response. */
export function correlationIdOf(request: HttpRequest, response: HttpResponse): string {
  const incoming = header(request, CORRELATION_HEADER);
  const correlationId = incoming !== undefined && VALID_CORRELATION_ID.test(incoming) ? incoming : randomUUID();
  response.setHeader('X-Correlation-Id', correlationId);
  return correlationId;
}
