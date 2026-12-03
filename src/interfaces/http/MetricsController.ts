import { Controller, Get, Header, Inject } from '@nestjs/common';
import { Public } from '../../infrastructure/auth/auth';
import { PrometheusMetrics } from '../../infrastructure/observability/PrometheusMetrics';
import { APP_METRICS } from '../../infrastructure/tokens';

/** Prometheus scrape endpoint. Public, like health. */
@Public()
@Controller('metrics')
export class MetricsController {
  constructor(@Inject(APP_METRICS) private readonly metrics: PrometheusMetrics) {}

  @Get()
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  async scrape(): Promise<string> {
    return this.metrics.registry.metrics();
  }
}
