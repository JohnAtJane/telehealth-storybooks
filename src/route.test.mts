import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isRemotePath, resolveTarget, slugFromHost } from './route.mts'
import type { Stack } from './state.mts'

const stack = (slug: string, storybookPort: number, remotePort: number): Stack => ({
  slug,
  worktreePath: `/w/${slug}`,
  branch: slug,
  supervisorPid: process.pid,
  supervisorStartedAt: 'now',
  storybookPort,
  remotePort,
  startedAt: '2026-01-01T00:00:00.000Z',
})

const stacks = [stack('a', 6101, 3101), stack('b', 6102, 3102)]

describe('slugFromHost', () => {
  it('reads the slug from a host header', () => {
    assert.equal(slugFromHost('a.localhost:9000'), 'a')
    assert.equal(slugFromHost('feat-x-1a2b3c.localhost'), 'feat-x-1a2b3c')
  })

  it('reads the slug from an origin or referer URL', () => {
    assert.equal(slugFromHost('http://b.localhost:9000'), 'b')
    assert.equal(slugFromHost('http://b.localhost:9000/iframe.html?id=x'), 'b')
  })

  it('returns null for bare localhost', () => {
    assert.equal(slugFromHost('localhost:9000'), null)
    assert.equal(slugFromHost('http://localhost:9000/'), null)
  })

  it('returns null for invalid slugs and foreign hosts', () => {
    assert.equal(slugFromHost('Bad_Slug.localhost:9000'), null)
    assert.equal(slugFromHost('-a.localhost:9000'), null)
    assert.equal(slugFromHost('x.a.localhost:9000'), null)
    assert.equal(slugFromHost('http://evil.com'), null)
    assert.equal(slugFromHost(''), null)
  })
})

describe('isRemotePath', () => {
  it('matches only the /telehealth-remote prefix', () => {
    assert.equal(isRemotePath('/telehealth-remote/mf-manifest.json'), true)
    assert.equal(isRemotePath('/telehealth-remote'), true)
    assert.equal(isRemotePath('/telehealth-remote?x=1'), true)
    assert.equal(isRemotePath('/telehealth-remotex/a.js'), false)
    assert.equal(isRemotePath('/iframe.html'), false)
  })
})

describe('resolveTarget', () => {
  it('sends a slug host page to its Storybook', () => {
    assert.deepEqual(resolveTarget({ host: 'a.localhost:9000', url: '/iframe.html' }, stacks), {
      port: 6101,
      slug: 'a',
      rewriteOrigin: false,
      stripFetchMetadata: false,
    })
  })

  it('sends a slug host remote path to its remote', () => {
    assert.deepEqual(
      resolveTarget({ host: 'b.localhost:9000', url: '/telehealth-remote/remoteEntry.js' }, stacks),
      { port: 3102, slug: 'b', rewriteOrigin: false, stripFetchMetadata: false },
    )
  })

  it('routes bare-host remote requests by origin', () => {
    assert.deepEqual(
      resolveTarget(
        { host: 'localhost:9000', url: '/telehealth-remote/mf-manifest.json', origin: 'http://a.localhost:9000' },
        stacks,
      ),
      { port: 3101, slug: 'a', rewriteOrigin: true, stripFetchMetadata: true },
    )
  })

  it('falls back to referer when there is no origin', () => {
    assert.deepEqual(
      resolveTarget(
        {
          host: 'localhost:9000',
          url: '/telehealth-remote/mf-manifest.json',
          referer: 'http://b.localhost:9000/iframe.html?id=x',
        },
        stacks,
      ),
      { port: 3102, slug: 'b', rewriteOrigin: true, stripFetchMetadata: true },
    )
  })

  it('falls back to referer when origin is bare localhost', () => {
    assert.deepEqual(
      resolveTarget(
        {
          host: 'localhost:9000',
          url: '/telehealth-remote/a.js',
          origin: 'http://localhost:9000',
          referer: 'http://b.localhost:9000/iframe.html',
        },
        stacks,
      ),
      { port: 3102, slug: 'b', rewriteOrigin: true, stripFetchMetadata: true },
    )
  })

  it('reports no-origin for bare-host requests without origin or referer', () => {
    assert.deepEqual(resolveTarget({ host: 'localhost:9000', url: '/telehealth-remote/a.js' }, stacks), {
      error: 'no-origin',
      slug: null,
    })
  })

  it('reports no-origin for bare-host non-remote paths', () => {
    assert.deepEqual(
      resolveTarget({ host: 'localhost:9000', url: '/ws', origin: 'http://a.localhost:9000' }, stacks),
      { error: 'no-origin', slug: null },
    )
  })

  it('reports unknown-slug for a slug with no live stack', () => {
    assert.deepEqual(resolveTarget({ host: 'zzz.localhost:9000', url: '/' }, stacks), {
      error: 'unknown-slug',
      slug: 'zzz',
    })
    assert.deepEqual(
      resolveTarget(
        { host: 'localhost:9000', url: '/telehealth-remote/a.js', origin: 'http://zzz.localhost:9000' },
        stacks,
      ),
      { error: 'unknown-slug', slug: 'zzz' },
    )
  })

  it('treats invalid slugs as unknown', () => {
    assert.deepEqual(resolveTarget({ host: 'Bad_Slug.localhost:9000', url: '/' }, stacks), {
      error: 'unknown-slug',
      slug: null,
    })
    assert.deepEqual(
      resolveTarget({ host: 'localhost:9000', url: '/telehealth-remote/a.js', origin: 'http://evil.com' }, stacks),
      { error: 'unknown-slug', slug: null },
    )
  })

  it('treats a foreign Origin as authoritative over a slug Referer', () => {
    assert.deepEqual(
      resolveTarget(
        {
          host: 'localhost:9000',
          url: '/telehealth-remote/a.js',
          origin: 'https://evil.example',
          referer: 'http://a.localhost:9000/iframe.html',
        },
        stacks,
      ),
      { error: 'unknown-slug', slug: null },
    )
  })

  it('reads an uppercase Host', () => {
    assert.deepEqual(resolveTarget({ host: 'A.LOCALHOST:9000', url: '/' }, stacks), {
      port: 6101,
      slug: 'a',
      rewriteOrigin: false,
      stripFetchMetadata: false,
    })
  })

  it('strips fetch metadata on slug-host remote requests only for localhost callers', () => {
    const remote = (origin?: string, referer?: string) => {
      const target = resolveTarget({ host: 'a.localhost:9000', url: '/telehealth-remote/a.js', origin, referer }, stacks)
      assert.ok('port' in target)
      return target
    }
    assert.equal(remote('http://a.localhost:9000').stripFetchMetadata, true)
    assert.equal(remote(undefined, 'http://localhost:9000/x').stripFetchMetadata, true)
    assert.equal(remote('https://evil.example', 'http://a.localhost:9000/').stripFetchMetadata, false)
    assert.equal(remote(undefined, 'https://evil.example/').stripFetchMetadata, false)
    assert.equal(remote().stripFetchMetadata, false)
  })
})
