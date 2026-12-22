import { actorRows, shownGroups, textOf, textsStamp } from './store'
import type { ActorRow } from './store'
import { G, S } from './state'
import type { Group } from './state'
import { findUp, key, readJson } from './util'

// ---------- Groupes ----------
// Un groupe, pour un groupe que cette machine a adopté et que yah tient actif (store.ts) :
// - son arbre, tiré des rôles actifs de yah : chaque rôle sous son manager ; un manager d'un autre
//   groupe (ou transverse) est une racine de l'arbre. Est manager du groupe un de ses rôles qui a des
//   rôles actifs sous lui ou qui n'a pas de manager, ou un rôle d'ailleurs qui a un des siens sous lui :
//   il tient son en cours (chantier.ts) et lit les tâches de ceux qui sont sous lui ;
// - son brief : le texte avant son premier titre « ## » (hors titre « # »), donné à toutes ses
//   sessions en tête de l'annuaire ; sous un titre « ## <rôle> », ce que le groupe ajoute à la fiche
//   de ce rôle.
// L'ordre est celui que yah donnait à l'arbre de la description, jusqu'à la 0.81.0 : à chaque niveau,
// l'ordre alphabétique des noms, puis les managers d'ailleurs, chacun avec les siens ; les textes
// injectés n'en changent pas.

export const DIR_CONFIG = '.claude/session.json'

// « nom » → nom, sans expression régulière.
function unquote(text: string) {
  let out = text.trim()
  if (out.startsWith('«')) out = out.slice(1).trimStart()
  if (out.endsWith('»')) out = out.slice(0, -1).trimEnd()
  return out
}

// Le premier titre « ## » du brief, comme yah le cherchait : du texte après le titre.
const HEADING = /^##[ \t]+\S/
// Une puce au-dessus de ce titre devient « • » : comme dans la description que yah composait.
const BULLET = /^(\s*)[-*](?=\s+\S)/

// Le texte du groupe (about) et ce qu'il ajoute à la fiche de chaque rôle (extra, par clé du rôle).
export function briefParts(brief: string | undefined): { about: string; extra: Map<string, string> } {
  const lines = (brief ?? '').replace(/^\n+|\n+$/g, '').split('\n')
  const end = lines.findIndex(raw => HEADING.test(raw))
  const head = end < 0 ? lines : lines.slice(0, end)
  const about = head.map(raw => raw.replace(BULLET, '$1•')).filter(raw => !/^#\s/.test(raw))
  const sections = new Map<string, string[]>()
  let section: string[] | undefined
  for (const raw of end < 0 ? [] : lines.slice(end)) {
    if (/^##\s/.test(raw)) {
      section = []
      sections.set(key(unquote(raw.slice(2).trim())), section)
    } else section?.push(raw)
  }
  const extra = new Map<string, string>()
  for (const [role, body] of sections) {
    const text = body.join('\n').trim()
    if (text) extra.set(role, text)
  }
  return { about: about.join('\n').replace(/\n{3,}/g, '\n\n').trim(), extra }
}

const byKey = (a: ActorRow, b: ActorRow) => (key(a.name) < key(b.name) ? -1 : key(a.name) > key(b.name) ? 1 : 0)

// L'arbre d'un groupe : ses rôles actifs dans l'ordre de l'arbre, le manager de chacun, ses managers.
function treeOf(group: string, actors: ActorRow[]): Pick<Group, 'members' | 'parent' | 'managers'> {
  const tree: Pick<Group, 'members' | 'parent' | 'managers'> = { members: [], parent: new Map(), managers: new Set() }
  const active = actors.filter(one => one.status === 'active')
  const inside = active.filter(one => one.group === group).sort(byKey)
  const hang = (boss: ActorRow | undefined) => {
    for (const one of inside) {
      if ((one.manager === null ? undefined : key(one.manager)) !== (boss && key(boss.name))) continue
      const name = one.name.normalize('NFC')
      tree.members.push(name)
      if (boss) tree.parent.set(key(name), boss.name.normalize('NFC'))
      if (one.manages) tree.managers.add(key(name))
      hang(one)
    }
  }
  hang(undefined)
  const outside = [...new Set(inside.map(one => one.manager).filter((one): one is string => one !== null).map(key))]
    .filter(boss => !inside.some(one => key(one.name) === boss)).sort()
  for (const boss of outside) {
    const row = active.find(one => key(one.name) === boss)
    if (!row) throw new Error(`le groupe « ${group} » a des rôles sous « ${boss} », que yah ne tient pas pour actif`)
    tree.managers.add(key(row.name.normalize('NFC')))
    hang(row)
  }
  return tree
}

// Les groupes lus ici, relus quand le cache change. Un arbre fautif est écarté et signalé, jamais lu à moitié.
export async function loadGroups($: any): Promise<Group[]> {
  const signature = await textsStamp($)
  if (signature === G.groupCache.signature) return G.groupCache.groups
  const groups: Group[] = []
  const errors: string[] = []
  const actors = await actorRows($)
  for (const name of await shownGroups($)) {
    try {
      groups.push({ name, path: `yah://${name}/brief`, ...briefParts((await textOf($, 'brief', name))?.body), ...treeOf(name, actors) })
    } catch (err: any) {
      errors.push(err?.message ?? String(err))
    }
  }
  if (errors.length) $.ui.toast(`collab, groupes : ${errors.join(' ; ')}`)
  G.groupCache = { signature, groups }
  return groups
}

// Le groupe qui nomme ce rôle (le premier, si deux le nomment).
export async function groupOfRole($: any, name: string): Promise<Group | undefined> {
  return (await loadGroups($)).find(one => one.members.some(member => key(member) === key(name)))
}

// Le superviseur d'un rôle : son parent dans l'arbre de son groupe.
export async function supervisorOf($: any, name: string | undefined): Promise<string | undefined> {
  if (!name) return undefined
  return (await groupOfRole($, name))?.parent.get(key(name))
}

// Ce rôle est-il manager du groupe (« (manager) » dans son arbre) ?
export function isManagerOf(group: Group | undefined, role: string | undefined): boolean {
  return !!group && !!role && group.managers.has(key(role))
}

// Les rôles sous celui-ci dans l'arbre du groupe, directs ou non, dans l'ordre de l'arbre.
export function descendantsOf(group: Group, role: string): string[] {
  const isUnder = (one: string) => {
    // seen : un arbre fautif (« - a (groupe X) » puis « - a » dessous) ne fait pas tourner en rond.
    const seen = new Set<string>([key(one)])
    for (let boss = group.parent.get(key(one)); boss && !seen.has(key(boss)); boss = group.parent.get(key(boss))) {
      if (key(boss) === key(role)) return true
      seen.add(key(boss))
    }
    return false
  }
  return group.members.filter(isUnder)
}

// Le groupe fixé par le dossier : « groupe » du premier .claude/session.json en remontant.
export async function findDirGroup($: any, from: string = S.cwd): Promise<string | undefined> {
  const path = await findUp($, DIR_CONFIG, from)
  if (!path) return undefined
  const group = (await readJson($, path))?.group
  if (typeof group !== 'string' || !group.trim()) {
    $.ui.toast(`session : ${path} illisible, il faut { "group": "<nom>" }`)
    return undefined
  }
  return group.trim()
}
