import {
  Controller,
  Get,
  NotFoundException,
  Param,
  Req,
  UnauthorizedException,
} from '@nestjs/common'
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger'
import type { Request } from 'express'
import { REFUSED_MESSAGE } from '../proxy/proxy.service.js'
import { PROXY_TOKEN_SCHEME } from '../swagger.constants.js'
import { isAggregateKind, parseAggregateQuery } from './aggregate-query.js'
import { type AggregateAnswer, AggregateService } from './aggregate.service.js'

/**
 * `GET /v1/aggregate/{kind}`: what the MusicBrainz mirror knows of one item,
 * gathered in Music Assistant's own lookup order. Registered ahead of the
 * catch-all provider route, which would otherwise take `aggregate` for a
 * provider key.
 */
@ApiTags('Aggregate')
@ApiBearerAuth(PROXY_TOKEN_SCHEME)
@Controller('v1')
export class AggregateController {
  constructor(private readonly aggregates: AggregateService) {}

  /**
   * Answers one aggregate. The global `Cache-Control: no-store` default stays:
   * the answer is assembled per request and never cached as a whole.
   * @param kind - artist, album or track.
   * @param req - The incoming request; its raw query holds the evidence.
   * @returns The answer.
   * @throws NotFoundException (the shared refusal) for another kind.
   * @throws BadRequestException naming the parameter for a query it refuses.
   */
  @Get('aggregate/:kind')
  @ApiOperation({ summary: "One item's MusicBrainz answers, in Music Assistant's lookup order" })
  @ApiParam({ name: 'kind', enum: ['artist', 'album', 'track'] })
  @ApiResponse({ status: 200, description: 'The answer, also when incomplete or empty' })
  @ApiResponse({ status: 400, description: 'The query was refused; the body names the parameter' })
  @ApiResponse({ status: 401, description: 'Missing, expired or invalid proxy token' })
  @ApiResponse({ status: 404, description: 'Another kind (the shared refusal)' })
  async aggregate(@Param('kind') kind: string, @Req() req: Request): Promise<AggregateAnswer> {
    const arrivedAt = this.aggregates.now()
    // Set by the global ProxyTokenGuard; absent only if the route were public by mistake.
    const client = req.proxyClient
    if (client === undefined) {
      throw new UnauthorizedException()
    }
    if (!isAggregateKind(kind)) {
      throw new NotFoundException(REFUSED_MESSAGE)
    }
    const at = req.originalUrl.indexOf('?')
    const query = parseAggregateQuery(kind, at === -1 ? '' : req.originalUrl.slice(at + 1))
    return this.aggregates.aggregate(query, client, arrivedAt)
  }
}
