import { isManagerOf, loadGroups } from './groups'
import { originOf, originStamp } from './origin'
import { G, S, WRITE_TOOL } from './state'
import type { Chantier, Group } from './state'
import { key } from './util'

// ---------- Chantier du groupe ----------
// Le fichier facultatif « <groupe>/chantier.md » du dossier des groupes : ce que le groupe
// a en cours (priorités, décisions récentes, qui fait quoi). Non vide, il est envoyé comme
// fichier d'instructions à toutes les sessions du groupe, quel que soit leur dossier, et
// relu à chaque tour s'il a changé. Seuls les managers du groupe (« (manager) » dans
// l'arbre) le modifient : une garde refuse les autres écritures (chantierGuard).

const CHANTIER_FILE = 'chantier.md'
const WRITE_TOOLS = ['Write', 'Edit', 'MultiEdit']

async function groupNamed($: any, name: string): Promise<Group | undefined> {
  return (await loadGroups($)).find(one => key(one.name) === key(name))
}

// Les managers du groupe, par leur nom dans l'arbre.
function managersOf(group: Group | undefined): string[] {
  if (!group) return []
  return [...group.managers].map(wanted => group.members.find(one => key(one) === wanted) ?? wanted)
}

function quoted(names: string[]) {
  return names.map(one => `« ${one} »`).join(', ')
}

function when(ms: number) {
  const date = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')
  return `le ${two(date.getDate())}/${two(date.getMonth() + 1)} à ${two(date.getHours())}:${two(date.getMinutes())}`
}

function holders(managers: string[]) {
  if (!managers.length) return 'aucun manager dans l\'arbre du groupe : aucune session ne le modifie'
  return managers.length === 1 ? `tenu par ${quoted(managers)} ; seul ce rôle le modifie` : `tenu par ${quoted(managers)} ; seuls ces rôles le modifient`
}

// Le chantier du groupe de la session ; null sans groupe ou sans fichier. Le fichier
// n'est relu que si son heure ou les managers ont changé.
async function readChantier($: any): Promise<Chantier | null> {
  if (!S.group || !G.groupsDir) return null
  const group = await groupNamed($, S.group)
  const name = group?.name ?? S.group
  const path = `${G.groupsDir}/${name}/${CHANTIER_FILE}`
  const stat = await $.fs.stat(path).catch(() => undefined)
  if (stat?.kind !== 'file') return null
  const managers = managersOf(group)
  const signature = `${path}|${stat.mtimeMs}|${managers.join(',')}|${await originStamp($)}`
  if (signature === G.chantier?.signature) return G.chantier
  const raw = String(await $.fs.read(path))
  const body = raw.trim()
  if (!body) return { path, text: '', signature }
  const origin = await originOf($, path, raw)
  const text = `# Chantier en cours du groupe « ${name} »\n` +
    `(mis à jour ${when(stat.mtimeMs)} ; ${holders(managers)}, dans ${path}${origin ? `, ${origin}` : ''})\n\n${body}`
  return { path, text, signature }
}

// Relit le chantier ; s'il a changé, le redemande au moteur.
export async function refreshChantier($: any) {
  const next = await readChantier($)
  if (next?.signature === G.chantier?.signature) return
  G.chantier = next
  $.ui.invalidate('prompt.context')
}

// Le chemin sans « . » ni « .. », absolu (un chemin relatif part du dossier de la session).
function normalized(path: string) {
  const parts: string[] = []
  for (const one of (path.startsWith('/') ? path : `${S.cwd}/${path}`).split('/')) {
    if (one === '..') parts.pop()
    else if (one && one !== '.') parts.push(one)
  }
  return `/${parts.join('/')}`
}

// Où le chemin aboutit, liens compris, même s'il n'existe pas encore (un Write qui
// crée le fichier, voire son dossier) : le premier dossier parent qui existe, résolu,
// suivi du reste. undefined s'il ne se résout pas.
async function placed($: any, path: string): Promise<string | undefined> {
  let head = normalized(path)
  let tail = ''
  for (;;) {
    const real: string | undefined = (await $.fs.stat(head, { resolve: true }).catch(() => undefined))?.realPath
    if (real) return `${real.replace(/\/$/, '')}${tail}`
    if (head === '/') return undefined
    const cut = head.lastIndexOf('/')
    tail = `${head.slice(cut)}${tail}`
    head = head.slice(0, cut) || '/'
  }
}

// Le dossier des groupes, résolu (~/.claude/groups est d'ordinaire un lien), gardé pour ce dossier.
let realGroups = { dir: '', real: undefined as string | undefined }
async function realGroupsDir($: any): Promise<string | undefined> {
  if (realGroups.dir !== G.groupsDir) {
    const real: string | undefined = (await $.fs.stat(G.groupsDir, { resolve: true }).catch(() => undefined))?.realPath
    realGroups = { dir: G.groupsDir, real: real?.replace(/\/$/, '') }
  }
  return realGroups.real
}

// Le refus d'un Write, Edit ou MultiEdit sur le chantier d'un groupe dont le rôle de la
// session n'est pas manager ; undefined si l'appel passe. Une garde de bon usage, pas une
// frontière de sécurité : Bash (redirection, sed -i, cp, mv…) écrit le fichier sans
// passer par ici, et un lien dur garde son propre chemin.
export async function chantierGuard($: any, e: any): Promise<string | undefined> {
  if (!WRITE_TOOLS.includes(e.tool) || typeof e.file_path !== 'string' || !G.groupsDir) return undefined
  const root = await realGroupsDir($)
  const real = root && (await placed($, e.file_path))
  if (!root || !real || !real.startsWith(`${root}/`) || !real.endsWith(`/${CHANTIER_FILE}`)) return undefined
  const name = real.slice(root.length + 1, -(CHANTIER_FILE.length + 1)).normalize('NFC')
  if (!name || name.includes('/')) return undefined
  if (!S.isStarted) return 'Le mod collab redémarre : réessaie dans quelques secondes.'
  const group = await groupNamed($, name)
  if (group && isManagerOf(group, S.role)) return undefined
  const managers = managersOf(group)
  const who = S.role ? `le rôle « ${S.role} » n'en est pas manager` : 'cette session n\'a pas de rôle'
  if (!managers.length) {
    return `${e.file_path} est le chantier du groupe « ${name} », que seuls ses managers modifient, et ${who}. ` +
      `Le groupe n'en a aucun : il faut marquer un rôle « (manager) » dans son arbre (${group?.path ?? `${G.groupsDir}/${name}.md`}).`
  }
  return `${e.file_path} est le chantier du groupe « ${name} », que seuls ses managers modifient (${quoted(managers)}), et ${who}. ` +
    `Ce qu'il faut y changer, écris-le-leur avec l'outil ${WRITE_TOOL}.`
}
