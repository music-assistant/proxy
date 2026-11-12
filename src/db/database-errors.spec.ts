import {
  classifyDatabaseError,
  DatabaseOverloadedError,
  DatabaseUnavailableError,
  isDatabaseUnavailable,
  withAvailability,
} from './database-errors.js'

/**
 * Builds an Error carrying a `code`, as `pg` and Node sockets do.
 * @param message - The error message.
 * @param code - The code property.
 * @returns The error.
 */
function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}

describe('classifyDatabaseError', (): void => {
  it.each(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'])(
    'treats socket error %s as an outage',
    (code): void => {
      expect(classifyDatabaseError(coded('socket', code))).toBe('unavailable')
    },
  )

  it.each(['08006', '08001', '57P01', '57P03', '25006'])(
    'treats SQLSTATE %s as an outage',
    (code): void => {
      expect(classifyDatabaseError(coded('server', code))).toBe('unavailable')
    },
  )

  it.each([
    'Connection terminated unexpectedly',
    'Connection terminated due to connection timeout',
    'Query read timeout',
  ])('treats the uncoded pg failure "%s" as an outage', (message): void => {
    expect(classifyDatabaseError(new Error(message))).toBe('unavailable')
  })

  it('treats an AggregateError of refused connections as an outage', (): void => {
    const error = new AggregateError([coded('a', 'ECONNREFUSED'), coded('b', 'ECONNREFUSED')])
    expect(classifyDatabaseError(error)).toBe('unavailable')
  })

  // Load a caller can produce must never fail open.
  it.each([
    ['a full pool (pg-pool queue timeout)', new Error('timeout exceeded when trying to connect')],
    ['a statement timeout', coded('canceling statement due to statement timeout', '57014')],
    ['too many connections', coded('sorry, too many clients already', '53300')],
  ])('treats %s as overload, not an outage', (_label, error): void => {
    expect(classifyDatabaseError(error)).toBe('overloaded')
    expect(isDatabaseUnavailable(error)).toBe(false)
  })

  it.each([
    ['a unique violation', coded('duplicate key', '23505')],
    ['a syntax error', coded('syntax error at or near', '42601')],
    ['an undefined table', coded('relation does not exist', '42P01')],
    ['a plain TypeError', new TypeError('cannot read properties of undefined')],
  ])('does not classify %s', (_label, error): void => {
    expect(classifyDatabaseError(error)).toBeUndefined()
  })

  it("classifies the repository's own errors, even without a code", (): void => {
    expect(classifyDatabaseError(new DatabaseUnavailableError())).toBe('unavailable')
    expect(classifyDatabaseError(new DatabaseOverloadedError())).toBe('overloaded')
    expect(isDatabaseUnavailable(new DatabaseUnavailableError())).toBe(true)
  })

  it('does not classify a non-object value', (): void => {
    expect(classifyDatabaseError('ECONNREFUSED')).toBeUndefined()
    expect(classifyDatabaseError(undefined)).toBeUndefined()
  })

  it('classifies an error from another realm by its shape', (): void => {
    expect(classifyDatabaseError({ message: 'connect ECONNREFUSED', code: 'ECONNREFUSED' })).toBe(
      'unavailable',
    )
  })
})

describe('withAvailability', (): void => {
  it('passes a result through', async (): Promise<void> => {
    await expect(withAvailability(async () => 42)).resolves.toBe(42)
  })

  it('turns an outage into DatabaseUnavailableError carrying only the code', async (): Promise<void> => {
    const failure = withAvailability(async () => {
      throw coded('connect ECONNREFUSED 10.0.0.5:5432 db-primary.internal', 'ECONNREFUSED')
    })

    await expect(failure).rejects.toBeInstanceOf(DatabaseUnavailableError)
    await expect(failure).rejects.toMatchObject({ code: 'ECONNREFUSED' })
    await expect(failure).rejects.not.toThrow(/db-primary|10\.0\.0\.5/)
  })

  it('turns saturation into DatabaseOverloadedError', async (): Promise<void> => {
    const failure = withAvailability(async () => {
      throw new Error('timeout exceeded when trying to connect')
    })

    await expect(failure).rejects.toBeInstanceOf(DatabaseOverloadedError)
    await expect(failure).rejects.not.toBeInstanceOf(DatabaseUnavailableError)
  })

  it('lets every other error through unchanged', async (): Promise<void> => {
    const original = coded('duplicate key value', '23505')

    await expect(
      withAvailability(async () => {
        throw original
      }),
    ).rejects.toBe(original)
  })
})
