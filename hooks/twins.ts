import { entries, isAlive, who } from './registry'
import { S } from './state'
import type { Entry } from './state'
import { key } from './util'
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

// « nom » sur machine, pour la dire à la personne.
export function twinLabel(twin: Entry) {
  return `« ${who(twin)} »${twin.machine ? ` sur ${twin.machine}` : ''}`
}
