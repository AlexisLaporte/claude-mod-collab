import { groupOfRole, isManagerOf, loadGroups } from './groups'
import { originOf } from './origin'
import { G, S } from './state'
import type { Entry, Fiche, Role } from './state'
import { findUp, isFiche, key, kindOf } from './util'

// ---------- Fiches des rôles ----------
// Trouver et lire les fiches, actives ou archivées.

// Le dossier des fiches : le premier « .claude/roles » en remontant ; '' sinon.
export async function findRolesDir($: any): Promise<string> {
  return findUp($, '.claude/roles')
}

// Tous les « .claude/roles » en remontant depuis le dossier de la session, le plus proche d'abord.
async function rolesDirsUp($: any): Promise<string[]> {
  const found: string[] = []
  let from = S.cwd
  while (from) {
    const here = await findUp($, '.claude/roles', from)
    if (!here) break
    found.push(here)
    const parent = here.replace(/\/\.claude\/roles$/, '').replace(/\/[^/]*$/, '')
    if (!parent || parent === from) break
    from = parent
  }
  return found
}

// Le dossier racine des fiches : le plus haut « .claude/roles » au-dessus du dossier de la session,
// celui des fiches transverses ; '' sans lui.
export async function rootRolesDir($: any): Promise<string> {
  return (await rolesDirsUp($)).at(-1) ?? ''
}

// Les dossiers de fiches : ceux des groupes, puis ceux trouvés en remontant ;
// à nom égal, la première fiche trouvée l'emporte.
async function cardFolders($: any): Promise<string[]> {
  const groups = await loadGroups($)
  return [...new Set([...groups.flatMap(one => one.folders), ...(await rolesDirsUp($))])]
}

function isGroupDir(one: any) {
  return !one.name.startsWith('_') && !one.name.startsWith('.')
}

// Les dossiers où chercher des fiches : chaque dossier de fiches et ses
// sous-dossiers (un rangement, sans effet sur le groupe). « _… » n'en est pas.
async function cardDirs($: any, withArchive: boolean): Promise<string[]> {
  const dirs: string[] = []
  for (const folder of await cardFolders($)) {
    if (!(await $.fs.exists(folder))) continue
    const inside = [folder]
    for (const one of await $.fs.list(folder)) {
      if (isGroupDir(one) && (await kindOf($, folder, one)) === 'dir') inside.push(`${folder}/${one.name}`)
    }
    for (const dir of inside) {
      if (!withArchive) dirs.push(dir)
      else if (await $.fs.exists(`${dir}/${ARCHIVE_DIR}`)) dirs.push(`${dir}/${ARCHIVE_DIR}`)
    }
  }
  return dirs
}

async function cardsIn($: any, dirs: string[]): Promise<Role[]> {
  const groups = await loadGroups($)
  const found = new Map<string, Role>()
  for (const dir of dirs) {
    for (const one of await $.fs.list(dir)) {
      if (!(await isFiche($, dir, one))) continue
      const name = one.name.slice(0, -3).normalize('NFC')
      if (found.has(key(name))) continue
      const group = groups.find(g => g.members.some(member => key(member) === key(name)))
      const home = group ? undefined : groups.find(g => g.folders.some(folder => folder.replace(/\/+$/, '') === dir.replace(/\/+$/, '')))
      found.set(key(name), { name, group: group?.name ?? '', path: `${dir}/${one.name}`, isManager: isManagerOf(group, name),
        ...(home ? { strayOf: { group: home.name, path: home.path } } : {}) })
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name, 'fr'))
}

// Les fiches des rôles ; leur groupe vient des fichiers de groupe. Relues au plus tous
// les ROLES_CACHE_MS (une centaine de fichiers dans une dizaine de dossiers) ; isFresh force.
const ROLES_CACHE_MS = 30000
// La liste dépend des dossiers lus : connus plus tard au démarrage, ils la renouvellent.
let rolesCache = { at: 0, dirs: '', list: [] as Role[] }

export async function roles($: any, isFresh = false): Promise<Role[]> {
  const now = await $.clock.now()
  const dirs = `${S.rolesDir}|${G.groupsDir}`
  if (!isFresh && dirs === rolesCache.dirs && now - rolesCache.at < ROLES_CACHE_MS) return rolesCache.list
  rolesCache = { at: now, dirs, list: await cardsIn($, await cardDirs($, false)) }
  return rolesCache.list
}

// Un rôle transverse (sa fiche n'est dans aucun arbre de groupe) : la session n'a pas de groupe.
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

// Un rôle par son nom, dans tous les groupes ; à nom égal, celui du groupe, puis le transverse.
export async function findRole($: any, name: string | undefined, isFresh = false): Promise<Role | undefined> {
  if (!name) return undefined
  const all = await roles($, isFresh)
  const focus = focusGroup(all)
  const same = all.filter(one => key(one.name) === key(name))
  return same.find(one => focus && one.group === focus) ?? same.find(one => !one.group) ?? same[0]
}

export async function readFiche($: any, name: string | undefined): Promise<Fiche | null> {
  const role = await findRole($, name)
  if (!role) return null
  const { mtimeMs } = await $.fs.stat(role.path)
  const extra = (await groupOfRole($, role.name))?.extra.get(key(role.name)) ?? ''
  const text: string = await $.fs.read(role.path)
  return { ...role, text, mtimeMs, extra, origin: await originOf($, role.path, text) }
}

// ---------- Rôles archivés ----------
// Une fiche archivée vit dans un dossier « _archive », à côté de là où elle
// était : hors des rôles, de l'annuaire et de la recherche,
// et sa session ne s'ouvre plus, ne se réveille plus, ne reçoit plus de messages.

export const ARCHIVE_DIR = '_archive'

export async function archivedRoles($: any): Promise<Role[]> {
  return cardsIn($, await cardDirs($, true))
}

export async function archivedNamed($: any, name: string | undefined): Promise<Role | undefined> {
  if (!name) return undefined
  return (await archivedRoles($)).find(one => key(one.name) === key(name))
}

// Une session dont le rôle est archivé.
export async function archivedOf($: any, entry: Entry): Promise<Role | undefined> {
  return archivedNamed($, entry.role)
}

// Le nom complet d'un rôle : le titre « # … » de sa fiche, sinon son identifiant (le nom du fichier).
export function titleOf(fiche: Fiche): string {
  return /^#\s+(.+?)\s*$/.exec(fiche.text.split('\n')[0] ?? '')?.[1] ?? fiche.name
}

export function roleLabel(role: Role) {
  if (role.strayOf) return `${role.name} (hors de l'arbre du groupe ${role.strayOf.group}, où est sa fiche : transverse)`
  return role.group ? `${role.name} (${role.isManager ? 'manager du ' : ''}groupe ${role.group})` : `${role.name} (transverse)`
}
