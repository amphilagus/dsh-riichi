import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { MatchEvent, PlayerRecord, SpectatorView } from 'dsh-gaming-protocol'

export interface PersistedRosterEntry {
  seat: string
  playerId: string
  username?: string
  record?: PlayerRecord
  lastFive?: Array<number | 'W' | 'L' | 'D'>
}

export interface PersistedTerminalMatch {
  schemaVersion: 1
  matchId: string
  gameId: string
  gameSlug: string
  rulesVersion: string
  status: 'ended'
  plyCount: number
  spectator: SpectatorView
  roster: PersistedRosterEntry[]
  event: MatchEvent & { sig: string }
  delivered: boolean
}

function validateRecord(value: unknown, source: string): PersistedTerminalMatch {
  if (!value || typeof value !== 'object') throw new Error(`invalid terminal record ${source}`)
  const record = value as Partial<PersistedTerminalMatch>
  if (
    record.schemaVersion !== 1
    || typeof record.matchId !== 'string' || !record.matchId
    || typeof record.gameId !== 'string' || !record.gameId
    || typeof record.gameSlug !== 'string' || !record.gameSlug
    || typeof record.rulesVersion !== 'string' || !record.rulesVersion
    || record.status !== 'ended'
    || !Number.isInteger(record.plyCount) || Number(record.plyCount) < 0
    || typeof record.delivered !== 'boolean'
    || !record.spectator || record.spectator.status !== 'ended'
    || record.spectator.matchId !== record.matchId
    || typeof record.spectator.spectatorUrl !== 'string' || !record.spectator.spectatorUrl
    || !record.spectator.observation
    || !record.spectator.ended
    || !record.event || record.event.kind !== 'match_ended'
    || record.event.matchId !== record.matchId
    || record.event.gameId !== record.gameId
    || record.event.gameSlug !== record.gameSlug
    || record.event.rulesVersion !== record.rulesVersion
    || record.event.status !== 'completed'
    || record.event.plyCount !== record.plyCount
    || record.event.spectatorUrl !== record.spectator.spectatorUrl
    || typeof record.event.sig !== 'string' || !record.event.sig
    || !Array.isArray(record.roster)
    || !Array.isArray(record.event.seats)
    || record.event.seats.length !== record.roster.length
  ) {
    throw new Error(`invalid terminal record ${source}`)
  }
  return record as PersistedTerminalMatch
}

function immutableJson(record: PersistedTerminalMatch): string {
  return JSON.stringify({ ...record, delivered: false })
}

function fsyncDirectory(path: string) {
  const dirFd = openSync(path, 'r')
  try {
    fsyncSync(dirFd)
  } finally {
    closeSync(dirFd)
  }
}

export class TerminalStore {
  private readonly records = new Map<string, PersistedTerminalMatch>()
  private readonly terminalDir?: string

  constructor(dataDir: string | null) {
    if (dataDir === null) return
    this.terminalDir = join(dataDir, 'terminal-matches')
    mkdirSync(this.terminalDir, { recursive: true })
    for (const name of readdirSync(this.terminalDir).sort()) {
      if (!name.endsWith('.tmp')) continue
      const tmp = join(this.terminalDir, name)
      const raw = readFileSync(tmp, 'utf8')
      let record: PersistedTerminalMatch
      try {
        record = validateRecord(JSON.parse(raw) as unknown, tmp)
      } catch {
        // A crash before fsync can leave a partial temporary file. It was never
        // committed and no event could have been sent after this synchronous write.
        unlinkSync(tmp)
        fsyncDirectory(this.terminalDir)
        continue
      }
      const path = this.pathFor(record.matchId)!
      if (existsSync(path)) unlinkSync(tmp)
      else renameSync(tmp, path)
      fsyncDirectory(this.terminalDir)
    }
    for (const name of readdirSync(this.terminalDir).sort()) {
      if (!name.endsWith('.json')) continue
      const path = join(this.terminalDir, name)
      const record = validateRecord(JSON.parse(readFileSync(path, 'utf8')) as unknown, path)
      if (this.records.has(record.matchId)) throw new Error(`duplicate terminal match ${record.matchId}`)
      this.records.set(record.matchId, record)
    }
  }

  all(): PersistedTerminalMatch[] {
    return [...this.records.values()].map((record) => structuredClone(record))
  }

  get(matchId: string): PersistedTerminalMatch | undefined {
    const record = this.records.get(matchId)
    return record ? structuredClone(record) : undefined
  }

  pending(): PersistedTerminalMatch[] {
    return this.all().filter((record) => !record.delivered)
  }

  persist(record: PersistedTerminalMatch): PersistedTerminalMatch {
    const valid = validateRecord(structuredClone(record), record.matchId)
    const existing = this.records.get(valid.matchId)
    if (existing) {
      if (immutableJson(existing) !== immutableJson(valid)) {
        throw new Error(`terminal match conflict ${valid.matchId}`)
      }
      return structuredClone(existing)
    }
    this.write(valid)
    this.records.set(valid.matchId, valid)
    return structuredClone(valid)
  }

  markDelivered(matchId: string): PersistedTerminalMatch {
    const existing = this.records.get(matchId)
    if (!existing) throw new Error(`unknown terminal match ${matchId}`)
    if (existing.delivered) return structuredClone(existing)
    const delivered = { ...existing, delivered: true }
    this.write(delivered)
    this.records.set(matchId, delivered)
    return structuredClone(delivered)
  }

  pathFor(matchId: string): string | undefined {
    if (!this.terminalDir) return undefined
    const digest = createHash('sha256').update(matchId).digest('hex')
    return join(this.terminalDir, `${digest}.json`)
  }

  private write(record: PersistedTerminalMatch) {
    const path = this.pathFor(record.matchId)
    if (!path) return
    const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`
    let fd: number | undefined
    try {
      fd = openSync(tmp, 'wx', 0o600)
      writeFileSync(fd, `${JSON.stringify(record)}\n`, 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      renameSync(tmp, path)
      fsyncDirectory(this.terminalDir!)
    } catch (err) {
      if (fd !== undefined) closeSync(fd)
      if (existsSync(tmp)) unlinkSync(tmp)
      throw err
    }
  }
}
