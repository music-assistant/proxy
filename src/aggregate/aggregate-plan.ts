import { type AggregateQuery, isMusicBrainzId } from './aggregate-query.js'
import {
  artistRequest,
  barcodeRequest,
  isrcRequest,
  type LinkedEntity,
  type MirrorRequest,
  recordingRequest,
  releaseGroupRequest,
  releaseRequest,
  urlRequest,
} from './musicbrainz-requests.js'
import { hasDigitalMedium, isObject } from './service-links.js'

/** The mirror's answer to one request of the plan. */
export interface MirrorAnswer {
  status: 200 | 400 | 404
  /** The mirror's JSON object for a 200; null otherwise. */
  body: Record<string, unknown> | null
}

/** How the plan reaches the mirror. */
export interface PieceSource {
  /**
   * Fetches one request through the cache.
   * @returns The answer, or undefined when the piece was deferred.
   */
  fetch: (request: MirrorRequest) => Promise<MirrorAnswer | undefined>
  /** Whether any piece has been deferred so far. */
  readonly deferred: boolean
}

/** What the evidence identified it by. */
export type EntityVia = 'mbid' | 'url' | 'barcode' | 'isrc'

/** The entity the evidence points at. */
export interface PlanEntity {
  /** Its id, lower case, as the mirror's body names it. */
  id: string
  via: EntityVia
  body: Record<string, unknown>
}

/** What a plan found. */
export interface PlanOutcome {
  /**
   * The entity, unless none was found or a piece deferred before the step that
   * named it, which could have named another.
   */
  entity?: PlanEntity
  /** Albums: the release group listing's body, `deferred`, or undefined when there is none. */
  listing?: Record<string, unknown> | 'deferred'
}

/** Release details fetched per barcode, as Music Assistant fetches them. */
const BARCODE_DETAIL_FETCHES = 2

/** Recording details fetched per ISRC, as Music Assistant fetches them. */
const ISRC_DETAIL_FETCHES = 2

/**
 * Runs Music Assistant's own lookup order for one item against the mirror.
 * Steps run in order, and one that finds nothing falls through to the next; a
 * deferred piece counts as finding nothing, so the walk goes on and still uses
 * every cached answer. Nothing outside the plan is requested: no search by
 * name, no browse but the one release group page, no discography.
 * @param query - The item's evidence.
 * @param source - Fetches the pieces.
 * @returns The entity and, for albums, the release group listing.
 */
export async function runPlan(query: AggregateQuery, source: PieceSource): Promise<PlanOutcome> {
  const walk = new Walk(source)
  switch (query.kind) {
    case 'artist':
      await walk.artist(query)
      break
    case 'album':
      await walk.album(query)
      break
    case 'track':
      await walk.track(query)
      break
  }
  return walk.outcome()
}

/** One walk of a plan. */
class Walk {
  private found?: PlanEntity
  /** Whether a piece had been deferred when the entity was named. */
  private foundAfterDeferral = false
  private listing?: Record<string, unknown> | 'deferred'

  constructor(private readonly source: PieceSource) {}

  /**
   * The artist: its id wins outright; otherwise the first URL that links
   * exactly one artist.
   * @param query - The evidence.
   */
  async artist(query: AggregateQuery): Promise<void> {
    if (query.mbid !== undefined) {
      await this.details(artistRequest(query.mbid), query.mbid, 'mbid')
      return
    }
    for (const url of query.urls) {
      const id = await this.linkedId(url, 'artist')
      if (id !== undefined) {
        await this.details(artistRequest(id), id, 'url')
        return
      }
    }
  }

  /**
   * The release: its id, then the first URL that links exactly one release,
   * then the barcodes; then, unless `listing=0`, the release group listing of
   * its group, or of `rgid` when nothing named a release.
   * @param query - The evidence.
   */
  async album(query: AggregateQuery): Promise<void> {
    if (query.mbid !== undefined) {
      await this.details(releaseRequest(query.mbid), query.mbid, 'mbid')
    }
    if (this.found === undefined) {
      for (const url of query.urls) {
        const id = await this.linkedId(url, 'release')
        if (id !== undefined) {
          await this.details(releaseRequest(id), id, 'url')
          break
        }
      }
    }
    for (const barcode of this.found === undefined ? query.barcodes : []) {
      const candidates = await this.barcodeCandidates(barcode)
      if (candidates === undefined) {
        continue
      }
      // Both are fetched: Music Assistant checks each against the album and may
      // take the second.
      for (const id of candidates) {
        await this.details(releaseRequest(id), id, 'barcode')
      }
      break
    }
    if (!query.listing) {
      return
    }
    const group = this.found?.body['release-group']
    const groupId = isObject(group) && isMusicBrainzId(group.id) ? group.id : query.rgid
    if (groupId !== undefined) {
      const answer = await this.source.fetch(releaseGroupRequest(groupId))
      this.listing = answer === undefined ? 'deferred' : (answer.body ?? undefined)
    }
  }

  /**
   * The recording: its id, then the first URL that links exactly one
   * recording, then the first ISRC that names any recording.
   * @param query - The evidence.
   */
  async track(query: AggregateQuery): Promise<void> {
    if (query.mbid !== undefined) {
      await this.details(recordingRequest(query.mbid), query.mbid, 'mbid')
    }
    if (this.found === undefined) {
      for (const url of query.urls) {
        const id = await this.linkedId(url, 'recording')
        if (id !== undefined) {
          await this.details(recordingRequest(id), id, 'url')
          break
        }
      }
    }
    for (const isrc of this.found === undefined ? query.isrcs : []) {
      const answer = await this.source.fetch(isrcRequest(isrc))
      const recordings = Array.isArray(answer?.body?.recordings) ? answer.body.recordings : []
      const ids = recordings
        .filter(isObject)
        .map((recording) => recording.id)
        .filter(isMusicBrainzId)
      if (ids.length === 0) {
        continue
      }
      // Music Assistant decides between them (length, title, credited artist).
      for (const id of ids.slice(0, ISRC_DETAIL_FETCHES)) {
        await this.details(recordingRequest(id), id, 'isrc')
      }
      break
    }
  }

  /**
   * What the walk found.
   * @returns The entity (left out when a deferral came first) and the listing.
   */
  outcome(): PlanOutcome {
    return {
      entity: this.foundAfterDeferral ? undefined : this.found,
      listing: this.listing,
    }
  }

  /**
   * Fetches an entity's details; the first that answers 200 is the entity.
   * @param request - The details request.
   * @param requestedId - The id asked for, used when the body names none.
   * @param via - What led to it.
   */
  private async details(
    request: MirrorRequest,
    requestedId: string,
    via: EntityVia,
  ): Promise<void> {
    const deferredBefore = this.source.deferred
    const answer = await this.source.fetch(request)
    if (this.found !== undefined || answer?.status !== 200 || answer.body === null) {
      return
    }
    // A merged id is answered with the entity it was merged into.
    const id = isMusicBrainzId(answer.body.id) ? answer.body.id : requestedId
    this.found = { id: id.toLowerCase(), via, body: answer.body }
    this.foundAfterDeferral = deferredBefore
  }

  /**
   * Looks a URL up, as Music Assistant's `get_mbid_by_url` does.
   * @param url - The service URL.
   * @param entity - The kind of entity looked for.
   * @returns The id when its current relations link exactly one entity of the kind.
   */
  private async linkedId(url: string, entity: LinkedEntity): Promise<string | undefined> {
    const answer = await this.source.fetch(urlRequest(url, entity))
    const relations = Array.isArray(answer?.body?.relations) ? answer.body.relations : []
    const ids = new Set<string>()
    for (const relation of relations) {
      if (!isObject(relation) || relation.ended === true) {
        continue
      }
      const target = relation[entity]
      if (isObject(target) && typeof target.id === 'string' && target.id !== '') {
        ids.add(target.id)
      }
    }
    const [id] = ids
    return ids.size === 1 && isMusicBrainzId(id) ? id : undefined
  }

  /**
   * Searches a barcode and ranks its releases as Music Assistant's
   * `_edition_rank` does: official first, then digital, then worldwide or
   * European, then the earliest date; ties keep the mirror's order.
   * @param barcode - The barcode as sent.
   * @returns The ids of the first two, or undefined for an answer that is
   *   empty, truncated, has a release without an id, or was deferred.
   */
  private async barcodeCandidates(barcode: string): Promise<string[] | undefined> {
    const answer = await this.source.fetch(barcodeRequest(barcode))
    const body = answer?.body
    const releases = Array.isArray(body?.releases) ? body.releases : []
    const count = typeof body?.count === 'number' ? body.count : releases.length
    if (releases.length === 0 || count > releases.length) {
      return undefined
    }
    if (!releases.every((release) => isObject(release) && isMusicBrainzId(release.id))) {
      return undefined
    }
    const ranked = (releases as Array<Record<string, unknown>>)
      .map((release) => ({ id: release.id as string, rank: editionRank(release) }))
      .sort((a, b) => compareRanks(a.rank, b.rank))
    return ranked.slice(0, BARCODE_DETAIL_FETCHES).map((release) => release.id)
  }
}

/** `_edition_rank`'s sort key: lower is likelier. */
type EditionRank = [number, number, number, string]

/**
 * A listed release's rank.
 * @param release - The release as a search lists it.
 * @returns Its sort key.
 */
function editionRank(release: Record<string, unknown>): EditionRank {
  const date = typeof release.date === 'string' && release.date !== '' ? release.date : '9999'
  return [
    release.status === 'Official' ? 0 : 1,
    hasDigitalMedium(release) ? 0 : 1,
    release.country === 'XW' || release.country === 'XE' ? 0 : 1,
    date,
  ]
}

/**
 * Orders two ranks element by element.
 * @param a - One rank.
 * @param b - The other.
 * @returns Negative, zero or positive.
 */
function compareRanks(a: EditionRank, b: EditionRank): number {
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] as number) - (b[index] as number)
    if (difference !== 0) {
      return difference
    }
  }
  return a[3] < b[3] ? -1 : a[3] > b[3] ? 1 : 0
}
