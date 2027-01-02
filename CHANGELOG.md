# Changelog

## [1.4.0](https://github.com/music-assistant/proxy/compare/v1.3.0...v1.4.0) (2027-01-02)


### Features

* **auth:** gate registration by cohort and shared fleet capacity ([#244](https://github.com/music-assistant/proxy/issues/244)) ([e2622f4](https://github.com/music-assistant/proxy/commit/e2622f437d61ef53e0db7a3a58ef89a269e1a481))
* **proxy:** batch Spotify catalog lookups and queue bounded Valkey writes ([#241](https://github.com/music-assistant/proxy/issues/241)) ([8b2739c](https://github.com/music-assistant/proxy/commit/8b2739c7f6513d48c1684b62e781e9b4c1b74bba))
* render Telegraf and Grafana monitoring for Nomad workers ([#237](https://github.com/music-assistant/proxy/issues/237)) ([2b85cd0](https://github.com/music-assistant/proxy/commit/2b85cd083de8c7f2fe0cc7c82f3e7373da74df19))


### Bug Fixes

* **auth:** spread paused and out-of-cohort registration retries over 6–12 hours ([#245](https://github.com/music-assistant/proxy/issues/245)) ([7050a90](https://github.com/music-assistant/proxy/commit/7050a90ead0947cf7af5a9ddd1ae74799aa062f6))

## [1.3.0](https://github.com/music-assistant/proxy/compare/v1.2.3...v1.3.0) (2026-12-31)


### Features

* expose per-worker Prometheus metrics and provision Grafana monitoring ([#236](https://github.com/music-assistant/proxy/issues/236)) ([83c13e2](https://github.com/music-assistant/proxy/commit/83c13e29039812937267e26c89b523264a1da5fa))
* **providers:** add Wikipedia and Wikidata ([#240](https://github.com/music-assistant/proxy/issues/240)) ([46337ae](https://github.com/music-assistant/proxy/commit/46337ae83ee6aac4764fa98d58c33b207a16d200))


### Documentation

* bring the README up to date and shorten it ([#234](https://github.com/music-assistant/proxy/issues/234)) ([c3807c4](https://github.com/music-assistant/proxy/commit/c3807c4d83ed8fab375af697357f855be60ee120))

## [1.2.3](https://github.com/music-assistant/proxy/compare/v1.2.2...v1.2.3) (2026-12-24)


### Bug Fixes

* **budget:** give new keys the full budget during the 2.12 rollout ([#232](https://github.com/music-assistant/proxy/issues/232)) ([0d2ddc3](https://github.com/music-assistant/proxy/commit/0d2ddc33039cbf0c1d03118cd19bbdc77f34a204))

## [1.2.2](https://github.com/music-assistant/proxy/compare/v1.2.1...v1.2.2) (2026-12-23)


### Bug Fixes

* **musicbrainz:** keep a merged id from resting the mirror for everyone ([#230](https://github.com/music-assistant/proxy/issues/230)) ([b8b28d8](https://github.com/music-assistant/proxy/commit/b8b28d86a3b09937f55a2b3a8121553edbdc2dd6))

## [1.2.1](https://github.com/music-assistant/proxy/compare/v1.2.0...v1.2.1) (2026-12-23)


### Miscellaneous

* release 1.2.1 ([#227](https://github.com/music-assistant/proxy/issues/227)) ([73c8f9c](https://github.com/music-assistant/proxy/commit/73c8f9cd64b77e0d7fc7b69c78ded51f438fe673))

## [1.2.0](https://github.com/music-assistant/proxy/compare/v1.1.1...v1.2.0) (2026-12-23)


### Features

* **proxy:** add the MusicBrainz aggregate, GET /v1/aggregate/{kind} ([#196](https://github.com/music-assistant/proxy/issues/196)) ([445c1a3](https://github.com/music-assistant/proxy/commit/445c1a3c5b92f3b3ca29e2bbdac93bd0f1028387))


### Bug Fixes

* **applemusic:** send the playlist lookup with the page's negotiation ([#221](https://github.com/music-assistant/proxy/issues/221)) ([f7ad247](https://github.com/music-assistant/proxy/commit/f7ad247e7305b160bec11336f8a21e9f63a79e2d))
* **proxy:** share a provider's cool-down between all workers ([#203](https://github.com/music-assistant/proxy/issues/203)) ([445c1a3](https://github.com/music-assistant/proxy/commit/445c1a3c5b92f3b3ca29e2bbdac93bd0f1028387))

## [1.1.1](https://github.com/music-assistant/proxy/compare/v1.1.0...v1.1.1) (2026-12-21)


### Bug Fixes

* **deps:** update node.js to v26.15.1 (CVE-2026-143945) ([#223](https://github.com/music-assistant/proxy/issues/223)) ([b1bd25d](https://github.com/music-assistant/proxy/commit/b1bd25df3ed784392f5efa6076802c4f535900d8))

## [1.1.0](https://github.com/music-assistant/proxy/compare/v1.0.0...v1.1.0) (2026-12-21)


### Features

* **applemusic:** key playlist pages on lastModifiedDate ([#214](https://github.com/music-assistant/proxy/issues/214)) ([88045c5](https://github.com/music-assistant/proxy/commit/88045c52288fd9718d6cc5bcd300a8838264e215))
* **auth:** add a machine-readable reason to the /token refusals ([#212](https://github.com/music-assistant/proxy/issues/212)) ([643b417](https://github.com/music-assistant/proxy/commit/643b417bf993025e0e78423d0d02d781eac80356))


### Bug Fixes

* **credentials:** strip array subscripts from a parameter name in linear time ([#216](https://github.com/music-assistant/proxy/issues/216)) ([9821634](https://github.com/music-assistant/proxy/commit/9821634d604233665e2c400b0638e8b1a3eb5246))
* **credentials:** sweep a response only for the secrets its upstream was given ([#217](https://github.com/music-assistant/proxy/issues/217)) ([6e333e0](https://github.com/music-assistant/proxy/commit/6e333e054d944aab47fce84f9bb33d254037860c))
* **providers:** limit tunein to search and station details ([#211](https://github.com/music-assistant/proxy/issues/211)) ([6100cb0](https://github.com/music-assistant/proxy/commit/6100cb079498f8d16d48307c808417cba60ff237))


### Documentation

* **deploy:** cap requests and connections per address on /v1/ in the nginx reference ([#218](https://github.com/music-assistant/proxy/issues/218)) ([194c608](https://github.com/music-assistant/proxy/commit/194c608f18023aee106d5d3db017a71dc7c25ecd))

## 1.0.0 (2026-12-15)


### Features

* **auth:** client registration, token issue and a deny-by-default token guard ([#122](https://github.com/music-assistant/proxy/issues/122)) ([3a366b1](https://github.com/music-assistant/proxy/commit/3a366b1dbc7f34d8dd248a2c6940392438529ea1))
* **budget:** charge each upstream miss to the client that leads it ([3492a39](https://github.com/music-assistant/proxy/commit/3492a396dd0cb64a2efce0de62466ee41c7647d5))
* **budget:** give keys registered in the rollout window the full budget ([#194](https://github.com/music-assistant/proxy/issues/194)) ([488f3e6](https://github.com/music-assistant/proxy/commit/488f3e6ba9498534c38fd0c9129a472e4619e116))
* **cache:** per-row cache policy, stale-if-error and mapx:v3 keys ([e0552f4](https://github.com/music-assistant/proxy/commit/e0552f4c238fbb7ef4145a5c665284c88176e8a3))
* **credentials:** broker shared provider credentials server-side ([#39](https://github.com/music-assistant/proxy/issues/39)) ([a38aea6](https://github.com/music-assistant/proxy/commit/a38aea6ecef4f1b57e36e21e1e774c7573300110))
* **credentials:** exchange custody, minted app tokens kept warm ([a1d81a4](https://github.com/music-assistant/proxy/commit/a1d81a4d1ea92aec2f0d7bdf906bb0db555cca77))
* initial implementation of the shared metadata caching proxy ([ab193b3](https://github.com/music-assistant/proxy/commit/ab193b3018f7a23f7a4be27aeadf53d89eaf89fd))
* M1 foundations — DESIGN.md revision, Postgres, state Valkey, config ([#117](https://github.com/music-assistant/proxy/issues/117)) ([0c0cc81](https://github.com/music-assistant/proxy/commit/0c0cc814e46b57e836b4b1c3f14367a57d64860d))
* **providers:** keep Last.fm requests below its per-address rate ([#195](https://github.com/music-assistant/proxy/issues/195)) ([46a5240](https://github.com/music-assistant/proxy/commit/46a524056ce2a0d49e1a6993eee071bd53dc3fef))
* **providers:** spotify and tidal, Apple Music token expiry, snapshot-keyed playlist pages ([8e2f60e](https://github.com/music-assistant/proxy/commit/8e2f60ee64440dec4604e23cd7b392ce8c6df943))
* **tidal:** serve public playlists by default ([c535612](https://github.com/music-assistant/proxy/commit/c5356126bd800fc5b236fda1a311263aa0f28b1d))


### Bug Fixes

* **budget:** take the refusal wait from the limiter that refused ([c533da7](https://github.com/music-assistant/proxy/commit/c533da7f19654a0c6c5fb50dc3e5af4fcbf7c932))
* **cache:** compare-and-delete against the raw fields the read saw ([c8912e6](https://github.com/music-assistant/proxy/commit/c8912e6baa3d37b33a708a97eaf9d544b19f0a91))
* **cache:** delete a superseded fallback only if no one rewrote it ([ef4ea55](https://github.com/music-assistant/proxy/commit/ef4ea5589e53673f7e4763f69e6f50f7c3645485))
* **cache:** drop a stale fallback that an unstorable answer superseded ([9bc2220](https://github.com/music-assistant/proxy/commit/9bc2220833105e64298e7cf4c1f175e30824058a))
* **cache:** keep fanart.tv and TheAudioDB "no data" answers like a 404 ([#191](https://github.com/music-assistant/proxy/issues/191)) ([d31e85a](https://github.com/music-assistant/proxy/commit/d31e85a2241a9af65d28cc29ad4ca002b1762594))
* **cache:** read an entry in one command; no-store before the guard; Vary ([15d77cb](https://github.com/music-assistant/proxy/commit/15d77cb8060721676b693ca053c2bf212c09f385))
* **cache:** write an entry in one transaction and act on a failed write ([6fbf0b7](https://github.com/music-assistant/proxy/commit/6fbf0b7c10b74e7372419bf37949693a0eed9eaf))
* **config:** bound TTL settings so a cache key always gets its expiry ([fe93c93](https://github.com/music-assistant/proxy/commit/fe93c93ce25550bf1b650716dcafba413d7e8c0f))
* **config:** keep a blank environment value for settings read before .env loads ([91a6820](https://github.com/music-assistant/proxy/commit/91a6820e0e77c22943cbb7af6e74b34e6221a067))
* **db:** adapt to kysely 0.29 ([b4945e8](https://github.com/music-assistant/proxy/commit/b4945e83c0748a7cc36b630b8a716626c1973ae5))
* **deps:** approve @parcel/watcher build script ([#59](https://github.com/music-assistant/proxy/issues/59)) ([79cb9cc](https://github.com/music-assistant/proxy/commit/79cb9cc315c6f86009d14b7038ff4293b6682688))
* **deps:** patch body-parser and multer advisories ([#95](https://github.com/music-assistant/proxy/issues/95)) ([f385328](https://github.com/music-assistant/proxy/commit/f38532805357fbb10ac3b61fefd506f68ba42e6e))
* **deps:** update dependency @sentry/nestjs to v11 ([#68](https://github.com/music-assistant/proxy/issues/68)) ([aab16f8](https://github.com/music-assistant/proxy/commit/aab16f81d3a194f2f196d1679490410878eaaa51))
* **deps:** update dependency jose to v6.2.15 ([bca8a9f](https://github.com/music-assistant/proxy/commit/bca8a9f5cf2b725fb335105172cb62aec3c66c8a))
* **deps:** update dependency jose to v6.2.16 ([#135](https://github.com/music-assistant/proxy/issues/135)) ([8225f74](https://github.com/music-assistant/proxy/commit/8225f74eb86d238dc949aee99115e022ff145876))
* **deps:** update dependency jose to v6.2.17 ([#139](https://github.com/music-assistant/proxy/issues/139)) ([734d733](https://github.com/music-assistant/proxy/commit/734d733e7d465dd7f9d3a3573cd9ad16acbb66ef))
* **deps:** update dependency jose to v6.2.18 ([#161](https://github.com/music-assistant/proxy/issues/161)) ([ad0d576](https://github.com/music-assistant/proxy/commit/ad0d5766438bf47daf4c39084ca7e62d43b0a02f))
* **deps:** update dependency kysely to v0.29.8 ([57f8bd8](https://github.com/music-assistant/proxy/commit/57f8bd80ac35de4d75be93a760def94f4f5de159))
* **deps:** update dependency kysely to v0.29.9 ([#149](https://github.com/music-assistant/proxy/issues/149)) ([94024f0](https://github.com/music-assistant/proxy/commit/94024f0210baecd9f7780f6792c68088282e17a9))
* **deps:** update dependency nestjs-pino to v5 ([#31](https://github.com/music-assistant/proxy/issues/31)) ([ff9d6af](https://github.com/music-assistant/proxy/commit/ff9d6af2de0d4b3d6af3840f4552d82ff8166d5b))
* **deps:** update dependency rate-limiter-flexible to v11.3.0 ([acc383f](https://github.com/music-assistant/proxy/commit/acc383fd13398321ef55e610c1a4bded60fc83ed))
* **deps:** update dependency rate-limiter-flexible to v11.4.0 ([#134](https://github.com/music-assistant/proxy/issues/134)) ([4f50d67](https://github.com/music-assistant/proxy/commit/4f50d671ffbcb97b6ec18a72362a31ff9805b573))
* **deps:** update dependency rate-limiter-flexible to v11.4.1 ([#141](https://github.com/music-assistant/proxy/issues/141)) ([a738308](https://github.com/music-assistant/proxy/commit/a73830809a0aeeee5a840bc89bd2cb00bbbd941e))
* **deps:** update dependency rate-limiter-flexible to v11.5.0 ([#155](https://github.com/music-assistant/proxy/issues/155)) ([9378255](https://github.com/music-assistant/proxy/commit/93782553d2d89da8dd68a6fbfd7105ae6e5579e6))
* **deps:** update dependency rate-limiter-flexible to v11.6.2 ([#178](https://github.com/music-assistant/proxy/issues/178)) ([7f801fc](https://github.com/music-assistant/proxy/commit/7f801fc0a1c2fb4e474667a7b3168d38d78d2a55))
* **deps:** update dependency rate-limiter-flexible to v11.7.1 ([#209](https://github.com/music-assistant/proxy/issues/209)) ([d029f86](https://github.com/music-assistant/proxy/commit/d029f8661fe1224fc3841af9e31d26caa1e6090c))
* **deps:** update nestjs to v12 ([#29](https://github.com/music-assistant/proxy/issues/29)) ([2a12a8a](https://github.com/music-assistant/proxy/commit/2a12a8aa09923b9f2259da38f5be6fd834e7cbe1))
* **deps:** update node.js to v24.22.1 (CVE-2026-105483, CVE-2026-106069) ([#89](https://github.com/music-assistant/proxy/issues/89)) ([3a08c0b](https://github.com/music-assistant/proxy/commit/3a08c0b71937bdde09e79738a80c4bf505a95552))
* **docker:** install corepack from npm on Node 26 ([#105](https://github.com/music-assistant/proxy/issues/105)) ([d2c61c7](https://github.com/music-assistant/proxy/commit/d2c61c71250837c5e20afab4014f927ae68ffda5))
* harden the proxy after the pre-publication security review ([#74](https://github.com/music-assistant/proxy/issues/74)) ([4b7cffb](https://github.com/music-assistant/proxy/commit/4b7cffb29227effffbaff08be18204b6b4e5b1e8))
* **logging:** keep query values and path ids out of the logs ([#198](https://github.com/music-assistant/proxy/issues/198)) ([608be7f](https://github.com/music-assistant/proxy/commit/608be7f98cde4ad462284cb26563ee50b79e9efe))
* **minting:** decode enough of an error body for an escaped token; count forced refreshes once ([1f6ef64](https://github.com/music-assistant/proxy/commit/1f6ef64367191b2ffc99648215c506186cdae34f))
* **minting:** escaped echoes, in-transit expiry, one answer for no token ([4b5ef43](https://github.com/music-assistant/proxy/commit/4b5ef43b57626e8b3b6b60f636df666114e24332))
* **minting:** pin current tokens, b64token only, retry with an untried token ([338067e](https://github.com/music-assistant/proxy/commit/338067e7c3851e9eaedcc4512102146c84688fd8))
* **providers:** keep phish.in show lists an hour and never store its random show ([#190](https://github.com/music-assistant/proxy/issues/190)) ([82f8511](https://github.com/music-assistant/proxy/commit/82f85110c73c3825947fac724c3740846a6c4085))
* **providers:** keep Radio Paradise now-playing for 30 seconds, not 7 days ([#186](https://github.com/music-assistant/proxy/issues/186)) ([327df6a](https://github.com/music-assistant/proxy/commit/327df6a7e67ae9b4eddaebe989df20367b7a448f))
* **providers:** limit archive.org and phish.in to the metadata paths ([#185](https://github.com/music-assistant/proxy/issues/185)) ([549b8d8](https://github.com/music-assistant/proxy/commit/549b8d8f97690400ea9e9b8b2035662ff5f18226))
* **providers:** limit radio-browser to the directory paths ([#197](https://github.com/music-assistant/proxy/issues/197)) ([9d2f88e](https://github.com/music-assistant/proxy/commit/9d2f88e950fafd9f4a4b2abc7461c8601eec6200))
* **proxy:** answer a failed fetch like a refused key; tighten the edge docs ([9e19444](https://github.com/music-assistant/proxy/commit/9e19444d0e738354b5636e63dc229c9eb7c5951e))
* **proxy:** cool down for 10 s after a 429 without Retry-After ([#189](https://github.com/music-assistant/proxy/issues/189)) ([be8f60a](https://github.com/music-assistant/proxy/commit/be8f60a2620203b18e42340d800575bddaacc82d))
* **proxy:** keep secrets out of fetch logs and redirects, charge only fetchable misses ([8fe08b9](https://github.com/music-assistant/proxy/commit/8fe08b91ea51311c6d2bbdbce7f65420588ab16b))
* **proxy:** rest a cooling-down provider when no stale copy is held ([#184](https://github.com/music-assistant/proxy/issues/184)) ([0948b33](https://github.com/music-assistant/proxy/commit/0948b3329b7f666d50c760e3b846d80581e02422))
* **proxy:** round a keyed provider's Retry-After to a step instead of hiding it ([#193](https://github.com/music-assistant/proxy/issues/193)) ([90b0d40](https://github.com/music-assistant/proxy/commit/90b0d40c013c6d46b7497ee727b76fa574e1464e))
* **proxy:** send Age on a playlist page MISS behind a cached snapshot ([88bfb0d](https://github.com/music-assistant/proxy/commit/88bfb0d19776828907e1297ac1b874883ab7b12d))
* **redaction:** hold sent tokens in escaped matching until sanitized ([49ebd7b](https://github.com/music-assistant/proxy/commit/49ebd7b19695f12723c23d5a141df0adf712d6a3))
* **redaction:** mask the union of literal and escaped matches in one pass ([a3873d8](https://github.com/music-assistant/proxy/commit/a3873d8fad482683495f47ac5a72cf005a9469fb))
* **redaction:** match minted tokens per character; pin only valid tokens ([e92b472](https://github.com/music-assistant/proxy/commit/e92b472b60703336b97833e8901519446348d469))
* **redis:** bound the QUIT at shutdown ([40cffaa](https://github.com/music-assistant/proxy/commit/40cffaa7f75e38f21c36612d86a22f5597f3d9f4))
* **sentry:** pin data collection so an SDK major cannot widen it ([#75](https://github.com/music-assistant/proxy/issues/75)) ([a4337e9](https://github.com/music-assistant/proxy/commit/a4337e90618d2a5df39c7bdf4b375b64738ddbe4))
* **shutdown:** drain requests before closing the stores, and time out cache commands ([b77e5b3](https://github.com/music-assistant/proxy/commit/b77e5b3f1a1db45e2ed293b1d09cf6407ce960a3))
* surface limiter bugs, early settings from .env, and an unreadable schema ([13443a1](https://github.com/music-assistant/proxy/commit/13443a1bfe8ff7b402305687e423d1ec69de810f))
* **tidal:** serve the current search path and record the live check ([9e5bf67](https://github.com/music-assistant/proxy/commit/9e5bf678f95c230fc5494fe9b07ff61b7c12f41e))
* **tidal:** serve the playlists collection path with filter[id] ([#187](https://github.com/music-assistant/proxy/issues/187)) ([d7d0ea2](https://github.com/music-assistant/proxy/commit/d7d0ea23377fc0a659f0fa37426fe310709d5210))


### Performance Improvements

* **providers:** set cache times per item type for Spotify, Tidal and Apple Music ([#192](https://github.com/music-assistant/proxy/issues/192)) ([2648d01](https://github.com/music-assistant/proxy/commit/2648d014b56734e8fcc2636fc29884fa5e3a416e))


### Documentation

* charge is for leading a fetch, not for the answer ([a29f322](https://github.com/music-assistant/proxy/commit/a29f3228a0373f09fdc8718237d4b9224dc3c064))
* client interface, runbook, nginx reference and Swagger for the proxy ([3cbd881](https://github.com/music-assistant/proxy/commit/3cbd881da1cc08ece816475fa63d05073aee866b))
* close /token during failover; edge 429 in the app's shape ([6da0b2a](https://github.com/music-assistant/proxy/commit/6da0b2a5bdfde4e3a5a68c0f11b79c7dd0e464da))
* **deploy:** gzip /v1 answers in the reference nginx config ([#188](https://github.com/music-assistant/proxy/issues/188)) ([9b5085f](https://github.com/music-assistant/proxy/commit/9b5085fc495ffcb72fdc2a0492d7ec27a841e6f0))
* **design:** describe the charge as taken inside the leader's flight ([0119752](https://github.com/music-assistant/proxy/commit/0119752eb9b75ef5bf1790b06dcb664b7f716aca))
* **interface:** stale age bound and HEAD-miss validators ([7a9bda5](https://github.com/music-assistant/proxy/commit/7a9bda5caeb93a58945ca863b13da888e7690914))
* match the docs and pipeline to the code, and document the hardening ([4fc398e](https://github.com/music-assistant/proxy/commit/4fc398e5306cbf372456e8865143c9adbbf224ca))
* **runbook:** restore a lost revocation even when its row is gone ([ba6c013](https://github.com/music-assistant/proxy/commit/ba6c0135ffb1e015e779e1a890d274beccc1a90f))
* start workers with the Sentry preload ([411fab7](https://github.com/music-assistant/proxy/commit/411fab7c1e75728cb3f533df93a3e2183d79262a))


### Code Refactoring

* guard background tasks, jitter token refresh, drop dead code ([3684125](https://github.com/music-assistant/proxy/commit/368412527b534239e553a9eb09b6636825392109))

## Changelog

This file is automatically generated and maintained by [Release Please](https://github.com/googleapis/release-please) based on [Conventional Commits](https://www.conventionalcommits.org/). Do not edit it by hand — entries are added when a Release PR is merged.
