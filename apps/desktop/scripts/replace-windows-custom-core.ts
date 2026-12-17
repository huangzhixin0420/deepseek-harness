/** Replace the packed official core tarballs with the controlled unified-tools inputs. */

import { createHash } from 'node:crypto'
import {
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'

/** Directory under `apps/desktop/resources` that holds the controlled core tarballs and their sidecars. */
export const CUSTOM_CORE_DIRECTORY = 'custom-core'

/** Version the controlled core packages carry; it differs from the product release by one suffix. */
export const CUSTOM_CORE_VERSION = '0.3.0-rc.4.unified.1'

/** Product release the controlled core packages extend. */
export const RELEASE_VERSION = '0.3.0-rc.4'

/** One controlled core package the Windows unsigned build replaces. */
export interface CustomCorePackage {
  /** npm package name the tarball carries. */
  readonly name: string
  /** File name of the controlled tarball under {@link CUSTOM_CORE_DIRECTORY}. */
  readonly tarball: string
  /** Exact byte count the reviewed tarball carries. */
  readonly bytes: number
  /** File name of the official tarball the controlled one replaces. */
  readonly official: string
  /** File name the controlled tarball takes inside the packed inputs. */
  readonly packed: string
}

/**
 * The controlled core packages of this build, in manifest order.
 *
 * Both packages carry the {@link CUSTOM_CORE_VERSION} suffix the official release lacks, so a
 * packed input that still names the official file is the one this build replaces.
 */
export const CUSTOM_CORE_PACKAGES: readonly CustomCorePackage[] = [
  {
    name: '@deepseek-ai/dsh-tools',
    tarball: `dsh-tools-${CUSTOM_CORE_VERSION}.tgz`,
    bytes: 168553,
    official: `deepseek-ai-dsh-tools-${RELEASE_VERSION}.tgz`,
    packed: `deepseek-ai-dsh-tools-${CUSTOM_CORE_VERSION}.tgz`,
  },
  {
    name: '@deepseek-ai/dsh-subagent',
    tarball: `dsh-subagent-${CUSTOM_CORE_VERSION}.tgz`,
    bytes: 284284,
    official: `deepseek-ai-dsh-subagent-${RELEASE_VERSION}.tgz`,
    packed: `deepseek-ai-dsh-subagent-${CUSTOM_CORE_VERSION}.tgz`,
  },
]

const SHA256SUMS_RECORD = /^([0-9a-f]{64}) {2}(\S+)$/u

/** Packed inputs and the controlled sources one Windows unsigned build replaces. */
export interface WindowsCustomCoreRequest {
  /** Directory of tarballs `pnpm pack` produced for the dsh family. */
  readonly packedDsh: string
  /** Directory holding the controlled tarballs and their `sha256sum` sidecars. */
  readonly sourceDirectory: string
}

/** Digests that identify the core bytes before and after the replacement. */
export interface WindowsCustomCoreReplacement {
  /** Absolute path of the controlled tarball inside the packed inputs. */
  readonly destination: string
  /** npm package name the replaced tarball carries. */
  readonly name: string
  /** SHA256 of the controlled bytes, equal before and after the replacement. */
  readonly sha256: string
  /** Byte count of the controlled tarball. */
  readonly bytes: number
}

/** Every controlled package the build replaced, in manifest order. */
export interface WindowsCustomCoreReplacements {
  readonly replacements: readonly WindowsCustomCoreReplacement[]
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function readCoreBytes(sourceTarball: string, expectedBytes: number): Buffer {
  let stats
  try {
    stats = statSync(sourceTarball)
  } catch (error) {
    throw new Error(`custom core: cannot read ${sourceTarball}: ${errorText(error)}`)
  }
  if (!stats.isFile()) throw new Error(`custom core: ${sourceTarball} is not a regular file`)
  if (stats.size !== expectedBytes) {
    throw new Error(`custom core: ${sourceTarball} is ${stats.size} bytes; expected ${expectedBytes}`)
  }
  try {
    return readFileSync(sourceTarball)
  } catch (error) {
    throw new Error(`custom core: cannot read ${sourceTarball}: ${errorText(error)}`)
  }
}

function readExpectedSha256(checksumFile: string, sourceName: string): string {
  let content: string
  try {
    content = readFileSync(checksumFile, 'utf8')
  } catch (error) {
    throw new Error(`custom core: cannot read ${checksumFile}: ${errorText(error)}`)
  }
  const record = SHA256SUMS_RECORD.exec(content.trimEnd())
  if (record === null || record[2] !== sourceName) {
    throw new Error(`custom core: ${checksumFile} is not a sha256sum record; expected "<64 hex>  ${sourceName}"`)
  }
  return record[1]!
}

function findTarballs(packedDsh: string, names: readonly string[]): Map<string, string[]> {
  const found = new Map<string, string[]>(names.map(name => [name, []]))
  for (const relative of readdirSync(packedDsh, { recursive: true, encoding: 'utf8' })) {
    const name = basename(relative)
    if (!found.has(name)) continue
    const path = join(packedDsh, relative)
    if (!statSync(path).isFile()) continue
    found.get(name)!.push(path)
  }
  return found
}

function paths(matches: readonly string[]): string {
  return matches.length === 0 ? '' : `: ${matches.join(', ')}`
}

/**
 * Swap every official packed core tarball for its controlled counterpart, stopping the build on any mismatch.
 *
 * Every guard fails with an `Error` naming `custom core` and the absolute path at fault, plus the
 * count that disagreed. The controlled tarball is written and renamed into place before the official
 * one is removed, so a failed write leaves the packed inputs unchanged. The packed directory is
 * searched recursively so a stale nested copy of either tarball also fails instead of silently
 * surviving into the package set.
 * @param request - Packed tarball directory and the directory holding the controlled sources.
 * @returns The digests and paths of every replaced package.
 */
export function replaceWindowsCustomCore(
  request: WindowsCustomCoreRequest,
): WindowsCustomCoreReplacements {
  const { packedDsh, sourceDirectory } = request
  const replacements: WindowsCustomCoreReplacement[] = []
  for (const entry of CUSTOM_CORE_PACKAGES) {
    const sourceTarball = join(sourceDirectory, entry.tarball)
    const checksumFile = `${sourceTarball}.sha256`
    const bytes = readCoreBytes(sourceTarball, entry.bytes)
    const expected = readExpectedSha256(checksumFile, entry.tarball)
    const sourceSha256 = sha256(bytes)
    if (sourceSha256 !== expected) {
      throw new Error(`custom core: ${sourceTarball} sha256 is ${sourceSha256}; expected ${expected} from ${checksumFile}`)
    }

    const before = findTarballs(packedDsh, [entry.official, entry.packed])
    const official = before.get(entry.official)!
    const officialPath = official[0]
    if (official.length !== 1 || officialPath === undefined) {
      throw new Error(`custom core: ${packedDsh} contains ${official.length} official ${entry.official} tarball(s); expected exactly 1${paths(official)}`)
    }
    const custom = before.get(entry.packed)!
    if (custom.length !== 0) {
      throw new Error(`custom core: ${packedDsh} already contains ${custom.length} custom ${entry.packed} tarball(s); expected none before replacement${paths(custom)}`)
    }

    const destination = join(packedDsh, entry.packed)
    const temporary = `${destination}.tmp`
    try {
      writeFileSync(temporary, bytes)
      renameSync(temporary, destination)
    } catch (error) {
      throw new Error(`custom core: cannot write ${destination}: ${errorText(error)}`)
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary)
    }
    const written = findTarballs(packedDsh, [entry.packed]).get(entry.packed)!
    if (written.length !== 1) {
      throw new Error(`custom core: ${packedDsh} contains ${written.length} custom ${entry.packed} tarball(s) after replacement; expected exactly 1${paths(written)}`)
    }
    let destinationSha256: string
    try {
      destinationSha256 = sha256(readFileSync(destination))
    } catch (error) {
      throw new Error(`custom core: cannot read ${destination}: ${errorText(error)}`)
    }
    if (destinationSha256 !== expected) {
      throw new Error(`custom core: ${destination} sha256 is ${destinationSha256}; expected ${expected} from ${checksumFile}`)
    }

    rmSync(officialPath, { force: true })
    const remaining = findTarballs(packedDsh, [entry.official]).get(entry.official)!
    if (remaining.length !== 0) {
      throw new Error(`custom core: ${packedDsh} still contains ${remaining.length} official ${entry.official} tarball(s) after replacement; expected none${paths(remaining)}`)
    }
    replacements.push({ destination, name: entry.name, sha256: destinationSha256, bytes: bytes.byteLength })
  }
  return { replacements }
}
