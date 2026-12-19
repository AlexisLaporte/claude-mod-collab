import { groupOfRole, isManagerOf, loadGroups } from './groups'
import { TRANSVERSE, addressOf, originOf, shownDocs, textsStamp } from './store'
import type { Doc } from './store'
import { S } from './state'
import type { Entry, Fiche, Role } from './state'
import { key } from './util'

// ---------- Fiches des rôles ----------
// Les fiches que yah tient (store.ts), actives ou archivées, pour les groupes adoptés ici et les
// rôles transverses. Le groupe d'un rôle est celui où yah tient sa fiche (« _ » : transverse).

function roleOf(doc: Doc, groups: Awaited<ReturnType<typeof loadGroups>>): Role {
  const group = doc.group === TRANSVERSE ? '' : doc.group
  const own = groups.find(one => one.name === group)
  const isInTree = !!own?.members.some(member => key(member) === key(doc.name))
  return { name: doc.name, group, path: addressOf(doc.group, 'role', doc.name), isManager: isManagerOf(own, doc.name), ...(group && !isInTree ? { isOutOfTree: true } : {}) }
}

// Les fiches, vivantes (isArchived : supprimées dans yah, c'est-à-dire archivées), par nom ; relues
// quand le cache change.
let rolesCache = { stamp: '', list: [] as Role[], archived: [] as Role[], docs: new Map<string, Doc>() }

async function refreshRoles($: any) {
  const stamp = await textsStamp($)
  if (stamp === rolesCache.stamp) return rolesCache
  const groups = await loadGroups($)
  const docs = (await shownDocs($)).filter(doc => doc.kind === 'role')
  const byName = (list: Doc[]) => list.map(doc => roleOf(doc, groups)).sort((a, b) => a.name.localeCompare(b.name, 'fr'))
  rolesCache = {
    stamp,
    list: byName(docs.filter(doc => !doc.deleted)),
    archived: byName(docs.filter(doc => doc.deleted)),
    docs: new Map(docs.map(doc => [addressOf(doc.group, 'role', doc.name), doc])),
  }
  return rolesCache
}

export async function roles($: any): Promise<Role[]> {
  return (await refreshRoles($)).list
}

// Le document de yah d'une fiche, par son adresse.
export async function roleDoc($: any, role: Role): Promise<Doc | undefined> {
  return (await refreshRoles($)).docs.get(role.path)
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

// Un rôle par son nom ; yah ne tient qu'une fiche par nom, tous groupes confondus.
export async function findRole($: any, name: string | undefined): Promise<Role | undefined> {
  if (!name) return undefined
  return (await roles($)).find(one => key(one.name) === key(name))
}

export async function readFiche($: any, name: string | undefined): Promise<Fiche | null> {
  const role = await findRole($, name)
  const doc = role && (await roleDoc($, role))
  if (!role || !doc) return null
  const extra = (await groupOfRole($, role.name))?.extra.get(key(role.name)) ?? ''
  return { ...role, text: doc.body, version: doc.version, extra, origin: originOf(doc) }
}

// ---------- Rôles archivés ----------
// Archiver un rôle supprime sa fiche dans yah (son historique la garde) : il sort des rôles, de
// l'annuaire et de la recherche, sur toutes les machines, et sa session ne s'ouvre plus, ne se
// réveille plus, ne reçoit plus de messages.

export async function archivedRoles($: any): Promise<Role[]> {
  const { list, archived } = await refreshRoles($)
  return archived.filter(one => !list.some(live => key(live.name) === key(one.name)))
}

export async function archivedNamed($: any, name: string | undefined): Promise<Role | undefined> {
  if (!name) return undefined
  return (await archivedRoles($)).find(one => key(one.name) === key(name))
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
  return `${role.name} (${role.isManager ? 'manager du ' : ''}groupe ${role.group}${role.isOutOfTree ? ', absent de son arbre' : ''})`
}
