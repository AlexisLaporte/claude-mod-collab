import { entries, inboxDir, isAlive, isWaiting, who } from './registry'
import { S } from './state'
import type { Entry } from './state'
import { key, since } from './util'
import { yahRemoteEntries } from './yah'

// ---------- Rôle tenu deux fois ----------
// Une autre session ouverte qui tient le même rôle, sur cette machine ou sur une autre (la liste
// des sessions des autres machines que yah donne, relevée toutes les 30 s, ou relue à l'instant pour
// une prise de rôle) : les messages adressés à ce rôle risquent alors d'arriver à l'une ou l'autre.

// Le registre tel qu'il était il y a moins de TWIN_CACHE_MS : la ligne sous l'invite
// cherche un doublon de rôle à chaque battement, sans relire tout le registre.
const TWIN_CACHE_MS = 15000
let cached = { at: 0, list: [] as Entry[] }

export async function twinOf($: any, role: string, isFresh = false): Promise<Entry | undefined> {
  const now = await $.clock.now()
  if (isFresh || now - cached.at > TWIN_CACHE_MS) cached = { at: now, list: [...(await entries($)), ...(await yahRemoteEntries($, isFresh))] }
  return cached.list.find(one => one.sid !== S.sid && isAlive(one, now) && one.role && key(one.role) === key(role))
}

// La session qui tient déjà le rôle, dite à la personne : où elle tourne et dans quel état (son nom
// seulement s'il n'est pas le rôle lui-même).
export function twinPlace(twin: Entry, now: number) {
  const name = twin.name && key(twin.name) !== key(twin.role ?? '') ? ` « ${twin.name} »` : ''
  const state = twin.busy ? 'au travail'
    : isWaiting(twin, now) ? (twin.waiting === 'question' ? 'qui te pose une question' : 'qui attend ta réponse') : 'au repos'
  const typed = twin.typedAt ? `, ta dernière frappe ${since(twin.typedAt, now).replace(/^depuis /, 'il y a ')}` : ''
  return `une autre session${name} sur ${twin.machine ?? S.machine} (${twin.sid.slice(0, 8)}, ${state}${typed})`
}

// Pourquoi la session qui tient le rôle ne peut pas être arrêtée d'ici, avec les refus de « sessions stop » ;
// undefined : elle peut l'être.
export async function stopBlocker($: any, twin: Entry, now: number): Promise<string | undefined> {
  if (twin.machine) return `Elle tourne sur ${twin.machine} : pour reprendre le rôle ici, ferme-la d'abord là-bas.`
  if (twin.busy) return 'Elle travaille : elle ne peut pas être arrêtée maintenant.'
  if (twin.waiting === 'question' && isWaiting(twin, now)) return 'Elle te pose une question : elle ne peut pas être arrêtée maintenant.'
  const box = await $.fs.list(inboxDir(twin.sid)).catch(() => [])
  if (box.length) return 'Elle a du courrier non lu : elle ne peut pas être arrêtée maintenant.'
  return undefined
}

// Arrête proprement la session qui tient le rôle, par « sessions stop » (mêmes refus) ; sa conversation
// reste à rouvrir.
export async function stopTwin($: any, twin: Entry) {
  const root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT
  const out = await $.process.run([`${root}/bin/sessions`, 'stop', twin.sid], { timeoutMs: 60_000 })
  if (out.exitCode !== 0) throw new Error(`l'autre session n'est pas arrêtée (${(out.stderr || out.stdout).trim()}) : rien n'est changé`)
}

// « nom » sur machine, pour la dire à la personne.
export function twinLabel(twin: Entry) {
  return `« ${who(twin)} »${twin.machine ? ` sur ${twin.machine}` : ''}`
}
