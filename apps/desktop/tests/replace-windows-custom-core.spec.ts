import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import {
  CUSTOM_CORE_PACKAGES,
  CUSTOM_CORE_VERSION,
  RELEASE_VERSION,
  replaceWindowsCustomCore,
} from '../scripts/replace-windows-custom-core.ts'

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    renameSync: vi.fn(actual.renameSync),
    rmSync: vi.fn(actual.rmSync),
    writeFileSync: vi.fn(actual.writeFileSync),
  }
})

const TOOLS = CUSTOM_CORE_PACKAGES[0]!
const SUBAGENT = CUSTOM_CORE_PACKAGES[1]!

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

let fixtures: Map<string, Buffer> | undefined

/** A real gzipped package tarball padded to the reviewed byte count of one controlled package. */
function coreBytes(entry: typeof TOOLS): Buffer {
  fixtures ??= new Map()
  const cached = fixtures.get(entry.tarball)
  if (cached !== undefined) return cached
  const staging = mkdtempSync(join(tmpdir(), 'desktop-custom-core-fixture-'))
  try {
    mkdirSync(join(staging, 'package'))
    writeFileSync(join(staging, 'package', 'package.json'), JSON.stringify({
      name: entry.name, version: CUSTOM_CORE_VERSION,
    }))
    execFileSync('tar', ['-czf', join(staging, 'core.tgz'), '-C', staging, 'package'])
    const tarball = readFileSync(join(staging, 'core.tgz'))
    const padded = Buffer.concat([tarball, Buffer.alloc(entry.bytes - tarball.byteLength)])
    fixtures.set(entry.tarball, padded)
    return padded
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

interface Project {
  readonly packedDsh: string
  readonly sourceDirectory: string
}

function project(): Project {
  const root = mkdtempSync(join(tmpdir(), 'desktop-custom-core-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const packedDsh = join(root, 'packed', 'dsh')
  mkdirSync(packedDsh, { recursive: true })
  const sourceDirectory = join(root, 'resources', 'custom-core')
  mkdirSync(sourceDirectory, { recursive: true })
  for (const entry of CUSTOM_CORE_PACKAGES) {
    const bytes = coreBytes(entry)
    writeFileSync(join(sourceDirectory, entry.tarball), bytes)
    writeFileSync(join(sourceDirectory, `${entry.tarball}.sha256`), `${sha256(bytes)}  ${entry.tarball}\n`)
  }
  return { packedDsh, sourceDirectory }
}

function officialTarball(packedDsh: string, entry: typeof TOOLS): string {
  const official = join(packedDsh, entry.official)
  writeFileSync(official, Buffer.from('official core'))
  return official
}

function replace(target: Project) {
  return replaceWindowsCustomCore(target)
}

/** Run the replacement once and return the failure it must raise. */
function refusal(target: Project): Error {
  try {
    replace(target)
  } catch (error) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('custom core: expected the replacement to refuse')
}

it('replaces both official core tarballs with the controlled inputs', () => {
  const target = project()
  const officialTools = officialTarball(target.packedDsh, TOOLS)
  const officialSubagent = officialTarball(target.packedDsh, SUBAGENT)
  const untouched = join(target.packedDsh, `deepseek-ai-dsh-llm-${RELEASE_VERSION}.tgz`)
  writeFileSync(untouched, Buffer.from('other package'))

  const result = replace(target)
  expect(result.replacements.map(entry => entry.name)).toEqual([TOOLS.name, SUBAGENT.name])
  expect(result.replacements.map(entry => entry.destination)).toEqual([
    join(target.packedDsh, TOOLS.packed),
    join(target.packedDsh, SUBAGENT.packed),
  ])
  expect(result.replacements.map(entry => entry.bytes)).toEqual([TOOLS.bytes, SUBAGENT.bytes])
  for (const entry of CUSTOM_CORE_PACKAGES) {
    expect(result.replacements.find(candidate => candidate.name === entry.name)!.sha256)
      .toBe(sha256(coreBytes(entry)))
    expect(readFileSync(join(target.packedDsh, entry.packed))).toEqual(coreBytes(entry))
  }
  expect(existsSync(officialTools)).toBe(false)
  expect(existsSync(officialSubagent)).toBe(false)
  expect(readdirSync(target.packedDsh).sort()).toEqual([
    `deepseek-ai-dsh-llm-${RELEASE_VERSION}.tgz`, TOOLS.packed, SUBAGENT.packed,
  ].sort())
  expect(readFileSync(untouched)).toEqual(Buffer.from('other package'))
})

it('refuses a missing controlled tarball', () => {
  const target = project()
  officialTarball(target.packedDsh, TOOLS)
  rmSync(join(target.sourceDirectory, TOOLS.tarball))

  const error = refusal(target)
  expect(error.message).toMatch(/custom core/u)
  expect(error.message).toContain(join(target.sourceDirectory, TOOLS.tarball))
})

it('refuses a controlled tarball that is a directory', () => {
  const target = project()
  officialTarball(target.packedDsh, TOOLS)
  rmSync(join(target.sourceDirectory, TOOLS.tarball))
  mkdirSync(join(target.sourceDirectory, TOOLS.tarball))

  const error = refusal(target)
  expect(error.message).toMatch(/custom core/u)
  expect(error.message).toContain(`${join(target.sourceDirectory, TOOLS.tarball)} is not a regular file`)
})

it.skipIf(process.getuid?.() === 0)('refuses an unreadable controlled tarball', () => {
  const target = project()
  officialTarball(target.packedDsh, TOOLS)
  chmodSync(join(target.sourceDirectory, TOOLS.tarball), 0o000)
  onTestFinished(() => { chmodSync(join(target.sourceDirectory, TOOLS.tarball), 0o600) })

  const error = refusal(target)
  expect(error.message).toMatch(/custom core/u)
  expect(error.message).toContain(join(target.sourceDirectory, TOOLS.tarball))
})

it('refuses a controlled tarball whose byte count changed', () => {
  const target = project()
  officialTarball(target.packedDsh, TOOLS)
  const source = join(target.sourceDirectory, TOOLS.tarball)
  writeFileSync(source, Buffer.concat([coreBytes(TOOLS), Buffer.from('x')]))

  const error = refusal(target)
  expect(error.message).toMatch(/custom core/u)
  expect(error.message).toContain(`${source} is ${TOOLS.bytes + 1} bytes; expected ${TOOLS.bytes}`)
})

it('refuses a missing checksum sidecar', () => {
  const target = project()
  officialTarball(target.packedDsh, TOOLS)
  rmSync(join(target.sourceDirectory, `${TOOLS.tarball}.sha256`))

  const error = refusal(target)
  expect(error.message).toMatch(/custom core/u)
  expect(error.message).toContain(join(target.sourceDirectory, `${TOOLS.tarball}.sha256`))
})

it.each([
  ['a single field', () => `${sha256(coreBytes(TOOLS))}\n`],
  ['a short digest', () => `8a03ce84  ${TOOLS.tarball}\n`],
  ['a foreign filename', () => `${sha256(coreBytes(TOOLS))}  other.tgz\n`],
])('refuses a checksum sidecar that is not a sha256sum record: %s', (_label, record) => {
  const target = project()
  officialTarball(target.packedDsh, TOOLS)
  writeFileSync(join(target.sourceDirectory, `${TOOLS.tarball}.sha256`), record())

  const error = refusal(target)
  expect(error.message).toMatch(/custom core/u)
  expect(error.message).toMatch(/is not a sha256sum record/u)
  expect(error.message).toContain(join(target.sourceDirectory, `${TOOLS.tarball}.sha256`))
})

it('refuses a controlled tarball whose digest disagrees with the sidecar', () => {
  const target = project()
  officialTarball(target.packedDsh, TOOLS)
  const expected = sha256(Buffer.from('different bytes'))
  writeFileSync(join(target.sourceDirectory, `${TOOLS.tarball}.sha256`), `${expected}  ${TOOLS.tarball}\n`)

  const error = refusal(target)
  expect(error.message).toMatch(/custom core/u)
  expect(error.message).toContain(`sha256 is ${sha256(coreBytes(TOOLS))}; expected ${expected}`)
})

it('refuses packed inputs that omit the official core tarball', () => {
  const target = project()

  expect(refusal(target).message).toBe(
    `custom core: ${target.packedDsh} contains 0 official ${TOOLS.official} tarball(s); expected exactly 1`,
  )
})

it('refuses packed inputs that repeat the official core tarball', () => {
  const target = project()
  officialTarball(target.packedDsh, TOOLS)
  mkdirSync(join(target.packedDsh, 'stale'))
  writeFileSync(join(target.packedDsh, 'stale', TOOLS.official), Buffer.from('stale official core'))

  const error = refusal(target)
  expect(error.message).toContain(`contains 2 official ${TOOLS.official} tarball(s); expected exactly 1`)
  expect(error.message).toContain(join(target.packedDsh, 'stale', TOOLS.official))
})

it('refuses packed inputs that already carry a custom core tarball', () => {
  const target = project()
  officialTarball(target.packedDsh, TOOLS)
  writeFileSync(join(target.packedDsh, TOOLS.packed), Buffer.from('repacked core'))

  const error = refusal(target)
  expect(error.message).toContain(`already contains 1 custom ${TOOLS.packed} tarball(s); expected none before replacement`)
  expect(error.message).toContain(join(target.packedDsh, TOOLS.packed))
})

it('refuses a replacement whose custom tarball did not land exactly once', () => {
  const target = project()
  officialTarball(target.packedDsh, TOOLS)
  vi.mocked(renameSync).mockImplementationOnce(() => {})

  const error = refusal(target)
  expect(error.message).toContain(`contains 0 custom ${TOOLS.packed} tarball(s) after replacement; expected exactly 1`)
})

it('refuses a replacement that leaves the official tarball behind', () => {
  const target = project()
  officialTarball(target.packedDsh, TOOLS)
  vi.mocked(rmSync).mockImplementationOnce(() => {})

  const error = refusal(target)
  expect(error.message).toContain(`still contains 1 official ${TOOLS.official} tarball(s) after replacement; expected none`)
})

it('reports a failed write as a custom core failure that keeps the official tarball', () => {
  const target = project()
  const official = officialTarball(target.packedDsh, TOOLS)
  vi.mocked(writeFileSync).mockImplementationOnce(() => {
    throw new Error('ENOSPC: no space left on device')
  })

  const error = refusal(target)
  expect(error.message).toBe(`custom core: cannot write ${join(target.packedDsh, TOOLS.packed)}: ENOSPC: no space left on device`)
  expect(readFileSync(official)).toEqual(Buffer.from('official core'))
})

it('reports a failed rename as a custom core failure that keeps the official tarball', () => {
  const target = project()
  const official = officialTarball(target.packedDsh, TOOLS)
  vi.mocked(renameSync).mockImplementationOnce(() => {
    throw new Error('EPERM: operation not permitted')
  })

  const error = refusal(target)
  expect(error.message).toBe(`custom core: cannot write ${join(target.packedDsh, TOOLS.packed)}: EPERM: operation not permitted`)
  expect(readFileSync(official)).toEqual(Buffer.from('official core'))
  expect(readdirSync(target.packedDsh)).toEqual([TOOLS.official])
})

it('refuses a written tarball whose digest disagrees with the sidecar', async () => {
  const target = project()
  officialTarball(target.packedDsh, TOOLS)
  const actual = (await vi.importActual<typeof import('node:fs')>('node:fs')).writeFileSync
  vi.mocked(writeFileSync).mockImplementationOnce((path) => { actual(path, Buffer.from('tampered core')) })

  const error = refusal(target)
  expect(error.message).toMatch(/custom core/u)
  expect(error.message).toContain(`sha256 is ${sha256(Buffer.from('tampered core'))}; expected ${sha256(coreBytes(TOOLS))}`)
})
