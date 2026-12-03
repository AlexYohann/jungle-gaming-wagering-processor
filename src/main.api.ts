import 'reflect-metadata';
import { ApiModule } from './bootstrap/modules';
import { startNestProcess } from './bootstrap/startNestProcess';
import { loadConfig } from './infrastructure/config/env';

const config = loadConfig();
// SIGTERM/SIGINT: stop accepting requests, finish in-flight ones, close the pool, exit 0.
await startNestProcess(ApiModule.forRoot(config), config, 'api', config.http.apiPort);
