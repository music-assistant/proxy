import { plainToInstance } from 'class-transformer'
import { validateSync } from 'class-validator'
import { EnvironmentVariables } from './config-schema.js'

/**
 * Validates environment variables using class-validator
 * This function is called by NestJS ConfigModule during application bootstrap
 * @param config - Raw environment variables object
 * @returns Validated configuration object
 * @throws Error if validation fails with detailed error messages
 */
export function validate(config: Record<string, unknown>): EnvironmentVariables {
  const validatedConfig = plainToInstance(EnvironmentVariables, config, {
    enableImplicitConversion: true,
  })

  const errors = validateSync(validatedConfig, {
    skipMissingProperties: false,
    whitelist: true,
    forbidNonWhitelisted: false,
  })

  if (errors.length > 0) {
    const errorMessages: string[] = []

    errors.forEach((error) => {
      if (error.constraints) {
        const currentValue = config[error.property]
        const displayValue =
          currentValue === undefined || currentValue === '' ? '(not set)' : `"${currentValue}"`

        errorMessages.push(`\n  ${error.property}:`)
        errorMessages.push(`    Current value: ${displayValue}`)
        Object.values(error.constraints).forEach((message) => {
          errorMessages.push(`    • ${message.replace(/.*? /, '')}`)
        })
      }
    })

    throw new Error(
      `❌ Configuration validation failed:\n${errorMessages.join('\n')}\n\nPlease check your .env file and ensure all required variables are set correctly.`,
    )
  }

  return validatedConfig
}
