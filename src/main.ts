import { installHttpMetrics } from './metrics/http-metrics.js'
import { NestFactory } from '@nestjs/core'
import type { NestExpressApplication } from '@nestjs/platform-express'
import { SwaggerModule } from '@nestjs/swagger'
import { AppModule, createHttpAdapter, HTTP_APP_OPTIONS } from './app.module.js'
import {
  exitAfterDeadline,
  listenHost,
  nestLogLevels,
  SHUTDOWN_HARD_DEADLINE_MS,
  swaggerEnabled,
} from './bootstrap-options.js'
import { readDefinedSetting } from './early-settings.js'
import { buildSwaggerDocument } from './swagger.js'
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
  // Docs are served in dev/test by default; SWAGGER_ENABLED=true forces them
  // on anywhere (e.g. a production-mode container) without changing NODE_ENV.
  //
  // Read through readDefinedSetting, not process.env: ConfigModule has not
  // copied `.env` into the environment yet, and a production worker
  // configured only there would otherwise get the development defaults (docs
  // served, debug logging). Same precedence as ConfigModule: the environment
  // wins whenever it defines the variable.
  const nodeEnv = readDefinedSetting('NODE_ENV')
  const serveSwagger = swaggerEnabled(nodeEnv, readDefinedSetting('SWAGGER_ENABLED'))
  const app = await NestFactory.create<NestExpressApplication>(AppModule, createHttpAdapter(), {
    ...HTTP_APP_OPTIONS,
    logger: nestLogLevels(nodeEnv),
  })

  installHttpMetrics(app)
  // x-powered-by is stripped by removePoweredByHeader, registered for every
  // route in AppModule. It moved there so it is covered by the suite: nothing
  // runs this function under test.

  //We store the context here so it is accesible in custom decorators as a singleton -- Do not remove
  contextHolder.setContext(app)

  // Setup Swagger documentation (dev/test by default, or SWAGGER_ENABLED=true;
  // the client contract is docs/INTERFACE.md, so production serves no docs
  // unless opted in, and the nginx reference keeps /api off the public edge)
  if (serveSwagger) {
    SwaggerModule.setup('api', app, buildSwaggerDocument(app))
  }

  // SIGTERM/SIGINT stop the timers, drain the HTTP server (HttpDrainService),
  // then close the stores, so a rolling restart cuts off no request. The
  // deadline is for a shutdown that hangs anyway.
  app.enableShutdownHooks()
  exitAfterDeadline(process, SHUTDOWN_HARD_DEADLINE_MS, (): void => {
    Logger.error('Shutdown did not finish in time; exiting', undefined, 'Bootstrap')
    process.exit(1)
  })

  // Get port from environment or default to 3002
  const port = process.env.PORT || 3002
  // Every interface unless LISTEN_HOST is set. A bare-metal worker behind
  // nginx sets 127.0.0.1, so it cannot be reached past the edge's rules.
  const host = listenHost(process.env.LISTEN_HOST)

  // Start listening
  if (host === undefined) {
    await app.listen(port)
  } else {
    await app.listen(port, host)
  }

  logger.log(`Application is running on port ${port}${host === undefined ? '' : ` (${host})`}`)
  if (serveSwagger) {
    logger.log(`Swagger documentation available at /api`)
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
