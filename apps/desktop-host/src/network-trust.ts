/**
 * Network settings of managed Windows machines for the Host's outbound HTTPS: the Internet Options proxy, which
 * Node does not read, and the certificates the user trusts for an intranet gateway with a private CA.
 */

import { execFile } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import * as tls from 'node:tls'
import { promisify } from 'node:util'

const run = promisify(execFile)

const PROXY_NAMES = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY']

/**
 * Translate an Internet Options proxy into the proxy environment the Host's fetch transport reads.
 * @param server - `ProxyServer`: one `host:port` for every scheme, or `http=host:port;https=host:port` entries.
 * @param bypass - `ProxyOverride`: `;`-separated hosts, `*.` wildcards and `<local>`.
 * @returns `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` values for the entries that name a proxy.
 */
export function proxyEnvironment(server: string, bypass: string): Record<string, string> {
  const entries = server.split(';').map(entry => entry.trim()).filter(Boolean)
  const address = (value: string) => /^[a-z][a-z\d+.-]*:\/\//iu.test(value) ? value : 'http://' + value
  const scheme = (name: string) => entries.find(entry => entry.toLowerCase().startsWith(name + '='))?.slice(name.length + 1)
  const shared = entries.some(entry => entry.includes('=')) ? undefined : entries[0]
  const http = shared ?? scheme('http')
  const https = shared ?? scheme('https') ?? http
  const noProxy = bypass.split(';').map(entry => entry.trim()).filter(Boolean)
    .map(entry => entry.replace(/^\*\./u, '.'))
  return {
    ...http === undefined ? {} : { HTTP_PROXY: address(http) },
    ...https === undefined ? {} : { HTTPS_PROXY: address(https) },
    ...noProxy.length === 0 ? {} : { NO_PROXY: noProxy.join(',') },
  }
}

/**
 * On Windows, copy the enabled Internet Options proxy into `process.env` when the process names no proxy of its own,
 * before the launch environment is read. Windows folds environment names, so one check covers both cases.
 */
export async function adoptSystemProxy(): Promise<void> {
  if (process.platform !== 'win32' || PROXY_NAMES.some(name => process.env[name])) return
  let stdout: string
  try {
    ({ stdout } = await run('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { windowsHide: true, timeout: 5000 }))
  } catch (_missing: unknown) {
    // A profile without Internet Settings has no proxy configured.
    return
  }
  const value = (name: string) => new RegExp('^\\s+' + name + '\\s+REG_\\w+\\s+(.*)$', 'mu').exec(stdout)?.[1]?.trim()
  const server = value('ProxyServer')
  if (Number(value('ProxyEnable')) !== 1 || !server) return
  const bypass = [process.env.NO_PROXY, value('ProxyOverride')].filter(Boolean).join(';')
  Object.assign(process.env, proxyEnvironment(server, bypass))
}

/**
 * Make every TLS connection of this process trust the operating system's roots and the user's own certificates,
 * besides Node's bundled roots.
 * @param directory - `$COSERVE_HOME/certs`; each `.pem`, `.crt` or `.cer` file holds PEM text or one DER certificate.
 * @throws Error naming a file of that folder that holds no certificate.
 */
export async function trustCertificates(directory: string): Promise<void> {
  let names: string[]
  try {
    names = await readdir(directory)
  } catch (_absent: unknown) {
    // No folder: the user trusts no certificate of their own.
    names = []
  }
  const own = await Promise.all(names.filter(name => /\.(pem|crt|cer)$/iu.test(name)).map(async (name) => {
    const content = await readFile(join(directory, name))
    if (content.includes('-----BEGIN CERTIFICATE-----')) return content.toString('latin1')
    try {
      return new X509Certificate(content).toString()
    } catch (_unreadable: unknown) {
      throw new Error('The certificate file ' + name + ' in ' + directory + ' is neither PEM nor DER')
    }
  }))
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), ...tls.getCACertificates('system'), ...own])
}
