import type { Place } from './state'
import { exec } from './util'

// ---------- Terminal (adaptateur) ----------

export async function terminalPath($: any): Promise<string> {
  const chosen = await $.env.get('SESSION_TERMINAL')
  if (chosen !== undefined) return chosen
  return `${(await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT}/terminals/default`
}

// Une commande de l'adaptateur ; une erreur porte son message. SESSION_TERMINAL=''
// : pas d'adaptateur, chaque appel échoue en le disant.
export async function terminal($: any, command: 'where' | 'close' | 'open' | 'screen', input?: unknown): Promise<string> {
  const path = await terminalPath($)
  if (!path) throw new Error('pas d\'adaptateur de terminal (SESSION_TERMINAL vide)')
  const out = await exec($, [path, command], { stdin: input === undefined ? undefined : JSON.stringify(input), timeoutMs: 10000 })
  if (out.exitCode !== 0) throw new Error(out.stderr.trim() || `${path} ${command} : code ${out.exitCode}`)
  return out.stdout
}

// Où tourne cette session ; undefined hors de tout terminal que l'adaptateur connaît.
export async function where($: any): Promise<Place | undefined> {
  const text = (await terminal($, 'where')).trim()
  return text ? JSON.parse(text) : undefined
}
