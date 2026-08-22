import { serve } from '@hono/node-server'
import { startSidecar } from './engine-client.ts'
import {
  assertPublicSpectatorReachable,
  createRiichiApp,
  heartbeat,
  registerWithPlatform,
  type RiichiConfig,
} from './server.ts'
import { DEFAULT_GAME_SECRET, DEFAULT_PORT } from './version.ts'

const sidecar = await startSidecar()

const config: RiichiConfig = {
  secret: process.env.GAME_SECRET ?? DEFAULT_GAME_SECRET,
  publicBaseUrl: process.env.PUBLIC_BASE_URL ?? `http://127.0.0.1:${DEFAULT_PORT}`,
  platformUrl: process.env.PLATFORM_URL,
  engine: sidecar.client,
  botActionDelayMs: Number(process.env.BOT_ACTION_DELAY_MS ?? 500),
}

const port = Number(process.env.PORT ?? DEFAULT_PORT)
const { app } = createRiichiApp(config)

const server = serve({ fetch: app.fetch, port, hostname: '0.0.0.0' }, (info) => {
  console.log(`dsh-riichi listening on 0.0.0.0:${info.port}`)
  console.log(`spectator probe: ${config.publicBaseUrl}/spectate/probe`)
  console.log(`engine sidecar: ${sidecar.baseUrl}`)
  void start()
})

async function connectPlatform() {
  if (!config.platformUrl) return
  for (let i = 0; i < 30; i++) {
    try {
      await registerWithPlatform(config)
      console.log(`registered with ${config.platformUrl}`)
      return
    } catch (err) {
      console.warn(`register retry ${i + 1}:`, err instanceof Error ? err.message : err)
      await new Promise((r) => setTimeout(r, 1000))
    }
  }
  console.error('gave up registering with platform')
}

async function start() {
  try {
    await assertPublicSpectatorReachable(config.publicBaseUrl)
  } catch (err) {
    console.error(err instanceof Error ? err.message : err)
    sidecar.stop()
    process.exit(1)
  }
  await connectPlatform()
}

setInterval(() => {
  void heartbeat(config).catch((err) => {
    console.warn('heartbeat failed', err instanceof Error ? err.message : err)
  })
}, 15_000)

function shutdown() {
  sidecar.stop()
  server.close()
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
