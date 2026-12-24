'use strict';

/**
 * Vercel entry point.
 *
 * Vercel runs one function per request and owns the HTTP server, so this does
 * what docker/docker-entrypoint.sh does for the API process: build the Nest
 * container, then hand every request to it. The difference is that it never
 * listens on a port and it reuses the container while the instance stays warm.
 *
 * It requires the compiled output rather than the TypeScript sources so the
 * whole graph resolves through CommonJS, the way `node dist/src/main` does in
 * the image. NestJS 12 publishes ESM entries too, and loading the sources from
 * an ES module picks those and then fails to require them.
 */
const express = require('express');
const { NestFactory } = require('@nestjs/core');
const { ExpressAdapter } = require('@nestjs/platform-express');
const { AppModule } = require('../dist/src/app.module');
const { setupApp } = require('../dist/src/app.setup');

const server = express();
let ready = null;

async function bootstrap() {
  const app = await NestFactory.create(
    AppModule,
    new ExpressAdapter(server),
    { logger: ['error', 'warn', 'log'] },
  );
  setupApp(app);
  // Initialises providers (crons, Prisma) without opening a port.
  await app.init();
}

module.exports = async function handler(request, response) {
  if (!ready) {
    ready = bootstrap().catch((error) => {
      // A failed boot must not be cached, or every later request fails too.
      ready = null;
      throw error;
    });
  }
  await ready;
  server(request, response);
};
