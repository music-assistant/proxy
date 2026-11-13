import { Global, Module } from '@nestjs/common'
import { ConfigModule } from '@nestjs/config'
import { AppleMusicTokenService } from './apple-music-token.service.js'
import { CredentialRegistryService } from './credential-registry.service.js'

/**
 * Global so that any layer can scrub text without threading the registry
 * through its constructor chain. The registry and the Apple Music token watch
 * are exported; the catalog and the deny lists are plain modules imported
 * directly where needed.
 */
@Global()
@Module({
  imports: [ConfigModule],
  providers: [CredentialRegistryService, AppleMusicTokenService],
  exports: [CredentialRegistryService, AppleMusicTokenService],
})
export class CredentialsModule {}
