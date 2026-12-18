import { G, S } from './state'
import type { Group } from './state'
import { findUp, isFiche, key, readJson } from './util'

// ---------- Groupes ----------
// Un groupe est un fichier « <groupe>.md » du dossier des groupes (SESSION_GROUPS_DIR,
// sinon ~/.claude/groups), propre au poste :
// - « Fiches : » les dossiers des fiches de ses rôles, séparés par des virgules
//   (une nouvelle fiche va dans le premier) ;
// - l'arbre, une liste à puces indentée : chaque rôle sous son superviseur ; une
//   racine suivie de « (groupe X) » est un superviseur membre d'un autre groupe ;
//   un rôle suivi de « (manager) » est manager du groupe : il tient son chantier
//   (chantier.ts) et lit les tâches de ceux qui sont sous lui dans l'arbre ;
// - sous un titre « ## <rôle> », ce que le poste ajoute à la fiche de ce rôle ;
// - le reste du texte avant ces titres (hors titre « # » du fichier) : la
//   description du groupe, donnée à toutes ses sessions en tête de l'annuaire.

export const DIR_CONFIG = '.claude/session.json'

// Les marques en fin de ligne de l'arbre, dans n'importe quel ordre : « (groupe X) », « (manager) ».
// « nom » → nom, sans expression régulière.
function unquote(text: string) {
  let out = text.trim()
  if (out.startsWith('«')) out = out.slice(1).trimStart()
  if (out.endsWith('»')) out = out.slice(0, -1).trimEnd()
  return out
}

// Sans \s* en tête ni deux quantificateurs qui se chevauchent : rien qui recule en temps
// quadratique sur une longue suite d'espaces (texte injecté, lu à chaque tour). Appliqué à un texte rogné.
const MARK = /\((manager|groupe\b[^)]*)\)$/i

export function parseGroup(name: string, path: string, text: string): Group {
  const group: Group = { name, path, about: '', folders: [], members: [], parent: new Map(), extra: new Map(), managers: new Set() }
  const about: string[] = []
  const stack: { indent: number; name: string }[] = []
  let section: string | undefined
  const sections = new Map<string, string[]>()
  for (const raw of text.split('\n')) {
    const heading = /^##\s/.test(raw) ? [raw, raw.slice(2).trim()] : null
    if (heading) {
      section = unquote(heading[1]!)
      sections.set(key(section), [])
      continue
    }
    if (section !== undefined) {
      sections.get(key(section))!.push(raw)
      continue
    }
    const folders = /^\s*Fiches\s*:\s*(.+)$/.exec(raw)
    if (folders) {
      group.folders = folders[1]!.split(',').map(one => one.trim().replace(/^~(?=\/)/, S.home)).filter(Boolean)
      continue
    }
    const node = /^(\s*)[-*]\s+(.+?)\s*$/.exec(raw)
    if (!node) {
      if (!/^#\s/.test(raw)) about.push(raw)
      continue
    }
    const indent = node[1]!.replace(/\t/g, '  ').length
    let body = node[2]!.split(' — ')[0]!.trim()
    let outside = false
    let isManager = false
    for (let mark = MARK.exec(body); mark; mark = MARK.exec(body)) {
      if (key(mark[1]!) === 'manager') isManager = true
      else outside = true
      body = body.slice(0, mark.index).trimEnd()
    }
    const role = unquote(body).normalize('NFC')
    if (isManager) group.managers.add(key(role))
    while (stack.length && stack.at(-1)!.indent >= indent) stack.pop()
    const boss = stack.at(-1)
    if (outside && boss) throw new Error(`${path} : « ${role} (groupe …) » doit être une racine de l'arbre.`)
    if (!outside) {
      if (group.members.some(one => key(one) === key(role))) throw new Error(`${path} : « ${role} » figure deux fois dans l'arbre.`)
      group.members.push(role)
      if (boss) group.parent.set(key(role), boss.name)
    }
    stack.push({ indent, name: role })
  }
  group.about = about.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  for (const [role, lines] of sections) {
    const extra = lines.join('\n').trim()
    if (extra) group.extra.set(role, extra)
  }
  return group
}

// Les groupes du poste, relus quand un fichier change. Un fichier fautif est
// écarté et signalé (son erreur dit quoi corriger), jamais lu à moitié.
export async function loadGroups($: any): Promise<Group[]> {
  if (!G.groupsDir || !(await $.fs.exists(G.groupsDir))) return []
  const files: { name: string; path: string; mtimeMs: number }[] = []
  for (const one of await $.fs.list(G.groupsDir)) {
    if (!(await isFiche($, G.groupsDir, one))) continue
    const path = `${G.groupsDir}/${one.name}`
    files.push({ name: one.name.slice(0, -3).normalize('NFC'), path, mtimeMs: (await $.fs.stat(path)).mtimeMs })
  }
  const signature = files.map(one => `${one.path}:${one.mtimeMs}`).join('|')
  if (signature === G.groupCache.signature) return G.groupCache.groups
  const groups: Group[] = []
  const errors: string[] = []
  for (const one of files) {
    try {
      groups.push(parseGroup(one.name, one.path, await $.fs.read(one.path)))
    } catch (err: any) {
      errors.push(err?.message ?? String(err))
    }
  }
  const owner = new Map<string, string>()
  for (const group of groups) {
    for (const role of group.members) {
      const other = owner.get(key(role))
      if (other) errors.push(`« ${role} » est dans deux groupes, « ${other} » et « ${group.name} » : il reste dans « ${other} ».`)
      else owner.set(key(role), group.name)
    }
  }
  if (errors.length) $.ui.toast(`session, groupes : ${errors.join(' ; ')}`)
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
