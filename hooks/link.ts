import { S } from './state'

// ---------- Adresse de la session dans Claude ----------
// L'identifiant que Claude Code donne à la session pour le pilotage à distance, lu dans son fichier de
// processus (<dossier de configuration>/sessions/<pid>.json, champ bridgeSessionId), que Claude Code
// tient à jour : il apparaît quand le pilotage s'active, même en cours de session, et change avec le
// processus à une reprise. La variable CLAUDE_CODE_BRIDGE_SESSION_ID n'est pas lue : posée en cours de
// route, elle n'est pas dans l'environnement de départ du processus. Publiée dans yah (link), d'où la
// personne ouvre la session dans Claude.

export const LINK = /^https:\/\/claude\.ai\/code\/session_[A-Za-z0-9]{1,64}$/

let seen = ''

// À chaque battement : relu seulement quand le fichier a changé ; absent, illisible ou d'une autre forme,
// la session n'a pas d'adresse.
export async function refreshLink($: any) {
  if (!S.configDir || !S.pid) return
  const path = `${S.configDir}/sessions/${S.pid}.json`
  const stat = await $.fs.stat(path).catch(() => undefined)
  const mark = stat ? `${path}:${stat.mtimeMs}:${stat.size}` : ''
  if (mark === seen) return
  seen = mark
  S.link = mark ? linkOf(await $.fs.read(path).catch(() => '')) : undefined
}

export function linkOf(text: string): string | undefined {
  let id: unknown
  try {
    id = JSON.parse(text)?.bridgeSessionId
  } catch {
    return undefined
  }
  const link = `https://claude.ai/code/${String(id)}`
  return typeof id === 'string' && LINK.test(link) ? link : undefined
}
