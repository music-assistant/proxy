import { runInNewContext } from 'node:vm'
import { errorClass, isProgrammingError } from './limiter-errors.js'

describe('isProgrammingError', (): void => {
  it.each([new TypeError('x'), new RangeError('x'), new ReferenceError('x'), new SyntaxError('x')])(
    'is true for %p',
    (error): void => {
      expect(isProgrammingError(error)).toBe(true)
    },
  )

  it('is true for a TypeError from another realm', (): void => {
    const foreign: unknown = runInNewContext('new TypeError("x")')

    expect(foreign instanceof TypeError).toBe(false)
    expect(isProgrammingError(foreign)).toBe(true)
  })

  it.each([
    ['a plain Error', new Error('store down')],
    ['a store error class', Object.assign(new Error('x'), { name: 'MaxRetriesPerRequestError' })],
    ['a string', 'TypeError'],
    ['undefined', undefined],
    ['null', null],
    ['a limiter verdict', { msBeforeNext: 1000, remainingPoints: 0 }],
  ])('is false for %s', (_label, value): void => {
    expect(isProgrammingError(value)).toBe(false)
  })
})

describe('errorClass', (): void => {
  it('names an error by its class, never its message', (): void => {
    const error = Object.assign(new Error('redis://:password@host'), { name: 'ReplyError' })

    expect(errorClass(error)).toBe('ReplyError')
  })

  it.each([
    ['a name that is not an identifier', { name: 'redis://:password@host' }, 'object'],
    ['an object without a name', { code: 'ECONNREFUSED' }, 'object'],
    ['a name that is not a string', { name: 42 }, 'object'],
    ['a string', 'boom', 'string'],
    ['undefined', undefined, 'undefined'],
    ['null', null, 'object'],
  ])('falls back to the type for %s', (_label, value, expected): void => {
    expect(errorClass(value)).toBe(expected)
  })
})
