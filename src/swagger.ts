import type { INestApplication } from '@nestjs/common'
import { DocumentBuilder, type OpenAPIObject, SwaggerModule } from '@nestjs/swagger'
import { readPackageVersion } from './app.module.js'
import { PROXY_TOKEN_SCHEME } from './swagger.constants.js'

/**
 * Builds the OpenAPI document served at `/api`: the auth endpoints, the
 * proxy route and its bearer scheme, and the operational endpoints. The
 * client contract in prose is docs/INTERFACE.md.
 * @param app - The application.
 * @returns The document.
 */
export function buildSwaggerDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('Music Assistant Proxy')
    .setDescription(
      'Caching reverse proxy for Music Assistant metadata providers. Register an Ed25519 key ' +
        '(POST /register), exchange a signed assertion for a token (POST /token), then call ' +
        '/v1/<provider>/<path> with it. Full contract: docs/INTERFACE.md.',
    )
    .setVersion(readPackageVersion())
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        description:
          'The proxy access token from POST /token. Never a provider or user token: those are refused with 400.',
      },
      PROXY_TOKEN_SCHEME,
    )
    .build()
  return SwaggerModule.createDocument(app, config)
}
