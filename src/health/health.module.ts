/* eslint-disable @typescript-eslint/no-explicit-any */
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */
import { Version } from './health.models.js'
import { DynamicModule, Module, ModuleMetadata } from '@nestjs/common'

import { HEALTH_CONFIG } from './health.constants.js'
import { HealthController } from './health.controller.js'

export interface HealthControllerConfigParams {
  version: Version
  extraHealthData?: () => Promise<Record<string, any>>
}
// TODO: The health module was just copied from the service hub project, so it may need some adjustments. no correct version is returned yet.
export interface HealthModuleAsyncParams extends Pick<ModuleMetadata, 'imports' | 'providers'> {
  useFactory: (
    ...args: any[]
  ) => HealthControllerConfigParams | Promise<HealthControllerConfigParams>
  inject?: any[]
}

@Module({
  controllers: [HealthController],
})
/** Configurable health module exposing the health endpoints. */
export class HealthModule {
  /**
   * Registers the module with a static configuration value.
   * @param options - The version and optional extra health data provider.
   * @returns The configured dynamic module.
   */
  static register(options: HealthControllerConfigParams): DynamicModule {
    return {
      module: HealthModule,
      providers: [{ provide: HEALTH_CONFIG, useValue: options }],
    }
  }

  /**
   * Registers the module with an async factory for its configuration.
   * @param options - The factory, its injected dependencies and imports.
   * @returns The configured dynamic module.
   */
  static forRootAsync(options: HealthModuleAsyncParams): DynamicModule {
    return {
      module: HealthModule,
      imports: options.imports,
      providers: [
        {
          provide: HEALTH_CONFIG,
          useFactory: options.useFactory,
          inject: options.inject || [],
        },
      ],
    }
  }
}
