import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import { type ReadinessReport, ReadinessService } from '../../../infrastructure/observability/ReadinessService';

interface ReadyBody {
  readonly status: 'ok' | 'unavailable';
  readonly checks: ReadinessReport['checks'];
}

/** Liveness and readiness probes. Public: never behind authentication. */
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
  async ready(): Promise<ReadyBody> {
    const report = await this.readiness.check();
    if (!report.ready) {
      const body: ReadyBody = { status: 'unavailable', checks: report.checks };
      throw new ServiceUnavailableException(body);
    }
    return { status: 'ok', checks: report.checks };
  }
}
