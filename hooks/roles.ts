import { ARCHIVE_DIR, archivedNamed, findRole, findRolesDir, focusGroup, readFiche, roleLabel, roles, rolesOf } from './cards'
import { loadGroups } from './groups'
import { roleInboxDir } from './mail'
import { entries, entryPath, isAlive, twinOf, who, writeEntry } from './registry'
import { G, ROLE_TOOL, S } from './state'
import type { Fiche, Role } from './state'
import { showStatus } from './status'
import { moveTasksToRole, refreshTasks, tasksPath } from './tasks'
import { CHUNK, key, lastTitle, writeAtomic } from './util'

// ---------- Rôles ----------
// Prendre, créer, archiver un rôle ; la fiche de la session.

async function move($: any, from: string, to: string) {
  const out = await $.process.run(['mv', '-n', from, to])
  if (out.exitCode !== 0) throw new Error(`Déplacement refusé (${from}) : ${out.stderr.trim()}`)
}

// Archive ou désarchive une fiche ; la personne tranche.
export async function archiveRole($: any, name: string, isArchiving: boolean): Promise<string> {
  const role = isArchiving ? await findRole($, name) : await archivedNamed($, name)
  if (!role) throw new Error(isArchiving ? `Pas de rôle « ${name} » à archiver.` : `Pas de rôle archivé « ${name} ».`)
  const question = isArchiving
    ? `Archiver le rôle « ${role.name} » ? Sa session ne s'ouvrira plus, ne se réveillera plus et ne recevra plus de messages ; il sort de l'annuaire et de la recherche. Sa fiche est gardée.`
    : `Désarchiver le rôle « ${role.name} » ?`
  const answer = await $.ui.ask(question, { options: ['Oui', 'Non'], header: 'Archive' }).catch(() => 'Non')
  if (answer !== 'Oui') throw new Error('La personne a refusé : rien n\'est changé.')
  const home = role.path.replace(/\/[^/]*$/, '')
  const target = isArchiving ? `${home}/${ARCHIVE_DIR}` : home.replace(new RegExp(`/${ARCHIVE_DIR}$`), '')
  const made = await $.process.run(['mkdir', '-p', target])
  if (made.exitCode !== 0) throw new Error(`Dossier ${target} : ${made.stderr.trim()}`)
  const fileName = role.path.split('/').at(-1)!
  if (await $.fs.exists(`${target}/${fileName}`)) throw new Error(`${target}/${fileName} existe déjà : rien n'est déplacé.`)
  await move($, role.path, `${target}/${fileName}`)
  if (!isArchiving) return `Rôle « ${role.name} » désarchivé : sa fiche est revenue dans ${target}.`
  const now = await $.clock.now()
  const alive = (await entries($)).filter(one => isAlive(one, now) && key(one.role ?? one.name ?? '') === key(role.name))
  return `Rôle « ${role.name} » archivé (${target}/${fileName}).` +
    (alive.length ? ` Sa session est encore ouverte : elle garde sa fiche jusqu'à sa fermeture, et ne se rouvrira plus ensuite.` : '')
}

export async function readRole($: any, name: string): Promise<string> {
  const role = await findRole($, name)
  if (!role) throw new Error(`Pas de fiche « ${name} ». Outil ${ROLE_TOOL}, paramètre « search », pour les trouver.`)
  return `${role.path}\n\n${await $.fs.read(role.path)}`
}

export function ficheText() {
  return `# Fiche de rôle de la session « ${S.fiche!.name} »\n` +
    `(source : ${S.fiche!.path} ; garde ce rôle, même après un résumé de contexte)\n\n${S.fiche!.text}${extraText(S.fiche!)}${G.team}`
}

// Ce que le fichier de groupe ajoute à la fiche sur ce poste.
function extraText(fiche: Fiche) {
  return fiche.extra ? `\n\n## Sur ce poste (groupe « ${fiche.group} »)\n${fiche.extra}` : ''
}

// Relit la fiche du rôle ; si elle a changé, la redemande au moteur.
export async function refreshFiche($: any) {
  if (!S.rolesDir) S.rolesDir = await findRolesDir($)
  if (S.creating && (await findRole($, S.creating))) {
    const made = (await findRole($, S.creating))!.name
    S.creating = undefined
    await setRole($, made)
    $.ui.toast(`Fiche « ${made} » créée : rôle pris.`)
  }
  const next = await readFiche($, S.role)
  const isChanged = next?.path !== S.fiche?.path || next?.mtimeMs !== S.fiche?.mtimeMs ||
    next?.extra !== S.fiche?.extra || next?.group !== S.fiche?.group
  const isNewRole = !!next && next.path !== S.fiche?.path
  S.fiche = next
  if (isChanged) $.ui.invalidate('prompt.context')
  if (isNewRole) await dateOlderOfRole($)
}

// Donne le rôle (déjà vérifié) et, par commodité, le nom du rôle à la session.
async function setRole($: any, role: string) {
  S.role = role
  S.pendingName = role
  S.renameAt = undefined
  S.fiche = await readFiche($, role)
  await moveTasksToRole($)
  await writeEntry($)
  await showStatus($)
  await refreshTasks($)
  $.ui.invalidate('prompt.context')
  await dateOlderOfRole($)
}

// Les anciennes conversations de ce rôle, fermées, prennent sa date (« cto (14/12) ») :
// dans /resume, le nom seul désigne la conversation en cours. Leur titre s'écrit comme
// /rename l'écrit, une ligne custom-title au bout de leur transcript.
export async function dateOlderOfRole($: any) {
  if (!S.fiche) return
  const now = await $.clock.now()
  for (const one of await entries($)) {
    if (one.sid === S.sid || !one.role || key(one.role) !== key(S.fiche.name) || isAlive(one, now)) continue
    if (!one.transcript || !(await $.fs.exists(one.transcript))) continue
    if (key((await lastTitle($, one.transcript, 16 * CHUNK)) ?? '') !== key(S.fiche.name)) continue
    const day = new Date(one.at)
    const dated = `${S.fiche.name} (${String(day.getDate()).padStart(2, '0')}/${String(day.getMonth() + 1).padStart(2, '0')})`
    const line = JSON.stringify({ type: 'custom-title', customTitle: dated, sessionId: one.sid })
    const out = await $.process.run(['sh', '-c', 'printf "%s\\n" "$1" >> "$2"', 'sh', line, one.transcript])
    if (out.exitCode !== 0) throw new Error(`titre de ${one.sid} : ${out.stderr.trim()}`)
    await writeAtomic($, entryPath(one.sid), JSON.stringify({ ...one, name: dated }))
  }
}

// Le nom d'une session qui a un rôle est ce rôle. Renommée par la personne
// (/rename tapé) vers le nom d'un autre rôle que personne ne tient, elle prend ce
// rôle ; vers un nom qu'aucune fiche ne porte, c'est le rôle qui est renommé. Vers
// tout autre nom (dont le titre automatique d'une branche), elle reprend le nom de son rôle.
export async function keepNameOnRole($: any) {
  if (!S.fiche || S.pendingName || key(S.name ?? '') === key(S.fiche.name)) return
  // Le titre change aussi sans la personne : la liaison avec claude.ai réécrit, juste
  // après un renommage, le titre qu'elle connaissait. Seul un /rename tapé fait changer de rôle.
  const asked = S.personRename
  S.personRename = undefined
  const other = asked && S.name && key(asked) === key(S.name) ? await findRole($, S.name) : undefined
  if (other && other.path !== S.fiche.path) {
    const twin = await twinOf($, other.name)
    if (!twin) {
      await setRole($, other.name)
      $.ui.toast(`Rôle « ${other.name} » pris : le nom d'une session est son rôle.`)
      return
    }
    $.ui.toast(`« ${who(twin)} » tient déjà le rôle « ${other.name} » : la session reste « ${S.fiche.name} ».`)
  } else if (!other && asked) {
    const refusal = await renameRefusal($, asked)
    if (!refusal) return renameRole($, asked)
    $.ui.toast(`Rôle « ${S.fiche.name} » gardé : ${refusal}.`)
  }
  S.pendingName = S.fiche.name
  S.renameAt = undefined
  S.name = S.fiche.name
  await writeEntry($)
}

// Pourquoi le rôle ne peut pas prendre ce nom ; undefined s'il le peut.
async function renameRefusal($: any, name: string): Promise<string | undefined> {
  if (/[/\\]/.test(name) || /^[._]/.test(name)) return `« ${name} » ne peut pas nommer une fiche`
  if (await archivedNamed($, name)) return `un rôle archivé s'appelle déjà « ${name} »`
  const twin = await twinOf($, S.fiche!.name)
  if (twin) return `« ${who(twin)} » tient aussi ce rôle`
  const dir = S.fiche!.path.replace(/\/[^/]*$/, '')
  const taken = [`${dir}/${name}.md`, tasksPath(`role-${key(name)}`), roleInboxDir(name)]
  for (const path of taken) if (await $.fs.exists(path)) return `${path} existe déjà`
  return undefined
}

// Renomme le rôle de la session : sa fiche (et son titre), sa place dans les
// arbres des groupes, sa liste de tâches, sa boîte aux lettres, et le rôle des
// anciennes conversations au registre. Les fiches qui le nomment ailleurs sont signalées.
async function renameRole($: any, name: string) {
  const old = S.fiche!
  const dir = old.path.replace(/\/[^/]*$/, '')
  const lines = old.text.split('\n')
  if (key(lines[0]!.replace(/^#\s+/, '').trim()) === key(old.name)) {
    lines[0] = `# ${name}`
    await $.fs.write(old.path, lines.join('\n'))
  }
  await move($, old.path, `${dir}/${name}.md`)
  for (const group of await loadGroups($)) {
    const text: string = await $.fs.read(group.path)
    const next = renameInGroup(text, old.name, name)
    if (next !== text) await writeAtomic($, group.path, next)
  }
  for (const [from, to] of [[tasksPath(`role-${key(old.name)}`), tasksPath(`role-${key(name)}`)], [roleInboxDir(old.name), roleInboxDir(name)]] as const) {
    if (await $.fs.exists(from)) await move($, from, to)
  }
  for (const one of await entries($)) {
    if (one.sid !== S.sid && one.role && key(one.role) === key(old.name)) await writeAtomic($, entryPath(one.sid), JSON.stringify({ ...one, role: name }))
  }
  S.role = name
  S.name = name
  S.pendingName = undefined
  S.renameAt = undefined
  S.fiche = await readFiche($, name)
  await writeEntry($)
  await showStatus($)
  await refreshTasks($)
  $.ui.invalidate('prompt.context')
  const still = await namedIn($, old.name)
  $.ui.toast(`Rôle « ${old.name} » renommé « ${name} ».` + (still.length ? ` Le nomment encore : ${still.join(', ')}.` : ''))
}

// L'arbre d'un fichier de groupe (avant ses titres « ## ») et le titre de section
// de ce rôle, avec le nouveau nom ; le reste du texte est gardé tel quel.
function renameInGroup(text: string, from: string, to: string): string {
  let isTree = true
  return text.split('\n').map(line => {
    const heading = /^(##\s+(?:«\s*)?)(.+?)((?:\s*»)?\s*)$/.exec(line)
    if (heading) {
      isTree = false
      return key(heading[2]!) === key(from) ? `${heading[1]}${to}${heading[3]}` : line
    }
    const node = isTree && /^(\s*[-*]\s+)(.+)$/.exec(line)
    if (!node) return line
    const role = node[2]!.split(' — ')[0]!.trim().replace(/\s*\(groupe\s+[^)]+\)$/, '').replace(/^«\s*|\s*»$/g, '')
    return key(role) === key(from) ? `${node[1]}${node[2]!.replace(role, to)}` : line
  }).join('\n')
}

// Les fiches et fichiers de groupe qui nomment encore ce rôle (« nom »).
async function namedIn($: any, name: string): Promise<string[]> {
  const dirs = [...new Set([...(await roles($)).map(one => one.path.replace(/\/[^/]*$/, '')), G.groupsDir].filter(Boolean))]
  const out = await $.process.run(['grep', '-rlF', '--include=*.md', '--', `« ${name} »`, ...dirs])
  if (out.exitCode > 1) throw new Error(`Recherche de « ${name} » : ${out.stderr.trim()}`)
  return out.stdout.split('\n').filter((one: string) => one && !one.endsWith('/_DIRECTORY.md')).map((one: string) => one.split('/').at(-1)!)
}

// Les fiches à imiter pour en écrire une nouvelle : deux du même groupe, sinon
// deux du même poste (le dernier mot du nom : « cto », « coo »…).
function examplesFor(all: Role[], name: string, group: string | undefined): Role[] {
  const same = group ? all.filter(one => one.group === group) : []
  if (same.length) return same.slice(0, 2)
  const post = key(name.trim().split(/\s+/).at(-1) ?? '')
  return all.filter(one => key(one.name.split(/\s+/).at(-1) ?? '') === post && key(one.name) !== key(name)).slice(0, 2)
}

function examplesText(list: Role[]) {
  return list.length ? ` et en imitant la forme de ${list.map(one => one.path).join(' et ')}` : ''
}

// Fait rédiger la fiche par la session, avec la personne, d'après le gabarit :
// dans le premier dossier de fiches du groupe de la session, sinon dans le
// « .claude/roles » le plus proche, sinon dans celui du dossier de la session.
async function createRole($: any, name: string) {
  const groupName = focusGroup(await roles($)) ?? S.dirGroup ?? S.group
  const group = groupName ? (await loadGroups($)).find(one => key(one.name) === key(groupName)) : undefined
  const dir = group?.folders[0] || S.rolesDir || `${S.cwd}/.claude/roles`
  S.creating = name
  let template: string | undefined
  for (const one of [`${dir}/_TEMPLATE.md`, S.rolesDir && `${S.rolesDir}/_TEMPLATE.md`]) if (!template && one && (await $.fs.exists(one))) template = one
  const model = template ? `le gabarit ${template}` : 'un gabarit court (rôle en une phrase, périmètre, hors périmètre, gestes qui demandent mon accord direct)'
  const tree = group ? ` Ajoute aussi la ligne « - ${name} » dans l'arbre de ${group.path}, sous son superviseur (indentée sous lui).` : ''
  await $.prompt.submit({
    text: `Rédige avec moi la fiche de rôle « ${name} » de cette session, d'après ${model}${examplesText(examplesFor(await roles($), name, groupName))}. ` +
      `Pose-moi d'abord tes questions (rôle, périmètre, hors périmètre, superviseur, accords), puis montre-moi le texte. ` +
      `Après mon accord seulement, écris-le dans « ${dir}/${name}.md » : le mod session donne alors ce rôle à la session tout seul.${tree}`,
  })
}

// Un rôle choisi ou tapé : rôle existant, ou proposition de créer sa fiche.
export async function chooseRole($: any, asked: string): Promise<string> {
  const name = asked.trim()
  if (!name) return ''
  const role = (await findRole($, name))?.name
  if (!role && (await archivedNamed($, name))) return `Le rôle « ${name} » est archivé : rien n'est changé.`
  if (role) {
    const twin = await twinOf($, role)
    await setRole($, role)
    const warn = twin ? `\n⚠ « ${who(twin)} » tient déjà ce rôle : les messages adressés à « ${role} » risquent d'arriver à l'une ou l'autre.` : ''
    return `Rôle « ${role} » pris : la session prend ce nom et reçoit ${S.fiche!.path}.${warn}`
  }
  const answer = await $.ui.ask(`Pas de fiche « ${name} ». La créer avec cette session ?`, { options: ['Créer la fiche', 'Annuler'], header: 'Rôle' }).catch(() => 'Annuler')
  if (answer !== 'Créer la fiche') return `Pas de fiche « ${name} » : rien n'est changé.\n\n${await rolesText($)}`
  await createRole($, name)
  return `Fiche « ${name} » : la session la rédige avec toi ; le rôle est pris dès que le fichier existe.`
}

export async function rolesText($: any) {
  const all = await roles($)
  if (!S.rolesDir) return `Aucun dossier .claude/roles au-dessus de ${S.cwd} : /role <nom> propose d'en créer la fiche.`
  if (!all.length) return `Aucune fiche dans ${S.rolesDir} : /role <nom> propose d'en créer une.`
  const focus = focusGroup(all)
  const mine = rolesOf(all, focus)
  const others = all.length - mine.length
  return `Rôles${focus ? ` du groupe « ${focus} » et transverses` : ' disponibles'} :\n${mine.map(one => `- ${roleLabel(one)}`).join('\n')}` +
    (others ? `\n\n${others} autre(s) dans d'autres groupes : /role <nom> les prend aussi.` : '')
}

// Le rôle en place, tel que /role le montre quand la session en a un.
export function currentRoleText() {
  return `Rôle en place : ${roleLabel(S.fiche!)}\nFiche : ${S.fiche!.path}\n` +
    `Changer : /role <nom>, ou /me ▸ Rôle.\n\n${S.fiche!.text}`
}

// La session prend un rôle elle-même. Le premier se prend sans question ; en
// changer demande l'accord de la personne. Sans fiche, l'outil dit où l'écrire.
export async function takeRole($: any, asked: string): Promise<string> {
  const name = asked.trim()
  const all = await roles($)
  if (!name) {
    return `${S.fiche ? `Rôle en place : ${roleLabel(S.fiche)}.` : 'Pas de rôle.'}\n\n${await rolesText($)}`
  }
  const role = await findRole($, name)
  if (!role && (await archivedNamed($, name))) throw new Error(`Le rôle « ${name} » est archivé : le désarchiver d'abord (paramètre « unarchive »).`)
  if (!role) {
    const root = S.rolesDir || `${await $.session.root()}/.claude/roles`
    const group = focusGroup(all) ?? S.dirGroup ?? S.group
    const dir = group ? `${root}/${group}` : root
    throw new Error(`Pas de fiche « ${name} ». Rédige-la avec la personne d'après ${root}/_TEMPLATE.md${examplesText(examplesFor(all, name, group))}, sans ajouter de rubrique au gabarit, ` +
      `écris-la dans « ${dir}/${name}.md » après son accord, puis rappelle cet outil.`)
  }
  if (S.fiche && S.fiche.path === role.path) return `Rôle « ${role.name} » déjà en place.`
  if (S.fiche) {
    const answer = await $.ui.ask(`La session demande à quitter le rôle « ${S.fiche.name} » pour « ${role.name} ».`, { options: ['Changer de rôle', 'Garder le rôle'], header: 'Rôle' }).catch(() => 'Garder le rôle')
    if (answer !== 'Changer de rôle') throw new Error(`La personne garde le rôle « ${S.fiche.name} ».`)
  }
  return chooseRole($, role.name)
}
