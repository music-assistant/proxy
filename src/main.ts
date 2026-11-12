import { NestFactory } from '@nestjs/core'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger'
import { AppModule, createHttpAdapter, HTTP_APP_OPTIONS, readPackageVersion } from './app.module.js'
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
  // Docs are served in dev/test by default; SWAGGER_ENABLED=true forces them
  // on anywhere (e.g. a production-mode container) without changing NODE_ENV.
  const swaggerEnabled = isDevelopment || process.env.SWAGGER_ENABLED === 'true'
  const app = await NestFactory.create<NestExpressApplication>(AppModule, createHttpAdapter(), {
    ...HTTP_APP_OPTIONS,
    logger: isDevelopment ? ['debug', 'verbose', 'log', 'warn', 'error'] : ['error'],
  })

  // x-powered-by is stripped by removePoweredByHeader, registered for every
  // route in AppModule. It moved there so it is covered by the suite: nothing
  // runs this function under test.

  //We store the context here so it is accesible in custom decorators as a singleton -- Do not remove
  contextHolder.setContext(app)

  // Setup Swagger documentation (dev/test by default, or SWAGGER_ENABLED=true -
  // the proxy's public surface is documented in the README; no need to serve
  // API docs in prod unless explicitly opted in)
  if (swaggerEnabled) {
    const config = new DocumentBuilder()
      .setTitle('Music Assistant Proxy')
      .setDescription('Caching reverse proxy for Music Assistant metadata providers')
      .setVersion(readPackageVersion())
      .build()
    const document = SwaggerModule.createDocument(app, config)
    SwaggerModule.setup('api', app, document)
  }

  // Get port from environment or default to 3002
  const port = process.env.PORT || 3002

  // Start listening
  await app.listen(port)

  logger.log(`Application is running on: http://localhost:${port}`)
  if (swaggerEnabled) {
    logger.log(`Swagger documentation available at: http://localhost:${port}/api`)
  }
}

// A rejection here must end the process with a failure code. With Sentry
// enabled, its unhandled-rejection integration runs in 'warn' mode: it reports
// the error and does NOT exit, and the open Redis connection then keeps a
// process with no HTTP listener alive indefinitely - healthy-looking to Docker's
// restart policy, down to every caller.
bootstrap().catch((error: unknown): void => {
  Logger.error(
    'Failed to start the application',
    error instanceof Error ? error.stack : String(error),
    'Bootstrap',
  )
  process.exit(1)
})
