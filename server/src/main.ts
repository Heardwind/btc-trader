import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { config } from './config';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  // HOST=127.0.0.1 keeps the API and dashboard off every public interface (deploy/: reach it through an SSH tunnel).
  // Unset: Node's default (all interfaces), as before.
  const host = process.env.HOST || undefined;
  if (host) await app.listen(config.port, host);
  else await app.listen(config.port);
  console.log(`API on http://${host ?? 'localhost'}:${config.port}/api/overview`);
}

void bootstrap();
