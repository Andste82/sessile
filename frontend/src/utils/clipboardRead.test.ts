import { describe, expect, it } from 'vitest'
import { readClipboard } from './clipboardRead'

describe('readClipboard', () => {
  const clip = (readText: () => Promise<string>) => ({ readText })

  it('returns the text where the page may read it', async () => {
    expect(await readClipboard(true, clip(async () => 'ls -la'))).toBe('ls -la')
  })

  it('tells an empty clipboard from one it may not read', async () => {
    expect(await readClipboard(true, clip(async () => ''))).toBe('')
  })

  it('gives up over plain http', async () => {
    expect(await readClipboard(false, clip(async () => 'x'))).toBeNull()
    expect(await readClipboard(true, undefined)).toBeNull()
  })

  it('gives up when the user refuses', async () => {
    const refused = clip(async () => {
      throw new Error('NotAllowedError')
    })
    expect(await readClipboard(true, refused)).toBeNull()
  })
})
