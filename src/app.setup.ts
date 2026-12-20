import { type INestApplication, ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';

/** Shared HTTP configuration for main.ts and e2e tests. */
export function configureApp(app: INestApplication): void {
  // Receipt logos (data URLs up to 80KB, BL078) need more than the 100kb default.
  (app as NestExpressApplication).useBodyParser('json', { limit: '1mb' });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  const origins = (process.env.CORS_ORIGINS ?? 'http://localhost:5173,http://localhost:5174,http://localhost:5175,http://localhost:3000')
    .split(',')
    .map((s) => s.trim());
  app.enableCors({ origin: origins.includes('*') ? true : origins });
}
