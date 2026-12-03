import 'reflect-metadata';
import { WorkerModule } from './bootstrap/modules';
import { startNestProcess } from './bootstrap/startNestProcess';
import { loadConfig } from './infrastructure/config/env';

const config = loadConfig();
// SIGTERM/SIGINT: stop polling, finish in-flight messages, release unstarted ones, close, exit 0.
await startNestProcess(WorkerModule.forRoot(config), config, 'worker', config.http.workerPort);
