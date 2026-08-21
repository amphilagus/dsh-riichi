import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const TILE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'tiles')
const TILE_NAME = /^(back|r5[mps]|[1-9][mps]|[1-7]z)\.svg$/

const tiles = new Map<string, string>()
for (const name of readdirSync(TILE_DIR)) {
  if (!TILE_NAME.test(name)) continue
  tiles.set(name, readFileSync(join(TILE_DIR, name), 'utf8'))
}

export function tileSvg(file: string): string | null {
  return tiles.get(file) ?? null
}
