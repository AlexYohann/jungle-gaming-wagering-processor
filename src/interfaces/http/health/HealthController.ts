import { Controller, Get, Inject, Res } from '@nestjs/common';
import { Public } from '../../../infrastructure/auth/auth';
import { type ReadinessReport, ReadinessService } from '../../../infrastructure/observability/ReadinessService';
import type { HttpResponse } from '../httpTypes';

interface ReadyBody {
  readonly status: 'ok' | 'unavailable';
  readonly checks: ReadinessReport['checks'];
}

/** Liveness and readiness probes. Public: never behind authentication. */
@Public()
@Controller('health')
export class HealthController {
  constructor(@Inject(ReadinessService) private readonly readiness: ReadinessService) {}

  /** The process is up and serving HTTP. Does not touch dependencies. */
  @Get('live')
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  /** PostgreSQL and SQS are reachable: 200, otherwise 503 with the failing dependency. */
  @Get('ready')
  async ready(@Res({ passthrough: true }) response: HttpResponse): Promise<ReadyBody> {
    const report = await this.readiness.check();
    if (!report.ready) {
      response.status(503);
      return { status: 'unavailable', checks: report.checks };
    }
    return { status: 'ok', checks: report.checks };
  }
}
