import crypto from 'node:crypto'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import envPaths from 'env-paths'
import fs from 'fs-extra'
import { getElectron } from '../src/utils.js'
import { expect } from '../utils/chai.js'

// the smallest valid zip file: an end of central directory record with no entries
const EMPTY_ZIP = Buffer.concat([Buffer.from('PK\x05\x06'), Buffer.alloc(18)])
const EMPTY_ZIP_SHA256 = crypto.createHash('sha256').update(EMPTY_ZIP).digest('hex')

// where @electron/get caches downloads
const ELECTRON_CACHE = envPaths('electron', { suffix: '' }).cache

// @electron/get reads mirror, custom dir, custom filename and custom version
// settings from npm config and env vars, which could override ELECTRON_MIRROR
// or change the requested URL or version, so clear them during each test
const MIRROR_ENV = /^(npm_config_electron_|npm_package_config_electron_|electron_)(mirror|custom_?(dir|filename|version))$/i

describe('getElectron', () => {
  /** @type {http.Server} */
  let server
  let zipFailures = 0
  let failShasums = false
  let zipRequests = 0
  let shasumRequests = 0
  let projectDir = ''
  let cwd = ''
  /** @type {Record<string, string | undefined>} */
  let env = {}
  /** @type {string | undefined} */
  let electronPath

  beforeEach(async () => {
    cwd = process.cwd()
    zipFailures = 0
    failShasums = false
    zipRequests = 0
    shasumRequests = 0
    let zipName = ''

    // serves a fake Electron release that drops the connection of the first
    // `zipFailures` zip requests, and answers the first SHASUMS256.txt request
    // with a 618 when `failShasums` is set
    server = http.createServer((req, res) => {
      const file = path.posix.basename(req.url ?? '')

      if (file.endsWith('.zip')) {
        zipRequests++
        zipName = file

        if (zipRequests <= zipFailures) {
          req.socket.destroy()
          return
        }

        res.end(EMPTY_ZIP)
        return
      }

      if (file === 'SHASUMS256.txt') {
        shasumRequests++

        if (failShasums && shasumRequests === 1) {
          res.writeHead(618)
          res.end()
          return
        }

        res.end(`${EMPTY_ZIP_SHA256} *${zipName}\n`)
        return
      }

      res.writeHead(404)
      res.end()
    })

    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)))
    const address = server.address()

    if (address == null || typeof address === 'string') {
      throw new Error('Server is not listening on a port')
    }

    // getElectron reads the Electron version from the package.json in the
    // working directory. Use one far beyond any release, so a request that
    // escapes the local mirror cannot fetch a real Electron
    projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aegir-electron-'))
    await fs.writeJSON(path.join(projectDir, 'package.json'), {
      name: 'electron-download-test',
      devDependencies: {
        electron: '^99.0.0'
      }
    })
    process.chdir(projectDir)

    env = { ELECTRON_GET_NO_PROGRESS: process.env.ELECTRON_GET_NO_PROGRESS }

    for (const key of Object.keys(process.env).filter((key) => MIRROR_ENV.test(key))) {
      env[key] = process.env[key]
      delete process.env[key]
    }

    process.env.ELECTRON_MIRROR = `http://127.0.0.1:${address.port}/`
    process.env.ELECTRON_GET_NO_PROGRESS = '1'
  })

  afterEach(async () => {
    process.chdir(cwd)

    // remove the test's own values first, then restore the saved ones, since
    // env var names are case-insensitive on Windows
    delete process.env.ELECTRON_MIRROR
    delete process.env.ELECTRON_GET_NO_PROGRESS

    for (const [key, value] of Object.entries(env)) {
      if (value == null) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }

    await new Promise((resolve, reject) => server.close((err) => err == null ? resolve(undefined) : reject(err)))
    await fs.remove(projectDir)

    // the download is cached and extracted in a directory of the real
    // Electron cache keyed by the mirror URL, which is unique per test, so
    // remove it to avoid leaving one behind every run
    if (electronPath != null) {
      const [cacheDir] = path.relative(ELECTRON_CACHE, electronPath).split(path.sep)

      if (cacheDir != null && cacheDir !== '' && cacheDir !== '..') {
        await fs.remove(path.join(ELECTRON_CACHE, cacheDir))
      }

      electronPath = undefined
    }
  })

  it('should retry a download whose connection was dropped', async () => {
    zipFailures = 1

    electronPath = await getElectron()

    expect(zipRequests).to.equal(2)
  })

  it('should retry when the checksum file is rejected', async () => {
    failShasums = true

    electronPath = await getElectron()

    expect(shasumRequests).to.equal(2)
  })

  it('should fail after every attempt fails', async () => {
    zipFailures = Infinity
    const start = Date.now()

    await expect(getElectron()).to.eventually.be.rejectedWith(Error)

    expect(zipRequests).to.equal(5)
    // waits of 1, 2, 4 and 8 seconds between attempts
    expect(Date.now() - start).to.be.at.least(14_000)
  })
})
