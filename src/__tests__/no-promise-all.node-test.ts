// Hard rule for this package: never Promise.all / Promise.allSettled. UniFi controllers (UDM) become unresponsive under
// parallel API calls, so every Protect-bound operation must be sequential. This guard keeps the rule from regressing.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..')

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__') continue
      out.push(...sourceFiles(full))
    } else if (entry.endsWith('.ts')) {
      out.push(full)
    }
  }
  return out
}

/** Drop block comments and whole-line `//` comments, so a comment that *explains* the rule does not trip it. */
function stripComments(code: string): string {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')
}

describe('package hard rules', () => {
  it('finds the source files it is supposed to guard', () => {
    assert.ok(sourceFiles(srcDir).length >= 1)
  })

  it('never uses Promise.all or Promise.allSettled in src', () => {
    const offenders = sourceFiles(srcDir)
      .filter((file) => /Promise\s*\.\s*all/.test(stripComments(readFileSync(file, 'utf8'))))
      .map((file) => relative(srcDir, file))
    assert.deepEqual(offenders, [], `Promise.all is forbidden (UDM goes unresponsive); found in: ${offenders.join(', ')}`)
  })
})
