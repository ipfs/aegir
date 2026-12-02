/* eslint-disable no-console */
/**
 * Various utility methods used in AEgir.
 *
 * @module aegir/utils
 */

import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { constants, createBrotliCompress, createGzip } from 'node:zlib'
import { download } from '@electron/get'
import envPaths from 'env-paths'
import { execa } from 'execa'
import fg from 'fast-glob'
import fs from 'fs-extra'
import kleur from 'kleur'
import Listr from 'listr'
import PQueue from 'p-queue'
import lockfile from 'proper-lockfile'
import { readPackageUpSync } from 'read-pkg-up'
import stripBom from 'strip-bom'
import stripComments from 'strip-json-comments'
import logTransformer from 'strong-log-transformer'
import { extract } from './utils/extract-zip.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const EnvPaths = envPaths('aegir', { suffix: '' })

const manifest = readPackageUpSync({
  cwd: fs.realpathSync(process.cwd())
})

if (manifest == null) {
  throw new Error('Could not read package.json')
}

const {
  packageJson: pkg,
  path: pkgPath
} = manifest
const DIST_FOLDER = 'dist'
const SRC_FOLDER = 'src'
const TEST_FOLDER = 'test'

export { pkg }
export const repoDirectory = path.dirname(pkgPath)
/**
 * @param {string[]} p
 */
export const fromRoot = (...p) => path.join(repoDirectory, ...p)
/**
 * @param {string[]} p
 */
export const hasFile = (...p) => fs.existsSync(fromRoot(...p))
/**
 * @param {string[]} p
 */
export const fromAegir = (...p) => path.join(__dirname, '..', ...p)
export const hasTsconfig = hasFile('tsconfig.json')

export const paths = {
  dist: fromRoot(DIST_FOLDER),
  src: fromRoot(SRC_FOLDER),
  test: fromRoot(TEST_FOLDER),
  package: pkgPath
}

/**
 * Parse json with comments or empty
 *
 * @param {string} contents
 */
export const parseJson = (contents) => {
  const data = stripComments(stripBom(contents))

  // A tsconfig.json file is permitted to be completely empty.
  if (/^\s*$/.test(data)) {
    return {}
  }

  return JSON.parse(data)
}

/**
 * Read JSON file
 *
 * @param {string | number | Buffer | import("url").URL} filePath
 */
export const readJson = (filePath) => {
  return parseJson(fs.readFileSync(filePath, { encoding: 'utf-8' }))
}

/**
 * Get the config for Listr.
 *
 * @returns {{renderer: 'verbose'}} - config for Listr
 */
export const getListrConfig = () => {
  return {
    renderer: 'verbose'
  }
}

/**
 * @param {string} command
 * @param {string[] | undefined} args
 * @param {any} options
 */
export const exec = (command, args, options = {}) => {
  const result = execa(command, args, options)

  if (!options.quiet) {
    // @ts-ignore
    result.stdout.pipe(process.stdout)
  }

  // @ts-ignore
  result.stderr.pipe(process.stderr)

  return result
}

function getPlatformPath () {
  const platform = process.env.npm_config_platform || os.platform()

  switch (platform) {
    case 'mas':
    case 'darwin':
      return 'Electron.app/Contents/MacOS/Electron'
    case 'freebsd':
    case 'openbsd':
    case 'linux':
      return 'electron'
    case 'win32':
      return 'electron.exe'
    default:
      throw new Error('Electron builds are not available on platform: ' + platform)
  }
}

const ELECTRON_DOWNLOAD_ATTEMPTS = 5

export const getElectron = async () => {
  const pkg = await fs.readJSON('./package.json')

  const lockfilePath = path.join(EnvPaths.cache, '__electron-lock')
  fs.mkdirpSync(EnvPaths.cache)
  const releaseLock = await lockfile.lock(EnvPaths.cache, {
    retries: {
      retries: 10,
      // Retry 20 times during 10 minutes with
      // exponential back-off.
      // See documentation at: https://www.npmjs.com/package/retry#retrytimeoutsoptions
      factor: 1.27579
    },
    onCompromised: (err) => {
      throw new Error(`${err.message} Path: ${lockfilePath}`)
    },
    lockfilePath
  })

  const aegirManifest = await fs.readJSON(path.join(__dirname, '../package.json'))
  const version = pkg.devDependencies?.electron?.slice(1) ?? pkg.dependencies?.electron?.slice(1) ?? aegirManifest.devDependencies.electron.slice(1)
  let electronPath = ''
  let zipPath = ''

  const tasks = new Listr([{
    title: `Downloading electron: ${version}`,
    task: async (_, task) => {
      // GitHub's release asset CDN occasionally fails requests, sometimes with
      // non-standard status codes like 618, or drops the connection, so retry
      // the download, which also fetches SHASUMS256.txt
      for (let attempt = 1; ; attempt++) {
        try {
          zipPath = await download(version)
          break
        } catch (err) {
          // Node's fetch reports network errors with a generic message ("fetch
          // failed", or "terminated" for a cut off body) and puts the reason on
          // `cause`
          const cause = err instanceof Error && err.cause != null ? ` (${err.cause})` : ''
          const lastAttempt = attempt === ELECTRON_DOWNLOAD_ATTEMPTS
          task.output = `Attempt ${attempt} of ${ELECTRON_DOWNLOAD_ATTEMPTS} failed: ${err}${cause}, ${lastAttempt ? 'giving up' : 'retrying'}`

          if (lastAttempt) {
            throw err
          }

          await delay(1000 * 2 ** (attempt - 1))
        }
      }

      electronPath = path.join(path.dirname(zipPath), getPlatformPath())
    }
  }, {
    title: 'Extracting electron to system cache',
    enabled: () => !fs.existsSync(electronPath),
    task: async () => {
      await extract(zipPath, { dir: path.dirname(zipPath) })
    }
  }])

  try {
    await tasks.run()
  } finally {
    await releaseLock()
  }

  return electronPath
}

/**
 * @param {fs.PathLike} path
 */
export const brotliSize = (path) => {
  return new Promise((resolve, reject) => {
    let size = 0
    const pipe = fs.createReadStream(path).pipe(createBrotliCompress({
      params: {
        [constants.BROTLI_PARAM_QUALITY]: 11
      }
    }))
    pipe.on('error', reject)
    pipe.on('data', buf => {
      size += buf.length
    })
    pipe.on('end', () => {
      resolve(size)
    })
  })
}

/**
 * @param {fs.PathLike} path
 */
export const gzipSize = (path) => {
  return new Promise((resolve, reject) => {
    let size = 0
    const pipe = fs.createReadStream(path).pipe(createGzip({ level: 9 }))
    pipe.on('error', reject)
    pipe.on('data', buf => {
      size += buf.length
    })
    pipe.on('end', () => {
      resolve(size)
    })
  })
}

export const otp = () => {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  })
  const otp = []
  return new Promise((resolve, reject) => {
    rl.question('OTP: ', answer => {
      resolve(answer)
      console.log('\n')
      rl.close()
    })
    // @ts-ignore
    rl._writeToOutput = function _writeToOutput (k) {
      otp.push(k)
      if (otp.length === 6) {
        // @ts-ignore
        rl.write(null, { name: 'enter' })
      } else {
        // @ts-ignore
        rl.output.write('*')
      }
    }
  })
}

export const isESM = pkg.type === 'module'
export const isCJS = pkg.type !== 'module'
export const hasTypes = Boolean(pkg.types)
export const hasMain = Boolean(pkg.main)
export const hasIndexTs = hasFile('src/index.ts')
export const hasIndexJs = hasFile('src/index.js')
export const isMonorepoParent = Boolean(pkg.workspaces)
export const hasDocs = Boolean(pkg.scripts?.docs)
export const hasDocCheck = Boolean(pkg.scripts && pkg.scripts['doc-check'])

// our project types:

// 1. typescript - ESM, types, src/index.ts present
export const isTypescript = isESM && hasTypes && hasIndexTs

// 2. typedESM - ESM, types, src/index.js present
export const isTypedESM = isESM && hasTypes && hasIndexJs

// 3. CJS, no types
export const isTypedCJS = isCJS && hasMain && hasTypes

// 3. CJS, no types
export const isUntypedCJS = isCJS && hasMain

export const isMonorepoProject = (dir = process.cwd()) => {
  const cwd = path.resolve(dir, '..')
  const manifest = readPackageUpSync({
    cwd
  })

  return manifest?.packageJson.workspaces != null
}

export const isMonorepoRoot = (dir = process.cwd()) => {
  const manifest = readPackageUpSync({
    cwd: dir
  })

  return manifest?.packageJson.workspaces != null
}

export const usesReleasePlease = (dir = process.cwd()) => {
  try {
    const mainYmlPath = path.resolve(dir, '.github', 'workflows', 'main.yml')
    const contents = fs.readFileSync(mainYmlPath, {
      encoding: 'utf-8'
    })

    return contents.includes('release-please-action')
  } catch {
    return false
  }
}

export const usesSemanticReleaseMonorepo = (dir = process.cwd()) => {
  try {
    if (pkg.private) {
      return false
    }

    const cwd = path.resolve(dir, '..')
    const rootManifest = readPackageUpSync({
      cwd
    })

    return Object.values(rootManifest?.packageJson.scripts ?? {})
      .some(script => script.includes('aegir run release'))
  } catch {
    return false
  }
}

/**
 * Binaries we need are normally in `node_modules/.bin` of the root project
 * unless a sibling dependency has caused a different version to be hoisted
 * so check our local node_modules folder first, then fall back to the main
 * project node_modules folder, then fall back to the environment or fail.
 *
 * Happens quite often when old versions of typescript are in the dependency
 * tree.
 *
 * @param {string} bin
 * @returns {string}
 */
export function findBinary (bin) {
  // if bin is in local node_modules folder
  const aegirBin = fromAegir('node_modules', '.bin', bin)

  if (fs.existsSync(aegirBin)) {
    return aegirBin
  }

  // if bin has been hoisted
  const projectBin = fromRoot('node_modules', '.bin', bin)

  if (fs.existsSync(projectBin)) {
    return projectBin
  }

  // let shell work it out or error
  return bin
}

/**
 * @typedef {object} Project
 * @property {any} manifest
 * @property {string} dir
 * @property {string[]} siblingDependencies
 * @property {string[]} dependencies
 */

/**
 * @param {string} projectDir
 * @param {(project: Project) => Promise<void>} fn
 * @param {object} [opts]
 * @param {number} [opts.concurrency]
 * @param {boolean} [opts.ordered]
 */
export async function everyMonorepoProject (projectDir, fn, opts) {
  const manifest = fs.readJSONSync(path.join(projectDir, 'package.json'))
  const workspaces = manifest.workspaces

  if (!workspaces || !Array.isArray(workspaces)) {
    throw new Error('No monorepo workspaces found')
  }

  /** @type {Record<string, Project>} */
  const projects = parseProjects(projectDir, workspaces)

  checkForCircularDependencies(projects)

  const queue = new PQueue({
    concurrency: opts?.concurrency ?? os.availableParallelism?.() ?? os.cpus().length
  })

  // when running unordered, sibling dependency order is ignored and every
  // project is queued straight away - useful for scripts like `test` where
  // running in dependency order is not necessary and only slows things down
  if (opts?.ordered === false) {
    await Promise.all(Object.values(projects).map((project) => queue.add(() => fn(project))))
    return
  }

  /**
   * @type {Map<string, number>} Track the number of outstanding dependencies of each project
   *
   * This is mutated (decremented and deleted) as tasks are run for dependencies
   */
  const inDegree = new Map()
  for (const [name, project] of Object.entries(projects)) {
    inDegree.set(name, project.siblingDependencies.length)
  }

  while (inDegree.size) {
    /** @type {string[]} */
    const toRun = []

    for (const [name, d] of inDegree) {
      // when there are no more dependencies
      // the project can be added to the queue
      // and removed from the tracker
      if (d === 0) {
        toRun.push(name)
        inDegree.delete(name)
      }
    }

    await Promise.all(toRun.map((name) => queue.add(() => fn(projects[name]))))

    // decrement projects whose dependencies were just run
    for (const [name, d] of inDegree) {
      const decrement = projects[name].siblingDependencies.filter(dep => toRun.includes(dep)).length
      inDegree.set(name, d - decrement)
    }
  }
}

/**
 *
 * @param {string} projectDir
 * @param {string[]} workspaces
 */
export const getSubProjectDirectories = (projectDir, workspaces) => {
  return fg.globSync(workspaces, {
    cwd: projectDir,
    onlyFiles: false
  })
}

/**
 *
 * @param {string} projectDir
 * @param {string[]} workspaces
 */
export function parseProjects (projectDir, workspaces) {
  /** @type {Record<string, Project>} */
  const projects = {}

  for (const subProjectDir of getSubProjectDirectories(projectDir, workspaces)) {
    const stat = fs.statSync(subProjectDir)

    if (!stat.isDirectory()) {
      continue
    }

    const manifest = path.join(subProjectDir, 'package.json')

    if (!fs.existsSync(manifest)) {
      continue
    }

    const pkg = fs.readJSONSync(manifest)

    projects[pkg.name] = {
      manifest: pkg,
      dir: subProjectDir,
      siblingDependencies: [],
      dependencies: [
        ...Object.keys(pkg.dependencies ?? {}),
        ...Object.keys(pkg.devDependencies ?? {}),
        ...Object.keys(pkg.optionalDependencies ?? {}),
        ...Object.keys(pkg.peerDependencies ?? {})
      ]
    }
  }

  for (const project of Object.values(projects)) {
    for (const dep of project.dependencies) {
      if (projects[dep] != null) {
        project.siblingDependencies.push(dep)
      }
    }
  }

  return projects
}

/**
 * @param {Record<string, Project>} projects
 */
function checkForCircularDependencies (projects) {
  /**
   * @param {Project} project
   * @param {string} target
   * @param {Set<string>} checked
   * @param {string[]} chain
   * @returns {string[] | undefined}
   */
  function dependsOn (project, target, checked, chain) {
    chain = [...chain, project.manifest.name]

    if (project.manifest.name === target) {
      return chain
    }

    for (const dep of project.siblingDependencies) {
      if (checked.has(dep)) {
        // already checked this dep
        return
      }

      checked.add(dep)

      if (dep === target) {
        // circular dependency detected
        chain.push(target)
        return chain
      }

      const subChain = dependsOn(projects[dep], target, checked, chain)

      if (subChain != null) {
        return subChain
      }
    }
  }

  // check for circular dependencies
  for (const project of Object.values(projects)) {
    for (const siblingDep of project.siblingDependencies) {
      const sibling = projects[siblingDep]

      const chain = dependsOn(sibling, project.manifest.name, new Set([sibling.manifest.name]), [project.manifest.name])

      if (chain != null) {
        throw new Error(`Circular dependency detected: ${chain.join(' -> ')}`)
      }
    }
  }
}

/**
 *
 * @param {Error} error
 * @returns
 */
export const formatError = (error) => '  ' + error.message.split('\n').join('\n      ')

/**
 *
 * @param {string} code
 * @param {number[]} errorLines
 * @returns
 */
export const formatCode = (code, errorLines) => {
  const lines = code.split('\n').map((line, index) => {
    const lineNumber = index + 1
    if (errorLines.includes(lineNumber)) {
      return kleur.red().bold(`${String(lineNumber).padStart(2)}| ${line}`)
    } else {
      return `${String(lineNumber).padStart(2)}| ${line}`
    }
  })
  return '    ' + lines.join('\n    ')
}

/**
 * Pipe subprocess output to stdio
 *
 * @param {import('execa').Subprocess} subprocess
 * @param {string} prefix
 * @param {boolean} [shouldPrefix]
 */
export function pipeOutput (subprocess, prefix, shouldPrefix) {
  if (shouldPrefix === false) {
    subprocess.stdout?.pipe(process.stdout)
    subprocess.stderr?.pipe(process.stderr)

    return
  }

  const stdoutOpts = {
    tag: kleur.gray(`${prefix}:`)
  }

  const stderrOpts = {
    tag: kleur.gray(`${prefix}:`)
  }

  subprocess.stdout?.pipe(logTransformer(stdoutOpts)).pipe(process.stdout)
  subprocess.stderr?.pipe(logTransformer(stderrOpts)).pipe(process.stderr)
}
