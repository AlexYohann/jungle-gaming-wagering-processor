import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './bootstrap/modules';
import { loadConfig } from './infrastructure/config/env';

const config = loadConfig();
const app = await NestFactory.create(WorkerModule.forRoot(config));
// SIGTERM/SIGINT: shutdown hooks will stop the SQS consumer and workers (Phase 5) and close the pool.
app.enableShutdownHooks();
await app.listen(config.http.workerPort, '0.0.0.0');
