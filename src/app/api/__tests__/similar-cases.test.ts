import { expect, test } from 'bun:test'
import { NextRequest } from 'next/server'
import { GET } from '../jobs/similar/route'
import { caseFilter } from '../jobs/similar/case-filter'

test('recent cases require a session', async () => {
  const request = new NextRequest('http://localhost/api/jobs/similar?recent=1')
  expect((await GET(request)).status).toBe(401)
})

test('recent cases and short Chinese queries only search delivered jobs in the current session', () => {
  const filter = (query: string) => caseFilter({ kind: 'browser', browserSessionId: 'owner' }, new URLSearchParams(query))
  const scope = { browserSessionId: 'owner', state: 'DELIVERED' }
  expect(filter('')).toBeNull()
  expect(filter('recent=1')).toEqual(scope)
  expect(filter('q=支架')).toEqual({
    ...scope, OR: [{ inputRequest: { contains: '支架' } }],
  })
})
