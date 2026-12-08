import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { parseRobots, isAllowed } from '../src/worker/robots.js'
import { createFetcher, BlockedError } from '../src/worker/fetcher.js'
import { extractOffers } from '../src/worker/jsonld.js'
import { runAll, runSource, loadSources } from '../src/worker/run.js'
import { loadCatalog } from '../src/catalog.js'

const robotsTxt = `
User-agent: *
Disallow: /private
Disallow: /*.pdf$
Allow: /private/ok
Crawl-delay: 1

User-agent: SoleFinderBot
Disallow: /blocked
`

test('robots picks the most specific group for our agent', () => {
  const robots = parseRobots(robotsTxt, 'SoleFinderBot/0.1')
  assert.equal(isAllowed(robots, '/blocked/x'), false)
  assert.equal(isAllowed(robots, '/private'), true)
})

test('robots wildcard rules, longest match and crawl delay', () => {
  const robots = parseRobots(robotsTxt, 'OtherBot')
  assert.equal(isAllowed(robots, '/private/thing'), false)
  assert.equal(isAllowed(robots, '/private/ok'), true)
  assert.equal(isAllowed(robots, '/files/a.pdf'), false)
  assert.equal(isAllowed(robots, '/files/a.pdf?x=1'), true)
  assert.equal(isAllowed(robots, '/shoes'), true)
  assert.equal(robots.delay, 1)
})

test('empty disallow allows everything', () => {
  const robots = parseRobots('User-agent: *\nDisallow:', 'Bot')
  assert.equal(isAllowed(robots, '/anything'), true)
})

test('parseRobots returns an empty policy instead of throwing on non-string input', () => {
  assert.deepEqual(parseRobots(null, 'Bot'), { rules: [], delay: 0 })
  assert.deepEqual(parseRobots(undefined, 'Bot'), { rules: [], delay: 0 })
  assert.deepEqual(parseRobots(42, 'Bot'), { rules: [], delay: 0 })
})

test('parseRobots returns no rules for empty or comment-only payloads', () => {
  assert.deepEqual(parseRobots('', 'Bot'), { rules: [], delay: 0 })
  assert.deepEqual(parseRobots('\n\n  # only comments\n', 'Bot'), { rules: [], delay: 0 })
})

test('parseRobots ignores an HTML error page instead of parsing stray colons', () => {
  const html = '<!DOCTYPE html>\n<html>\n<head><title>403 Forbidden</title></head>\n' +
    '<body>href="http://example.com/x" content="text/html; charset=utf-8"</body>\n</html>'
  assert.deepEqual(parseRobots(html, 'Bot'), { rules: [], delay: 0 })
})

const product = (extra = {}) => ({
  '@context': 'https://schema.org',
  '@type': 'Product',
  name: 'Nike Air Max 90 Triple White',
  ...extra
})

const page = (...blocks) =>
  `<html><head>${blocks.map((b) => `<script type="application/ld+json">${JSON.stringify(b)}</script>`).join('')}</head></html>`

test('json-ld product with variants becomes sized offers', () => {
  const html = page({
    '@context': 'https://schema.org',
    '@type': 'ProductGroup',
    name: 'Nike Air Max 90 Triple White',
    hasVariant: [
      { '@type': 'Product', size: '10', offers: { '@type': 'Offer', price: '119.99', priceCurrency: 'USD', availability: 'https://schema.org/InStock', itemCondition: 'https://schema.org/NewCondition', url: 'https://shop.test/am90-10' } },
      { '@type': 'Product', size: '11', offers: { '@type': 'Offer', price: '119.99', priceCurrency: 'USD', availability: 'https://schema.org/OutOfStock', itemCondition: 'https://schema.org/NewCondition' } },
      { '@type': 'Product', size: '9', offers: { '@type': 'Offer', price: '99.00', priceCurrency: 'USD', availability: 'https://schema.org/InStock', itemCondition: 'https://schema.org/UsedCondition' } }
    ]
  })
  const offers = extractOffers(html, 'https://shop.test/am90', '2026-11-23')
  assert.equal(offers.length, 2)
  assert.deepEqual(offers.map((o) => [o.size, o.price, o.condition]), [[10, 11999, 'new'], [9, 9900, 'used']])
  assert.equal(offers[0].url, 'https://shop.test/am90-10')
  assert.equal(offers[1].url, 'https://shop.test/am90')
})

test('json-ld in a graph, with bad json and non usd offers ignored', () => {
  const good = { '@graph': [product({ size: '10', offers: { price: 120, priceCurrency: 'USD', itemCondition: 'NewCondition' } })] }
  const eur = product({ size: '10', offers: { price: 120, priceCurrency: 'EUR', itemCondition: 'NewCondition' } })
  const html = page(good, eur) + '<script type="application/ld+json">{oops</script>'
  const offers = extractOffers(html, 'https://shop.test/x', '2026-11-23')
  assert.equal(offers.length, 1)
  assert.equal(offers[0].price, 12000)
})

test('offers without a size or condition are skipped, never guessed', () => {
  const noSize = product({ offers: { price: 120, priceCurrency: 'USD', itemCondition: 'NewCondition' } })
  const noCond = product({ size: '10', offers: { price: 120, priceCurrency: 'USD' } })
  const aggregate = product({ size: '10', offers: { '@type': 'AggregateOffer', lowPrice: 90, priceCurrency: 'USD' } })
  assert.equal(extractOffers(page(noSize, noCond, aggregate), 'https://shop.test/x', '2026-11-23').length, 0)
})

let server
let origin
const hits = []
let robotsStatus = 200
let robotsType = null
let robotsBody = null

const goodPage = page({
  '@context': 'https://schema.org',
  '@type': 'Product',
  name: 'Hoka Clifton 9 Running Shoe',
  offers: [
    { '@type': 'Offer', price: '139.00', priceCurrency: 'USD', availability: 'InStock', itemCondition: 'NewCondition', url: 'http://placeholder' }
  ],
  size: '9'
})

before(async () => {
  server = createServer((req, res) => {
    hits.push(req.url)
    if (req.url === '/robots.txt') {
      res.writeHead(robotsStatus, robotsType ? { 'Content-Type': robotsType } : undefined)
      return res.end(robotsBody ?? 'User-agent: *\nDisallow: /secret\n')
    }
    if (req.url === '/secret') return res.end('nope')
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: 'http://example.org/x' })
      return res.end()
    }
    if (req.url === '/big') return res.end('x'.repeat(2000))
    if (req.url.startsWith('/shoe')) {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      return res.end(goodPage.replace('http://placeholder', `${origin}${req.url}`))
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
})

after(() => new Promise((resolve) => server.close(resolve)))

const fast = (extra = {}) => createFetcher({ allowLocal: true, delayMs: 0, ...extra })

test('fetcher refuses private hosts and plain http by default', async () => {
  const f = createFetcher({ delayMs: 0 })
  await assert.rejects(f.get('http://example.com/x'), BlockedError)
  await assert.rejects(f.get('https://localhost/x'), BlockedError)
  await assert.rejects(f.get('https://192.168.1.5/x'), BlockedError)
  await assert.rejects(f.get('ftp://example.com/x'), BlockedError)
})

test('fetcher obeys robots.txt and fetches allowed pages', async () => {
  const f = fast()
  await assert.rejects(f.get(`${origin}/secret`), /robots/)
  assert.ok(!hits.includes('/secret'))
  assert.match(await f.get(`${origin}/shoe-1`), /Clifton/)
})

test('fetcher blocks redirects to another host', async () => {
  await assert.rejects(fast().get(`${origin}/redirect`), /another host/)
})

test('fetcher caps response size', async () => {
  await assert.rejects(fast({ maxBytes: 500 }).get(`${origin}/big`), /too large/)
})

test('fetcher treats a failing robots.txt as a no', async () => {
  robotsStatus = 500
  try {
    await assert.rejects(fast().get(`${origin}/shoe-1`), /robots/)
  } finally {
    robotsStatus = 200
  }
})

test('fetcher falls back to a restrictive policy for an HTML robots.txt response', async () => {
  robotsType = 'text/html'
  robotsBody = '<!DOCTYPE html>\n<html><head><title>404 Not Found</title></head><body>Not found</body></html>'
  try {
    const before = hits.length
    await assert.rejects(fast().get(`${origin}/shoe-1`), /robots/)
    // Only the robots.txt lookup may happen; the denied page must not be fetched.
    assert.equal(hits.length, before + 1)
    assert.equal(hits[hits.length - 1], '/robots.txt')
  } finally {
    robotsType = null
    robotsBody = null
  }
})

test('fetcher falls back to a restrictive policy for a non-plain-text robots.txt response', async () => {
  robotsType = 'application/json'
  robotsBody = '{"error": "not found"}'
  try {
    await assert.rejects(fast().get(`${origin}/shoe-1`), /robots/)
  } finally {
    robotsType = null
    robotsBody = null
  }
})

test('fetcher spaces out requests to the same host', async () => {
  const waits = []
  let clock = 1000
  const f = createFetcher({
    allowLocal: true,
    delayMs: 500,
    now: () => clock,
    sleep: async (ms) => {
      waits.push(ms)
      clock += ms
    }
  })
  await f.get(`${origin}/shoe-1`)
  await f.get(`${origin}/shoe-2`)
  assert.ok(waits.length >= 2)
  assert.ok(waits.every((ms) => ms > 0 && ms <= 500))
})

const catalog = loadCatalog()
const deps = (extra = {}) => ({ pages: fast(), feeds: fast({ respectRobots: false }), baseDir: '.', today: '2026-11-23', ...extra })

test('a json-ld source produces listings and reports bad pages', async () => {
  const source = { id: 'jl', retailer: 'stride-market', type: 'jsonld', urls: [`${origin}/shoe-a`, `${origin}/missing`, `${origin}/secret`] }
  const { report, listings } = await runSource(source, catalog, deps({ force: true }))
  assert.equal(report.status, 'ok')
  assert.equal(listings.length, 1)
  assert.equal(listings[0].model, 'hoka-clifton-9')
  assert.deepEqual(listings[0].sizes, { 9: 13900 })
  assert.equal(report.errors.length, 2)
})

test('runAll replaces only that retailer and keeps the catalog valid', async () => {
  const source = { id: 'jl', retailer: 'stride-market', type: 'jsonld', urls: [`${origin}/shoe-a`] }
  const strideBefore = catalog.listings.filter((l) => l.retailer === 'stride-market').length
  const result = await runAll([source], catalog, deps({ force: true }))
  assert.equal(result.reports[0].status, 'ok')
  const others = catalog.listings.length - strideBefore
  assert.equal(result.catalog.listings.length, others + 1)
})

test('a scrape that would wipe most of a retailer is refused', async () => {
  const source = { id: 'jl', retailer: 'stride-market', type: 'jsonld', urls: [`${origin}/shoe-a`] }
  const result = await runAll([source], catalog, deps())
  assert.equal(result.reports[0].status, 'failed')
  assert.match(result.reports[0].errors.at(-1).error, /keeping existing data/)
  assert.equal(result.catalog.listings.length, catalog.listings.length)
})

test('a failing source leaves data untouched', async () => {
  const source = { id: 'bad', retailer: 'stride-market', type: 'jsonld', urls: [`${origin}/missing`] }
  const result = await runAll([source], catalog, deps())
  assert.equal(result.reports[0].status, 'failed')
  assert.equal(result.catalog.listings.length, catalog.listings.length)
})

test('unknown retailer and unknown type fail cleanly', async () => {
  const a = await runSource({ id: 'a', retailer: 'nope', type: 'jsonld', urls: [] }, catalog, deps())
  assert.equal(a.report.status, 'failed')
  assert.equal(a.listings, null)
  const b = await runSource({ id: 'b', retailer: 'stride-market', type: 'weird' }, catalog, deps())
  assert.equal(b.report.status, 'failed')
  assert.equal(b.listings, null)
})

test('disabled sources are skipped', async () => {
  const source = { id: 'off', enabled: false, retailer: 'stride-market', type: 'jsonld', urls: [`${origin}/shoe-a`] }
  const result = await runAll([source], catalog, deps())
  assert.equal(result.reports.length, 0)
})

test('sources file must have unique ids', () => {
  assert.throws(() => loadSources(new URL('./fixtures/dupe-sources.json', import.meta.url).pathname), /unique id/)
})

import { isPrivateAddress } from '../src/worker/fetcher.js'

test('private and reserved addresses are recognized', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.1', '192.168.0.9', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd12::1', 'fe80::1', '::ffff:127.0.0.1', '[::1]']) {
    assert.equal(isPrivateAddress(ip), true, ip)
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '93.184.216.34', '2606:4700::1111']) {
    assert.equal(isPrivateAddress(ip), false, ip)
  }
})

test('a hostname that resolves to a private address is blocked', async () => {
  const f = createFetcher({ delayMs: 0, lookup: async () => [{ address: '10.0.0.5', family: 4 }] })
  await assert.rejects(f.get('https://shoes.example.com/x'), /private address/)
  const mixed = createFetcher({ delayMs: 0, lookup: async () => [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }] })
  await assert.rejects(mixed.get('https://shoes.example.com/x'), /private address/)
})

test('a hostname that does not resolve is blocked', async () => {
  const f = createFetcher({ delayMs: 0, lookup: async () => { throw new Error('ENOTFOUND') } })
  await assert.rejects(f.get('https://nope.example.com/x'), /did not resolve/)
})
