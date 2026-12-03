import { type ArgumentsHost, Catch, type ExceptionFilter } from '@nestjs/common';
import type { AppLogger } from '../../application/ports/telemetry';
import { toHttpError, type TransientErrorDetector } from './errorMapping';
import type { HttpRequest, HttpResponse } from './httpTypes';

interface JsonResponse extends HttpResponse {
  json(body: unknown): unknown;
}

/** Global filter: every error leaves as `{ error: { code, message, retryable } }` with a consistent status. */
@Catch()
export class HttpErrorFilter implements ExceptionFilter {
  constructor(
    private readonly logger: AppLogger,
    private readonly isTransient: TransientErrorDetector,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const response = http.getResponse<JsonResponse>();
    const request = http.getRequest<HttpRequest>();
    const mapped = toHttpError(exception, this.isTransient);
    const context = { method: request.method, url: request.url?.split('?')[0], httpStatus: mapped.status, code: mapped.body.error.code };
    if (mapped.status >= 500) {
      this.logger.error('request failed', { ...context, err: exception });
    } else {
      this.logger.debug('request rejected', context);
    }
    if (response.headersSent === true) {
      return;
    }
    for (const [name, value] of Object.entries(mapped.headers)) {
      response.setHeader(name, value);
    }
    response.status(mapped.status);
    response.json(mapped.body);
  }
}
