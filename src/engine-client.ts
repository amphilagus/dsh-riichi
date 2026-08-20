import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { EngineSnapshot, RiichiAct } from './types.ts'

const here = dirname(fileURLToPath(import.meta.url))
const engineDir = join(here, '..', 'engine')

export class EngineError extends Error {
  readonly code: string
  readonly legalActions?: unknown[]
  constructor(code: string, message: string, legalActions?: unknown[]) {
    super(message)
    this.code = code
    this.legalActions = legalActions
  }
}

export interface EngineClient {
  create(matchId: string, seed?: number): Promise<EngineSnapshot>
  playerSnapshot(matchId: string, player: number): Promise<EngineSnapshot>
  publicSnapshot(matchId: string): Promise<EngineSnapshot>
  act(matchId: string, player: number, action: RiichiAct | Record<string, unknown>): Promise<EngineSnapshot>
  query(matchId: string, player: number, name: string, args: Record<string, unknown>): Promise<{ ok: true; name: string; result: unknown }>
  destroy(matchId: string): Promise<void>
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text()
  try {
    return text ? JSON.parse(text) : {}
  } catch {
    return { error: { code: 'bad_json', message: text } }
  }
}

export class HttpEngineClient implements EngineClient {
  constructor(private readonly baseUrl: string) {}

  private url(path: string): string {
    return `${this.baseUrl.replace(/\/$/, '')}${path}`
  }

  private async json(path: string, init?: RequestInit): Promise<unknown> {
    const res = await fetch(this.url(path), {
      ...init,
      headers: { accept: 'application/json', 'content-type': 'application/json', ...init?.headers },
    })
    const body = await readJson(res)
    if (!res.ok) {
      const err = body as { error?: { code?: string; message?: string }; legalActions?: unknown[] }
      throw new EngineError(
        err.error?.code ?? 'engine_error',
        err.error?.message ?? `engine HTTP ${res.status}`,
        err.legalActions,
      )
    }
    return body
  }

  async create(matchId: string, seed?: number): Promise<EngineSnapshot> {
    return await this.json('/matches', {
      method: 'POST',
      body: JSON.stringify({ matchId, seed }),
    }) as EngineSnapshot
  }

  async playerSnapshot(matchId: string, player: number): Promise<EngineSnapshot> {
    return await this.json(`/matches/${encodeURIComponent(matchId)}/player/${player}`) as EngineSnapshot
  }

  async publicSnapshot(matchId: string): Promise<EngineSnapshot> {
    return await this.json(`/matches/${encodeURIComponent(matchId)}`) as EngineSnapshot
  }

  async act(
    matchId: string,
    player: number,
    action: RiichiAct | Record<string, unknown>,
  ): Promise<EngineSnapshot> {
    return await this.json(`/matches/${encodeURIComponent(matchId)}/act`, {
      method: 'POST',
      body: JSON.stringify({ player, action }),
    }) as EngineSnapshot
  }

  async query(
    matchId: string,
    player: number,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ ok: true; name: string; result: unknown }> {
    return await this.json(`/matches/${encodeURIComponent(matchId)}/query`, {
      method: 'POST',
      body: JSON.stringify({ player, name, args }),
    }) as { ok: true; name: string; result: unknown }
  }

  async destroy(matchId: string): Promise<void> {
    await this.json(`/matches/${encodeURIComponent(matchId)}`, { method: 'DELETE' })
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (!addr || typeof addr === 'string') {
        server.close()
        reject(new Error('no port'))
        return
      }
      const port = addr.port
      server.close((err) => {
        if (err) reject(err)
        else resolve(port)
      })
    })
  })
}

async function waitHealthy(baseUrl: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 20_000
  let last = 'not started'
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`riichi engine exited ${child.exitCode}: ${last}`)
    }
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(500) })
      if (res.ok) return
      last = `HTTP ${res.status}`
    } catch (err) {
      last = err instanceof Error ? err.message : String(err)
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`riichi engine did not become healthy: ${last}`)
}

export async function startSidecar(): Promise<{ client: HttpEngineClient; stop: () => void; baseUrl: string }> {
  const port = await freePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const child = spawn('uv', ['run', 'python', '-m', 'dsh_riichi_engine', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: engineDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr?.on('data', (chunk) => {
    stderr += String(chunk)
  })
  child.stdout?.on('data', () => { /* ready line */ })
  try {
    await waitHealthy(baseUrl, child)
  } catch (err) {
    child.kill('SIGKILL')
    const extra = stderr.trim() ? ` ${stderr.trim()}` : ''
    throw new Error((err instanceof Error ? err.message : String(err)) + extra)
  }
  return {
    client: new HttpEngineClient(baseUrl),
    baseUrl,
    stop: () => {
      child.kill('SIGTERM')
    },
  }
}
