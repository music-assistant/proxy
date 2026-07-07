// Sentry instrumentation must be the first import so it can hook module loading.
import './instrument.js'
import { NestFactory } from '@nestjs/core'
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger'
import { AppModule } from './app.module.js'
import { Logger } from '@nestjs/common'
import contextHolder from './shared/context-holder.js'

/**
 * Bootstrap the NestJS application
 * Creates the app instance and starts listening on the configured port
 *
 * Note: Environment variable validation is handled by ConfigModule with class-validator schema
 * in app.module.ts. NestJS will automatically validate and fail fast on startup
 * if any required configuration is missing or invalid.
 */
async function bootstrap(): Promise<void> {
  const logger = new Logger('Bootstrap')

  // Create NestJS application
  // ConfigModule will validate environment variables using class-validator schema
  const isDevelopment = process.env.NODE_ENV !== 'production'
  const app = await NestFactory.create(AppModule, {
    logger: isDevelopment ? ['debug', 'verbose', 'log', 'warn', 'error'] : ['error'],
  })

  //We store the context here so it is accesible in custom decorators as a singleton -- Do not remove
  contextHolder.setContext(app)

  // Setup Swagger documentation (development only — the proxy's public
  // surface is documented in the README; no need to serve API docs in prod)
  if (isDevelopment) {
    const config = new DocumentBuilder()
      .setTitle('Music Assistant Proxy')
      .setDescription('Caching reverse proxy for Music Assistant metadata providers')
      .setVersion('0.1')
      .build()
    const document = SwaggerModule.createDocument(app, config)
    SwaggerModule.setup('api', app, document)
  }

  // Get port from environment or default to 3002
  const port = process.env.PORT || 3002

  // Start listening
  await app.listen(port)

  logger.log(`Application is running on: http://localhost:${port}`)
  if (isDevelopment) {
    logger.log(`Swagger documentation available at: http://localhost:${port}/api`)
  }
}

void bootstrap()
