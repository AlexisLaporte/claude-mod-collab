import { groupOfRole, isManagerOf, loadGroups } from './groups'
import { TRANSVERSE, actorRows, addressOf, adoptedGroups, originOf, renamer, textOf, textsStamp } from './store'
import type { ActorRow, Text } from './store'
import { S } from './state'
import type { Entry, Fiche, Role } from './state'
import { key } from './util'

// ---------- Fiches des rôles ----------
// Les rôles que yah tient (store.ts), actifs ou archivés, avec leur fiche, pour les groupes adoptés
// ici et les rôles transverses. Le groupe d'un rôle est celui que yah lui donne (« _ » : transverse).

function roleOf(actor: ActorRow, groups: Awaited<ReturnType<typeof loadGroups>>): Role {
  const group = actor.group ?? ''
  const name = actor.name.normalize('NFC')
  const own = groups.find(one => one.name === group)
  const isInTree = !!own?.members.some(member => key(member) === key(name))
  return { name, group, path: addressOf(actor.group ?? TRANSVERSE, 'role', name), formerNames: actor.formerNames ?? [], isManager: isManagerOf(own, name), ...(group && !isInTree ? { isOutOfTree: true } : {}) }
}

// Les rôles qui ont une fiche, actifs ou archivés (isArchived), par nom ; relus quand le cache change.
let rolesCache = { stamp: '', list: [] as Role[], archived: [] as Role[], cards: new Map<string, Text>() }

async function refreshRoles($: any) {
  const stamp = await textsStamp($)
  if (stamp === rolesCache.stamp) return rolesCache
  const groups = await loadGroups($)
  const adopted = new Set(await adoptedGroups($))
  const shown: [ActorRow, Text][] = []
  for (const actor of await actorRows($)) {
    if (actor.group !== null && !adopted.has(actor.group)) continue
    const card = await textOf($, 'card', actor.name)
    if (card) shown.push([actor, card])
  }
  const byName = (list: [ActorRow, Text][]) => list.map(([actor]) => roleOf(actor, groups)).sort((a, b) => a.name.localeCompare(b.name, 'fr'))
  rolesCache = {
    stamp,
    list: byName(shown.filter(([actor]) => actor.status === 'active')),
    archived: byName(shown.filter(([actor]) => actor.status === 'archived')),
    cards: new Map(shown.map(([actor, card]) => [addressOf(actor.group ?? TRANSVERSE, 'role', actor.name.normalize('NFC')), card])),
  }
  return rolesCache
}

export async function roles($: any): Promise<Role[]> {
  return (await refreshRoles($)).list
}

// La fiche d'un rôle, par son adresse.
export async function roleDoc($: any, role: Role): Promise<Text | undefined> {
  return (await refreshRoles($)).cards.get(role.path)
}

// Un rôle transverse (sa fiche est dans le groupe « _ » de yah) : la session n'a pas de groupe.
export function isTransverse(): boolean {
  return !!S.fiche && !S.fiche.group
}

// Le groupe dont /role montre les fiches : celui de la session, sinon celui du
// dossier, si des rôles en sont ; undefined sinon (tout est montré).
export function focusGroup(all: Role[]): string | undefined {
  if (isTransverse()) return undefined
  for (const wanted of [S.group, S.dirGroup]) {
    const found = wanted && all.find(one => one.group && key(one.group) === key(wanted))
    if (found) return found.group
  }
  return undefined
}

// Les fiches du groupe et les transverses ; toutes sans groupe.
export function rolesOf(all: Role[], focus: string | undefined): Role[] {
  return focus ? all.filter(one => !one.group || one.group === focus) : all
}

// Un rôle par son nom, actuel ou ancien ; yah ne tient qu'une fiche par nom, tous groupes confondus.
export async function findRole($: any, name: string | undefined): Promise<Role | undefined> {
  if (!name) return undefined
  const wanted = key((await renamer($))(name))
  return (await roles($)).find(one => key(one.name) === wanted)
}

export async function readFiche($: any, name: string | undefined): Promise<Fiche | null> {
  const role = await findRole($, name)
  const doc = role && (await roleDoc($, role))
  if (!role || !doc) return null
  // Le brief du groupe peut encore nommer sa section d'un ancien nom du rôle.
  const sections = (await groupOfRole($, role.name))?.extra
  const extra = [role.name, ...role.formerNames].map(one => sections?.get(key(one))).find(Boolean) ?? ''
  return { ...role, text: doc.body, version: doc.version, extra, origin: originOf(doc) }
}

// ---------- Rôles archivés ----------
// Un rôle archivé garde sa fiche dans yah, mais il sort des rôles, de l'annuaire et de la recherche,
// sur toutes les machines, et sa session ne s'ouvre plus, ne se réveille plus, ne reçoit plus de messages.

export async function archivedRoles($: any): Promise<Role[]> {
  const { list, archived } = await refreshRoles($)
  return archived.filter(one => !list.some(live => key(live.name) === key(one.name)))
}

export async function archivedNamed($: any, name: string | undefined): Promise<Role | undefined> {
  if (!name) return undefined
  const wanted = key((await renamer($))(name))
  return (await archivedRoles($)).find(one => key(one.name) === wanted)
}

// Une session dont le rôle est archivé.
export async function archivedOf($: any, entry: Entry): Promise<Role | undefined> {
  return archivedNamed($, entry.role)
}

// Le nom complet d'un rôle : le titre « # … » de sa fiche, sinon son identifiant.
export function titleOf(fiche: Fiche): string {
  return /^#\s+(.+?)\s*$/.exec(fiche.text.split('\n')[0] ?? '')?.[1] ?? fiche.name
}

export function roleLabel(role: Role) {
  if (!role.group) return `${role.name} (transverse)`
  return `${role.name} (${role.isManager ? 'manager du ' : ''}groupe ${role.group})`
}
