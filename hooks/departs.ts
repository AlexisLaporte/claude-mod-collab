import { S } from './state'
import { renamer } from './store'
import { key, readJson, writeAtomic } from './util'
import { logOnce, yahDepartures } from './yah'

// ---------- Un rôle quitté ----------
// Une session qui prend un autre rôle quitte le sien : aucune conversation plus ancienne que ce départ ne doit
// se rouvrir pour lui, sur aucune machine. yah constate le départ à la publication des sessions et le rend avec
// elles (GET /sessions, departures). Le poste où il a lieu le note aussitôt, un fichier par rôle : il n'attend
// pas la réponse de yah pour s'y tenir. Rien à lever : une session qui reprend le rôle ensuite est plus récente.

export type Departure = { role: string; at: number; sid: string; machine?: string }

function departuresDir() {
  return `${S.base}/departs`
}

// Ce qui a déjà été dit au journal (rôle → l'heure du départ), pour toutes les sessions du poste.
function saidPath() {
  return `${S.base}/yah/departs-dits.json`
}

export async function noteDeparture($: any, role: string) {
  const left: Departure = { role, at: await $.clock.now(), sid: S.sid }
  await writeAtomic($, `${departuresDir()}/${encodeURIComponent(key(role))}.json`, JSON.stringify(left))
}

async function notedHere($: any): Promise<Departure[]> {
  if (!(await $.fs.exists(departuresDir()))) return []
  const found: Departure[] = []
  for (const one of await $.fs.list(departuresDir())) {
    if (one.kind !== 'file' || !one.name.endsWith('.json')) continue
    const left = await readJson($, `${departuresDir()}/${one.name}`)
    if (typeof left?.role === 'string' && typeof left.at === 'number') found.push(left)
  }
  return found
}

// Le dernier départ de chaque rôle, par clé de son nom actuel. yah date un départ de la publication qui le
// montre : pour celui que ce poste a noté lui-même, l'heure du poste est la bonne.
export async function lastDepartures($: any): Promise<Map<string, Departure>> {
  const current = await renamer($)
  const here = await notedHere($)
  const isNoted = (one: Departure) => one.machine === S.machine && here.some(own => own.sid === one.sid && key(current(own.role)) === key(current(one.role)))
  const last = new Map<string, Departure>()
  for (const one of [...here, ...(await yahDepartures($)).filter(one => !isNoted(one))]) {
    const role = key(current(one.role))
    if (one.at > (last.get(role)?.at ?? 0)) last.set(role, one)
  }
  return last
}

// Un réveil retenu se dit une fois par départ (le verrou du réveil est tenu : une seule session écrit).
export async function tellKeptClosed($: any, role: string, left: Departure) {
  const said: Record<string, number> = (await readJson($, saidPath())) ?? {}
  if (said[key(role)] === left.at) return
  await writeAtomic($, saidPath(), JSON.stringify({ ...said, [key(role)]: left.at }))
  const when = new Date(left.at).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
  await logOnce($, `réveil : « ${role} » n'est pas rouvert, sa session (${left.sid.slice(0, 8)}${left.machine ? `, ${left.machine}` : ''}) l'a quitté pour un autre rôle le ${when}, et aucune ne l'a repris depuis`)
}
