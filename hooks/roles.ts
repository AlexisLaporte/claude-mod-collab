import { ARCHIVE_DIR, archivedNamed, findRole, findRolesDir, focusGroup, isTransverse, readFiche, roleLabel, roles, rolesOf } from './cards'
import { descendantsOf, groupOfRole, isManagerOf, loadGroups } from './groups'
import { entries, isAlive, twinOf, who, writeEntry } from './registry'
import { G, ROLE_TOOL, S } from './state'
import type { Fiche, Role } from './state'
import { showStatus } from './status'
import { moveTasksToRole, refreshTasks, roleTasksText } from './tasks'
import { key } from './util'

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
  const alive = (await entries($)).filter(one => isAlive(one, now) && !!one.role && key(one.role) === key(role.name))
  return `Rôle « ${role.name} » archivé (${target}/${fileName}).` +
    (alive.length ? ` Sa session est encore ouverte : elle garde sa fiche jusqu'à sa fermeture, et ne se rouvrira plus ensuite.` : '')
}

export async function readRole($: any, name: string): Promise<string> {
  const role = await findRole($, name)
  if (!role) throw new Error(`Pas de fiche « ${name} ». Outil ${ROLE_TOOL}, paramètre « search », pour les trouver.`)
  return `${role.path}\n\n${await $.fs.read(role.path)}`
}

// Les tâches d'un rôle, lues par un manager de son groupe qui l'a sous lui dans l'arbre
// (directement ou non) ; en lecture seule.
export async function readRoleTasks($: any, name: string): Promise<string> {
  const wanted = name.trim()
  if (!wanted) throw new Error('Paramètre « tasks » vide : il faut le rôle d\'un de tes exécutants.')
  const group = await groupOfRole($, wanted)
  if (!group) throw new Error(`« ${wanted} » n'est dans l'arbre d'aucun groupe : pas de tâches à lire. Outil ${ROLE_TOOL}, paramètre « search », pour trouver un rôle.`)
  if (!isManagerOf(group, S.role)) {
    throw new Error(`Lecture refusée : seul un manager du groupe « ${group.name} » lit les tâches de ses rôles, et ${S.role ? `« ${S.role} » n'en est pas un` : 'cette session n\'a pas de rôle'}.`)
  }
  const role = descendantsOf(group, S.role!).find(one => key(one) === key(wanted))
  if (!role) throw new Error(`Lecture refusée : « ${wanted} » n'est pas sous « ${S.role} » dans l'arbre du groupe « ${group.name} ».`)
  return roleTasksText($, role)
}

export function ficheText() {
  return `# Fiche de ton rôle « ${S.fiche!.name} »\n` +
    `(source : ${S.fiche!.path}${S.fiche!.origin ? `, ${S.fiche!.origin}` : ''} ; « ${S.fiche!.name} » est l'identifiant par lequel les autres sessions t'écrivent ; garde ce rôle, même après un résumé de contexte)\n\n${S.fiche!.text}${extraText(S.fiche!)}${G.team}`
}

// Ce que le fichier de groupe ajoute à la fiche sur ce poste.
function extraText(fiche: Fiche) {
  return fiche.extra ? `\n\n## Sur ce poste (groupe « ${fiche.group} »)\n${fiche.extra}` : ''
}

// Relit la fiche du rôle ; si elle a changé, la redemande au moteur.
export async function refreshFiche($: any) {
  if (!S.rolesDir) S.rolesDir = await findRolesDir($)
  if (S.creating && (await findRole($, S.creating, true))) {
    const made = (await findRole($, S.creating))!.name
    S.creating = undefined
    await setRole($, made)
    $.ui.toast(`Fiche « ${made} » créée : rôle pris.`)
  }
  const next = await readFiche($, S.role)
  const isChanged = next?.path !== S.fiche?.path || next?.mtimeMs !== S.fiche?.mtimeMs ||
    next?.extra !== S.fiche?.extra || next?.group !== S.fiche?.group || next?.origin !== S.fiche?.origin
  S.fiche = next
  // Un rôle rangé dans un groupe (ou qui en sort) change de groupe sans attendre une reprise
  // de la session : même règle que groupOf (identity.ts), sans quoi l'annuaire reste vide.
  if (isChanged) S.group = isTransverse() ? undefined : (S.fiche?.group || undefined) ?? S.dirGroup
  if (isChanged) $.ui.invalidate('prompt.context')
}

// Donne le rôle (déjà vérifié) à la session ; son nom ne change pas.
async function setRole($: any, role: string) {
  S.role = role
  S.fiche = await readFiche($, role)
  await moveTasksToRole($)
  await writeEntry($)
  await showStatus($)
  await refreshTasks($)
  $.ui.invalidate('prompt.context')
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
      `Après mon accord seulement, écris-le dans « ${dir}/${name}.md » : le mod collab donne alors ce rôle à la session tout seul.${tree}`,
  })
}

// Un rôle choisi ou tapé : rôle existant, ou proposition de créer sa fiche.
export async function chooseRole($: any, asked: string): Promise<string> {
  const name = asked.trim()
  if (!name) return ''
  const role = (await findRole($, name, true))?.name
  if (!role && (await archivedNamed($, name))) return `Le rôle « ${name} » est archivé : rien n'est changé.`
  if (role) {
    const twin = await twinOf($, role, true)
    await setRole($, role)
    const warn = twin ? `\n⚠ « ${who(twin)} » tient déjà ce rôle : les messages adressés à « ${role} » risquent d'arriver à l'une ou l'autre.` : ''
    return `Rôle « ${role} » pris : la session reçoit ${S.fiche!.path}.${warn}`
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
    `Changer : /role <nom>, ou /role ▸ changer de rôle.\n\n${S.fiche!.text}`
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
