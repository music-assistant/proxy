/* eslint-disable @typescript-eslint/no-explicit-any */
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */
import { Controller, Get, Inject } from '@nestjs/common'
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger'

import { HEALTH_CONFIG } from './health.constants.js'
import type { HealthControllerConfigParams } from './health.module.js'
import { Version } from './health.models.js'
import { Public } from '../auth/public.decorator.js'

let lastTrigger = Date.now() - 60_000

/** Exposes load-balancer, heartbeat, version and test-exception health endpoints. */
// Public: nginx keeps these paths off the public hostname.
@Public()
@ApiTags('Health')
@Controller()
export class HealthController {
  constructor(@Inject(HEALTH_CONFIG) private config: HealthControllerConfigParams) {}

  /**
   * Lightweight liveness probe for the load balancer.
   * @returns An empty object with a 200 status.
   */
  @Get('__lbheartbeat__')
  @ApiOperation({ summary: 'Load balancer heartbeat check' })
  @ApiResponse({ status: 200, description: 'Service is alive' })
  lbheartbeat(): Record<string, any> {
    return {}
  }

  /**
   * Application heartbeat that includes any configured extra health data.
   * @returns The extra health data when provided, otherwise an empty object.
   */
  @Get('__heartbeat__')
  @ApiOperation({ summary: 'Application heartbeat check' })
  @ApiResponse({ status: 200, description: 'Application health data' })
  async heartbeat(): Promise<Record<string, any>> {
    if (this.config.extraHealthData) {
      return this.config.extraHealthData()
    }
    return {}
  }

  /**
   * Reports build/version information.
   * @returns The configured version (commit and version string).
   */
  @Get('__version__')
  @ApiOperation({ summary: 'Get application version information' })
  @ApiResponse({ status: 200, description: 'Version information', type: Version })
  versionData(): Version {
    return this.config.version
  }

  /**
   * Test endpoint that throws once per minute to exercise error handling.
   * @returns The string `'Too Frequent'` when called within the rate-limit window.
   * @throws Error a test exception when at least 60s have elapsed since the last trigger.
   */
  @Get('__exception__')
  @ApiOperation({ summary: 'Test exception endpoint (rate limited)' })
  @ApiResponse({ status: 200, description: 'Too frequent response' })
  @ApiResponse({ status: 500, description: 'Test exception thrown' })
  exc(): string {
    // Limit how frequently this could be abused.
    const now = Date.now()
    if (now - lastTrigger >= 60_000) {
      lastTrigger = now
      throw new Error('Test Exception')
    }
    return 'Too Frequent'
  }
}
