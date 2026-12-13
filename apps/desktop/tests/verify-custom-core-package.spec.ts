import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { DESKTOP_HOST_PROTOCOL_VERSION } from '../src/host-protocol.ts'
import { writeDesktopRuntime } from '../src/runtime-tree.ts'
import {
  CUSTOM_CORE_DIRECTORY,
  CUSTOM_CORE_PACKAGES,
  CUSTOM_CORE_VERSION,
  RELEASE_VERSION,
} from '../scripts/replace-windows-custom-core.ts'
import {
  verifyControlledCore,
  verifyCustomCorePackage,
  type CustomCorePackageAuditSummary,
} from '../scripts/verify-custom-core-package.ts'
import { writePackage } from './runtime-fixture.ts'

const require = createRequire(import.meta.url)
const builderRequire = createRequire(require.resolve('app-builder-lib/package.json'))
const { createPackage, createPackageWithOptions } = builderRequire('@electron/asar') as {
  createPackage: (source: string, destination: string) => Promise<void>
  createPackageWithOptions: (source: string, destination: string, options: { unpack?: string }) => Promise<void>
}

const APP_ROOT = join(import.meta.dirname, '..')
const SCRIPT = join(APP_ROOT, 'scripts', 'verify-custom-core-package.ts')
const CONTROLLED_ROOT = join(APP_ROOT, 'resources', CUSTOM_CORE_DIRECTORY)
const TOOLS = CUSTOM_CORE_PACKAGES[0]!
const SUBAGENT = CUSTOM_CORE_PACKAGES[1]!
const DSH = '@deepseek-ai/dsh'
const HOST = '@deepseek-ai/dsh-desktop-host'
const DESKTOP = '@deepseek-ai/dsh-desktop'

const roots: string[] = []

interface Fixture {
  readonly packages: string
  readonly runtime: string
  readonly app: string
}

interface FixtureOptions {
  readonly releaseVersion?: string
  readonly dshVersion?: string
  readonly hostVersion?: string
  readonly toolsVersion?: string
  readonly toolsRecordVersion?: string
  readonly toolsRecordBytes?: number
  readonly toolsRecordIntegrity?: string
  readonly toolsRecords?: number
  readonly subagentVersion?: string
  readonly subagentRecordVersion?: string
  readonly sharedTools?: boolean
  readonly desktopVersion?: string
  readonly archiveToolsVersion?: string
  readonly archiveToolsBody?: string
  readonly archiveSubagentVersion?: string
  readonly descriptorSuffix?: string
  readonly runtimeExtra?: Readonly<Record<string, string>>
  readonly unpack?: string
  readonly extraArchive?: Readonly<Record<string, string>>
  readonly extraApplication?: Readonly<Record<string, string>>
}

function integrity(body: Buffer): string {
  return `sha512-${createHash('sha512').update(body).digest('base64')}`
}

function sha256(body: Buffer): string {
  return createHash('sha256').update(body).digest('hex')
}

function write(root: string, path: string, body: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), body)
}

function temporary(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-custom-core-audit-'))
  roots.push(root)
  return root
}

/** The committed controlled tarball of one core package. */
function controlledInput(entry: typeof TOOLS): string {
  return join(CONTROLLED_ROOT, entry.tarball)
}

async function fixture(options: FixtureOptions = {}): Promise<Fixture> {
  const root = temporary()
  const release = options.releaseVersion ?? RELEASE_VERSION
  const sharedTools = options.sharedTools !== false
  const runtime = join(root, 'dsh')
  mkdirSync(runtime)
  const shared = [{ name: DSH, version: release }, { name: HOST, version: release }]
  if (sharedTools) {
    shared.push({ name: TOOLS.name, version: options.toolsVersion ?? CUSTOM_CORE_VERSION })
    shared.push({ name: SUBAGENT.name, version: options.subagentVersion ?? CUSTOM_CORE_VERSION })
  }
  for (const entry of shared) writePackage(join(runtime, 'node_modules'), entry.name, { version: entry.version })
  for (const [path, body] of Object.entries(options.runtimeExtra ?? {})) write(runtime, path, body)
  writeDesktopRuntime(runtime, {
    schemaVersion: 1,
    version: release,
    hostProtocolVersion: DESKTOP_HOST_PROTOCOL_VERSION,
    nodeVersion: '24.17.0',
    pnpmVersion: '11.7.0',
  }, shared.map(entry => entry.name), { platform: 'win32', arch: 'x64' })

  const controlled = readFileSync(controlledInput(TOOLS))
  const toolsRecord = {
    name: TOOLS.name,
    version: options.toolsRecordVersion ?? CUSTOM_CORE_VERSION,
    file: TOOLS.packed,
    bytes: options.toolsRecordBytes ?? controlled.byteLength,
    integrity: options.toolsRecordIntegrity ?? integrity(controlled),
  }
  const subagent = readFileSync(controlledInput(SUBAGENT))
  const subagentRecord = {
    name: SUBAGENT.name,
    version: options.subagentRecordVersion ?? CUSTOM_CORE_VERSION,
    file: SUBAGENT.packed,
    bytes: subagent.byteLength,
    integrity: integrity(subagent),
  }
  const packages = [
    { name: DSH, version: options.dshVersion ?? RELEASE_VERSION, file: `deepseek-ai-dsh-${RELEASE_VERSION}.tgz`, bytes: 3, integrity: integrity(Buffer.from('dsh')) },
    ...Array.from({ length: options.toolsRecords ?? 1 }, () => toolsRecord),
    subagentRecord,
    { name: HOST, version: options.hostVersion ?? RELEASE_VERSION, file: `deepseek-ai-dsh-desktop-host-${RELEASE_VERSION}.tgz`, bytes: 4, integrity: integrity(Buffer.from('host')) },
  ].sort((left, right) => left.name.localeCompare(right.name))
  const packageSet = join(root, 'package-set')
  mkdirSync(packageSet, { recursive: true })
  writeFileSync(join(packageSet, 'desktop-packages.json'), `${JSON.stringify({ schemaVersion: 1, packages })}\n`)

  const source = join(root, 'app-source')
  mkdirSync(source)
  writeFileSync(join(source, 'package.json'), `${JSON.stringify({
    name: DESKTOP,
    version: options.desktopVersion ?? release,
    main: 'lib/main.js',
  })}\n`)
  write(source, 'lib/main.js', 'export {}\n')
  cpSync(runtime, join(source, 'dsh'), { recursive: true })
  if (options.archiveToolsVersion !== undefined) {
    writeFileSync(join(source, 'dsh', 'node_modules', TOOLS.name, 'package.json'), `${JSON.stringify({
      name: TOOLS.name,
      version: options.archiveToolsVersion,
    })}\n`)
  }
  if (options.archiveToolsBody !== undefined) {
    writeFileSync(join(source, 'dsh', 'node_modules', TOOLS.name, 'index.js'), options.archiveToolsBody)
  }
  if (options.archiveSubagentVersion !== undefined) {
    writeFileSync(join(source, 'dsh', 'node_modules', SUBAGENT.name, 'package.json'), `${JSON.stringify({
      name: SUBAGENT.name,
      version: options.archiveSubagentVersion,
    })}\n`)
  }
  if (options.descriptorSuffix !== undefined) {
    const descriptor = join(source, 'dsh', 'desktop-runtime.json')
    writeFileSync(descriptor, `${readFileSync(descriptor, 'utf8')}${options.descriptorSuffix}`)
  }
  for (const [path, body] of Object.entries(options.extraArchive ?? {})) write(source, path, body)
  const app = join(root, 'app')
  mkdirSync(join(app, 'resources'), { recursive: true })
  const archive = join(app, 'resources', 'app.asar')
  // The ASAR writer ends its stream without awaiting the flush, so the archive can still be
  // incomplete when the promise resolves. Build it beside the target and move it into place, so
  // a reader never observes a partially written header.
  const staging = join(root, 'app.asar.staging')
  if (options.unpack === undefined) await createPackage(source, staging)
  else await createPackageWithOptions(source, staging, { unpack: options.unpack })
  await settledArchive(staging)
  renameSync(staging, archive)
  if (existsSync(`${staging}.unpacked`)) renameSync(`${staging}.unpacked`, `${archive}.unpacked`)
  for (const [path, body] of Object.entries(options.extraApplication ?? {})) write(app, path, body)
  return { packages: join(packageSet, 'desktop-packages.json'), runtime: join(runtime, 'desktop-runtime.json'), app }
}

/**
 * Wait until the staged archive stops growing, so the writer has flushed every byte.
 * @param archive - Staged ASAR path whose size settles once the write finished.
 */
async function settledArchive(archive: string): Promise<void> {
  let previous = -1
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const size = existsSync(archive) ? statSync(archive).size : 0
    if (size > 0 && size === previous) return
    previous = size
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`custom core audit: the staged archive at ${archive} never stopped growing`)
}

function audit(fixture: Fixture): Promise<CustomCorePackageAuditSummary> {
  return verifyCustomCorePackage(fixture)
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

it('reports the controlled core, release versions, and archive inventory of a custom-core package', async () => {
  const built = await fixture()
  const summary = await audit(built)
  expect(summary).toMatchObject({
    release: RELEASE_VERSION,
    customCore: CUSTOM_CORE_VERSION,
    desktop: `${DESKTOP}@${RELEASE_VERSION}`,
    dsh: `${DSH}@${RELEASE_VERSION}`,
    host: `${HOST}@${RELEASE_VERSION}`,
    integrity: [
      integrity(readFileSync(controlledInput(TOOLS))),
      integrity(readFileSync(controlledInput(SUBAGENT))),
    ],
    bytes: [
      readFileSync(controlledInput(TOOLS)).byteLength,
      readFileSync(controlledInput(SUBAGENT)).byteLength,
    ],
    sharedPackages: [
      `${DSH}@${RELEASE_VERSION}`,
      `${HOST}@${RELEASE_VERSION}`,
      `${SUBAGENT.name}@${CUSTOM_CORE_VERSION}`,
      `${TOOLS.name}@${CUSTOM_CORE_VERSION}`,
    ],
  })
})

it('rejects a package set without a dsh-tools record', async () => {
  const built = await fixture({ toolsRecords: 0 })
  await expect(audit(built)).rejects.toThrow(`expected exactly one ${TOOLS.name} record; found 0`)
})

it('rejects a package set with two dsh-tools records', async () => {
  const built = await fixture({ toolsRecords: 2 })
  await expect(audit(built)).rejects.toThrow(/duplicate package name or filename/u)
})

it('rejects a dsh-tools record whose version is not the custom core', async () => {
  const built = await fixture({ toolsRecordVersion: RELEASE_VERSION })
  await expect(audit(built)).rejects.toThrow(`${TOOLS.name}@${RELEASE_VERSION} does not match ${CUSTOM_CORE_VERSION}`)
})

it('rejects a dsh-subagent record whose version is not the custom core', async () => {
  const built = await fixture({ subagentRecordVersion: RELEASE_VERSION })
  await expect(audit(built)).rejects.toThrow(`${SUBAGENT.name}@${RELEASE_VERSION} does not match ${CUSTOM_CORE_VERSION}`)
})

it('rejects a dsh-tools record that no longer matches the controlled bytes', async () => {
  const built = await fixture({ toolsRecordBytes: TOOLS.bytes - 1 })
  await expect(audit(built)).rejects.toThrow(`dsh-tools tarball is ${TOOLS.bytes - 1} bytes; expected ${TOOLS.bytes}`)
})

it('rejects a dsh-tools record whose integrity is not the sha512 of the controlled tarball', async () => {
  const built = await fixture({ toolsRecordIntegrity: 'sha512-AAAA' })
  const expected = integrity(readFileSync(controlledInput(TOOLS)))
  await expect(audit(built)).rejects.toThrow(`dsh-tools integrity is sha512-AAAA; expected ${expected}`)
})

it('binds the controlled tarball to the committed sha256 sidecar', () => {
  const tarball = controlledInput(TOOLS)
  const controlled = verifyControlledCore({
    name: TOOLS.name,
    version: CUSTOM_CORE_VERSION,
    file: TOOLS.packed,
    bytes: readFileSync(tarball).byteLength,
    integrity: integrity(readFileSync(tarball)),
  }, { tarball, checksum: `${tarball}.sha256` })
  expect(controlled.sha256).toBe(sha256(readFileSync(tarball)))
})

it('rejects a controlled tarball whose bytes no longer match the committed sidecar', () => {
  const root = temporary()
  const body = Buffer.from(readFileSync(controlledInput(TOOLS)))
  const expected = sha256(body)
  body[0] = body[0]! ^ 0xff
  const tarball = join(root, TOOLS.tarball)
  writeFileSync(tarball, body)
  const checksum = `${tarball}.sha256`
  writeFileSync(checksum, `${expected}  ${TOOLS.tarball}\n`)
  const record = {
    name: TOOLS.name,
    version: CUSTOM_CORE_VERSION,
    file: TOOLS.packed,
    bytes: body.byteLength,
    integrity: integrity(body),
  }
  expect(() => verifyControlledCore(record, { tarball, checksum }))
    .toThrow(`${tarball} sha256 is ${sha256(body)}; expected ${expected} from ${checksum}`)
})

it('rejects a sidecar that names another file', () => {
  const root = temporary()
  const body = Buffer.from(readFileSync(controlledInput(TOOLS)))
  const tarball = join(root, TOOLS.tarball)
  writeFileSync(tarball, body)
  const checksum = `${tarball}.sha256`
  writeFileSync(checksum, `${sha256(body)}  other-core.tgz\n`)
  expect(() => verifyControlledCore({
    name: TOOLS.name,
    version: CUSTOM_CORE_VERSION,
    file: TOOLS.packed,
    bytes: body.byteLength,
    integrity: integrity(body),
  }, { tarball, checksum })).toThrow(`${checksum} is not a sha256sum record; expected "<64 hex>  ${TOOLS.tarball}"`)
})

it('rejects a sidecar that is not a two-field sha256sum record', () => {
  const root = temporary()
  const body = Buffer.from(readFileSync(controlledInput(TOOLS)))
  const tarball = join(root, TOOLS.tarball)
  writeFileSync(tarball, body)
  const checksum = `${tarball}.sha256`
  writeFileSync(checksum, `${sha256(body)}\n`)
  expect(() => verifyControlledCore({
    name: TOOLS.name,
    version: CUSTOM_CORE_VERSION,
    file: TOOLS.packed,
    bytes: body.byteLength,
    integrity: integrity(body),
  }, { tarball, checksum })).toThrow(/is not a sha256sum record/u)
})

it('rejects a missing sidecar', () => {
  const root = temporary()
  const body = Buffer.from(readFileSync(controlledInput(TOOLS)))
  const tarball = join(root, TOOLS.tarball)
  writeFileSync(tarball, body)
  const checksum = `${tarball}.sha256`
  expect(() => verifyControlledCore({
    name: TOOLS.name,
    version: CUSTOM_CORE_VERSION,
    file: TOOLS.packed,
    bytes: body.byteLength,
    integrity: integrity(body),
  }, { tarball, checksum })).toThrow(`cannot read ${checksum}`)
})

it('rejects a packaged application whose Desktop version is not the release', async () => {
  const built = await fixture({ desktopVersion: '0.3.0-rc.0' })
  await expect(audit(built)).rejects.toThrow(`application package is ${DESKTOP}@0.3.0-rc.0; expected ${DESKTOP}@${RELEASE_VERSION}`)
})

it('rejects a package set whose dsh record is not the release', async () => {
  const built = await fixture({ dshVersion: '0.3.0-rc.0' })
  await expect(audit(built)).rejects.toThrow(`${DSH}@0.3.0-rc.0 does not match Desktop ${RELEASE_VERSION}`)
})

it('rejects a package set whose desktop host record is not the release', async () => {
  const built = await fixture({ hostVersion: '0.3.0-rc.0' })
  await expect(audit(built)).rejects.toThrow(`${HOST}@0.3.0-rc.0 does not match Desktop ${RELEASE_VERSION}`)
})

it('rejects a runtime whose release version is not the expected one', async () => {
  const built = await fixture({ releaseVersion: '0.3.0-rc.0' })
  await expect(audit(built)).rejects.toThrow(`bundled 0.3.0-rc.0 is not the expected ${RELEASE_VERSION}`)
})

it('rejects a runtime that does not declare the custom core as a shared package', async () => {
  const built = await fixture({ sharedTools: false })
  await expect(audit(built)).rejects.toThrow(`expected exactly one ${TOOLS.name} shared package; found 0`)
})

it('rejects a runtime whose dsh-tools shared package is not the custom core', async () => {
  const built = await fixture({ toolsVersion: RELEASE_VERSION })
  await expect(audit(built)).rejects.toThrow(`shared package ${TOOLS.name}@${RELEASE_VERSION} does not match ${CUSTOM_CORE_VERSION}`)
})

it('rejects an archive whose dsh-tools package is not the custom core', async () => {
  const built = await fixture({ archiveToolsVersion: RELEASE_VERSION })
  await expect(audit(built)).rejects.toThrow(
    `application bundles ${TOOLS.name}@${RELEASE_VERSION}; expected ${TOOLS.name}@${CUSTOM_CORE_VERSION}`,
  )
})

it('rejects an archive whose dsh-subagent package is not the custom core', async () => {
  const built = await fixture({ archiveSubagentVersion: RELEASE_VERSION })
  await expect(audit(built)).rejects.toThrow(
    `application bundles ${SUBAGENT.name}@${RELEASE_VERSION}; expected ${SUBAGENT.name}@${CUSTOM_CORE_VERSION}`,
  )
})

it('rejects an archive that still carries the official core tarball', async () => {
  const built = await fixture({ extraArchive: { [`dsh/${TOOLS.official}`]: 'official core' } })
  await expect(audit(built)).rejects.toThrow('custom core package:')
})

it('rejects an application directory that carries the update configuration', async () => {
  const built = await fixture({ extraApplication: { 'resources/app-update.yml': 'provider: generic\n' } })
  await expect(audit(built)).rejects.toThrow('update configuration at resources/app-update.yml')
})

it('prints the audit summary from the command line', async () => {
  const built = await fixture()
  const run = spawnSync(process.execPath, ['--import', 'tsx/esm', SCRIPT,
    '--packages', built.packages, '--runtime', built.runtime, '--app', built.app], {
    cwd: resolve(APP_ROOT, '..', '..'), encoding: 'utf8', timeout: 120_000,
  })
  expect(run.stderr).toBe('')
  expect(run.status).toBe(0)
  expect(JSON.parse(run.stdout)).toMatchObject({ release: RELEASE_VERSION, customCore: CUSTOM_CORE_VERSION })
})

it('prints every violation and exits non-zero from the command line', async () => {
  const built = await fixture({ extraApplication: { 'resources/app-update.yml': 'provider: generic\n' } })
  const run = spawnSync(process.execPath, ['--import', 'tsx/esm', SCRIPT,
    '--packages', built.packages, '--runtime', built.runtime, '--app', built.app], {
    cwd: resolve(APP_ROOT, '..', '..'), encoding: 'utf8', timeout: 120_000,
  })
  expect(run.status).toBe(1)
  expect(run.stdout).toBe('')
  expect(run.stderr).toContain('update configuration at resources/app-update.yml')
})
