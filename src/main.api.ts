import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ApiModule } from './bootstrap/modules';
import { loadConfig } from './infrastructure/config/env';

const config = loadConfig();
const app = await NestFactory.create(ApiModule.forRoot(config));
// SIGTERM/SIGINT: stop accepting requests, finish in-flight ones, close the pool.
app.enableShutdownHooks();
await app.listen(config.http.apiPort, '0.0.0.0');
