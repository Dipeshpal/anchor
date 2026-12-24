import 'reflect-metadata';
import express, { type Request, type Response } from 'express';
import { NestFactory } from '@nestjs/core';
import {
  ExpressAdapter,
  type NestExpressApplication,
} from '@nestjs/platform-express';
import { AppModule } from '../src/app.module.js';
import { setupApp } from '../src/app.setup.js';

/**
 * Vercel entry point.
 *
 * Vercel runs one function per request and owns the HTTP server, so instead of
 * `app.listen` this builds the Nest container on top of a bare Express app and
 * hands each request to it. The container is created once per instance and
 * reused while the instance stays warm.
 */
const server = express();

let ready: Promise<void> | null = null;

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(
    AppModule,
    new ExpressAdapter(server),
    { logger: ['error', 'warn', 'log'] },
  );
  setupApp(app);
  // Initialises providers (crons, schedulers, Prisma) without opening a port.
  await app.init();
}

export default async function handler(
  request: Request,
  response: Response,
): Promise<void> {
  if (!ready) {
    ready = bootstrap().catch((error: unknown) => {
      // A failed boot must not be cached, or every later request fails too.
      ready = null;
      throw error;
    });
  }
  await ready;
  server(request, response);
}
