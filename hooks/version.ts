import { S } from './state'
import { readJson } from './util'

// La version du mod : celle que la session a chargée (lue une fois par chargement), celle du disque
// de la machine (ce qui y est tiré), celles que les autres machines publient dans yah. D'où une alerte
// sous l'invite quand elle n'est pas à jour.

export const MOD_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/
// Un rechargement prend quelques secondes après une écriture du disque (fin de tour pour une session
// au travail) : au-delà, la session qui tourne encore sur l'ancien code ne rechargera pas seule.
const RELOAD_MS = 2 * 60_000

let loaded: string | undefined

async function pluginJson($: any): Promise<string> {
  return `${(await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT}/.claude-plugin/plugin.json`
}

async function versionAt($: any, path: string): Promise<string> {
  const version = (await readJson($, path))?.version
  if (typeof version !== 'string' || !MOD_VERSION.test(version)) throw new Error(`${path} : version illisible`)
  return version
}

// La version que cette session a chargée.
export async function loadedMod($: any): Promise<string> {
  if (loaded === undefined) loaded = await versionAt($, await pluginJson($))
  return loaded
}

// La version sur le disque de la machine, et depuis quand.
export async function diskMod($: any): Promise<{ version: string; mtimeMs: number }> {
  const path = await pluginJson($)
  const version = await versionAt($, path)
  const { mtimeMs } = await $.fs.stat(path)
  return { version, mtimeMs }
}

// a plus récente que b (versions x.y.z ; b absente : un mod plus ancien, qui ne la publie pas).
export function isNewer(a: string, b: unknown) {
  if (typeof b !== 'string') return true
  const [x, y] = [a.split('.').map(Number), b.split('.').map(Number)]
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0)
  return false
}

// À partir de la 0.83.0, le mod s'appelle « yah » et se tire dans un autre dossier : celui-ci ne la
// reçoit jamais. Une version publiée à partir de celle-là n'est donc jamais à tirer ici.
const RENAMED_AT = '0.83.0'
export function isUnderThisName(version: string) {
  return isNewer(RENAMED_AT, version)
}

// L'alerte de la ligne sous l'invite, pour la personne (jamais dans le contexte de la session), comme
// celle de Claude Code quand il faut le mettre à jour ; undefined : à jour. Revue au plus une fois par
// minute. published : la plus haute version tirée sur une autre machine.
const CHECK_MS = 60_000
let checked: { at: number; text: string | undefined } | undefined

export async function modStatus($: any, published: () => Promise<{ version: string; machine: string } | undefined>): Promise<string | undefined> {
  const now = await $.clock.now()
  if (checked && now - checked.at < CHECK_MS) return checked.text
  const [here, disk, other] = [await loadedMod($), await diskMod($), await published()]
  let text: string | undefined
  if (other && isNewer(other.version, disk.version)) {
    text = `mod collab ${disk.version} ici, ${other.version} sur ${other.machine} : à tirer`
  } else if (isNewer(disk.version, here) && !S.busy && now - disk.mtimeMs >= RELOAD_MS) {
    // Au travail, la session recharge à la fin de son tour ; libre et 2 min après, elle ne le fera plus seule.
    text = `mod collab ${here} dans cette session, ${disk.version} tirée : redémarrer la session`
  }
  checked = { at: now, text }
  return text
}
