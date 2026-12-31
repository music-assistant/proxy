/**
 * Reduced shape of the 2026-12-31 Extended Quota catalog checks.
 * One existing ID, one missing ID, then the existing ID again. Only IDs,
 * status codes and array positions are retained. Real IDs are replaced.
 * Before reduction each single response appeared verbatim in the bulk body.
 */
const present = 'A'.repeat(22)
const missing = '0'.repeat(22)
export const catalogChecks = (['artists', 'albums', 'tracks'] as const).map((kind) => ({
  kind,
  market: kind === 'artists' ? '' : 'US',
  ids: [present, missing, present],
  single: '{"id":"' + present + '"}',
  absentStatus: 404,
  multi: '{"' + kind + '":[{"id":"' + present + '"},null,{"id":"' + present + '"}]}',
}))

// Additional single and multi-get probes on the same date. Both forms had
// identical item bytes and headers for each pair. No provider metadata retained.
export const localeChecks = catalogChecks.flatMap(({ kind }) =>
  ['en-US', 'de-DE'].map((language) => ({
    kind,
    language,
    market: kind === 'artists' ? '' : language.slice(-2),
    contentType: 'application/json; charset=utf-8',
    contentLanguage: null,
  })),
)
