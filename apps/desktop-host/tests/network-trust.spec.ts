import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as tls from 'node:tls'
import { afterEach, describe, expect, it } from 'vitest'
import { proxyEnvironment, trustCertificates } from '../src/network-trust.ts'

describe('proxyEnvironment', () => {
  it('uses one Internet Options proxy for both schemes and turns the bypass list into NO_PROXY', () => {
    expect(proxyEnvironment('10.0.0.8:3128', '*.corp.example;<local>')).toEqual({
      HTTP_PROXY: 'http://10.0.0.8:3128', HTTPS_PROXY: 'http://10.0.0.8:3128', NO_PROXY: '.corp.example,<local>',
    })
  })

  it('reads per-scheme entries and falls back to the http entry for https', () => {
    expect(proxyEnvironment('http=proxy:80;https=secure:8443', '')).toEqual({ HTTP_PROXY: 'http://proxy:80', HTTPS_PROXY: 'http://secure:8443' })
    expect(proxyEnvironment('http=proxy:80;ftp=f:21', '')).toEqual({ HTTP_PROXY: 'http://proxy:80', HTTPS_PROXY: 'http://proxy:80' })
  })
})

describe('trustCertificates', () => {
  const original = tls.getCACertificates('default')
  let directory: string | undefined
  afterEach(async () => {
    tls.setDefaultCACertificates(original)
    if (directory !== undefined) await rm(directory, { recursive: true, force: true })
  })

  it('adds the folder\'s certificates to the default roots and names a file that holds none', async () => {
    directory = await mkdtemp(join(tmpdir(), 'certs-'))
    await writeFile(join(directory, 'gateway.pem'), original[0]!)
    await trustCertificates(directory)
    expect(tls.getCACertificates('default').length).toBeGreaterThan(original.length)
    await writeFile(join(directory, 'broken.crt'), 'not a certificate')
    await expect(trustCertificates(directory)).rejects.toThrow('broken.crt')
  })

  it('accepts a missing folder', async () => {
    await expect(trustCertificates(join(tmpdir(), 'no-such-certs-folder'))).resolves.toBeUndefined()
  })
})
