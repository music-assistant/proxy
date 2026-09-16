import { Global, Module } from '@nestjs/common'
import { ConfigModule } from '@nestjs/config'
import { CredentialRegistryService } from './credential-registry.service.js'

/**
 * Global so that any layer can scrub text without threading the registry
 * through its constructor chain. Only the registry is exported; the catalog
 * and the deny lists are plain modules imported directly where needed.
 */
@Global()
@Module({
  imports: [ConfigModule],
  providers: [CredentialRegistryService],
  exports: [CredentialRegistryService],
})
export class CredentialsModule {}
