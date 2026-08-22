import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc')

execFileSync(process.execPath, [tsc], { cwd: root, stdio: 'inherit' })
mkdirSync(join(root, 'lib'), { recursive: true })
copyFileSync(join(root, 'src', 'how-to-play.md'), join(root, 'lib', 'how-to-play.md'))
