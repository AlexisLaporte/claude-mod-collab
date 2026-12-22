import { actorNamed, putActor } from './actors'
import type { ActorChange } from './actors'
import { archivedNamed, findRole, focusGroup, isTransverse, readFiche, roleLabel, roles, rolesOf } from './cards'
import { descendantsOf, groupOfRole, isManagerOf } from './groups'
import { writeEntry } from './registry'
import { G, ROLE_TOOL, S } from './state'
import type { Role } from './state'
import { showStatus } from './status'
import { TRANSVERSE } from './store'
import { stopBlocker, stopTwin, twinLabel, twinOf, twinPlace } from './twins'
import { moveTasksToRole, refreshTasks } from './tasks'
import { key } from './util'
import { roleReservedElsewhere } from './yah'
import { askContext } from './context'
import { nameAfterRoleChange } from './identity'
import { modelFor } from './models'

// ---------- Rôles ----------
// Prendre, créer, archiver un rôle ; la fiche de la session. Les fiches vivent dans yah (cards.ts).

// La forme d'une fiche neuve.
const TEMPLATE = `# <nom du rôle>
Rôle : tu es … (une phrase).
Périmètre :
- … (3 à 5 puces : dépôts, dossiers, sujets)
Hors périmètre :
- … : « <rôle qui le porte> »
Remontée : tu écris à la personne directement quand … (ton superviseur n'est pas écrit ici : c'est le manager de ton rôle dans yah)
Accord direct de la personne : … (gestes propres à ce rôle : prod, fusion, envoi externe, suppression…)`
const TEMPLATE_RULES = '1 500 caractères au plus, écrite à la session (« Tu… ») ; un point incertain s\'écrit « À CONFIRMER : <question> », jamais en supposition'

// Archive ou désarchive un rôle, pour toutes les machines (PUT /actors/{nom}, statut) ; la personne
// tranche. yah refuse (409) d'archiver un rôle qui a des rôles actifs sous lui ou une session active :
// sa raison remonte telle quelle. Archiver ne supprime rien.
export async function archiveRole($: any, name: string, isArchiving: boolean): Promise<string> {
  const actor = await actorNamed($, name)
  if (!actor || actor.kind !== 'role') throw new Error(`Pas de rôle « ${name} » dans yah.`)
  if ((actor.status === 'archived') === isArchiving) throw new Error(`Le rôle « ${actor.name} » ${isArchiving ? 'est déjà archivé' : 'n\'est pas archivé'} : rien n'est changé.`)
  const question = isArchiving
    ? `Archiver le rôle « ${actor.name} », sur toutes les machines ? Sa session ne s'ouvrira plus, ne se réveillera plus et ne recevra plus de messages ; il sort de l'annuaire et de la recherche. yah garde sa fiche.`
    : `Désarchiver le rôle « ${actor.name} », sur toutes les machines ?`
  const answer = await $.ui.ask(question, { options: ['Oui', 'Non'], header: 'Archive' }).catch(() => 'Non')
  if (answer !== 'Oui') throw new Error('La personne a refusé : rien n\'est changé.')
  const written = await putActor($, actor.name, actor, { status: isArchiving ? 'archived' : 'active' })
  return isArchiving ? `Rôle « ${actor.name} » archivé sur toutes les machines (version ${written.version} de yah).`
    : `Rôle « ${actor.name} » désarchivé : il revient avec sa fiche (version ${written.version} de yah).`
}

// Déplace un rôle (groupe, manager) ou le range (after : le rôle du même groupe qui le précède, « » pour
// le premier), en une écriture sur sa version. manager « » : aucun (le rôle devient manager de son groupe).
// yah refuse (422) un manager inconnu ou archivé, ou un cycle de managers : sa raison remonte telle quelle.
export async function moveRole($: any, name: string, change: { group?: string; manager?: string; after?: string }): Promise<string> {
  if (change.group === undefined && change.manager === undefined && change.after === undefined) throw new Error('move : il faut group, manager ou after (au moins un).')
  const actor = await actorNamed($, name)
  if (!actor || actor.kind !== 'role') throw new Error(`Pas de rôle « ${name} » dans yah.`)
  if (actor.status === 'archived') throw new Error(`Le rôle « ${actor.name} » est archivé : le désarchiver d'abord (outil ${ROLE_TOOL}, unarchive).`)
  const wanted: ActorChange = {
    ...(change.group !== undefined ? { group: change.group.trim() || TRANSVERSE } : {}),
    ...(change.manager !== undefined ? { manager: change.manager.trim() || null } : {}),
    ...(change.after !== undefined ? { after: change.after.trim() || null } : {}),
  }
  const moved = await putActor($, actor.name, actor, wanted)
  const where = moved.group ? `groupe « ${moved.group} »` : 'transverse'
  return `Rôle « ${moved.name} » : ${where}, ${moved.manager ? `sous « ${moved.manager} »` : 'sans manager'}${moved.manages ? ', manager' : ''} (version ${moved.version} de yah). ` +
    'L\'organigramme des sessions suit au prochain relevé de yah.'
}

// Un rôle sous celui de la session dans l'arbre de son groupe (directement ou non), dont elle lit ou
// écrit les tâches en manager ; son nom tel que l'arbre l'écrit.
export async function managedRole($: any, name: string, gesture: string, param: string): Promise<string> {
  const wanted = name.trim()
  if (!wanted) throw new Error(`Paramètre « ${param} » vide : il faut le rôle d'un de tes exécutants.`)
  const group = await groupOfRole($, wanted)
  if (!group) throw new Error(`« ${wanted} » n'est dans l'arbre d'aucun groupe : pas de tâches. Outil ${ROLE_TOOL}, paramètre « search », pour trouver un rôle.`)
  if (!isManagerOf(group, S.role)) {
    throw new Error(`${gesture} refusée : seul un manager du groupe « ${group.name} » touche aux tâches de ses rôles, et ${S.role ? `« ${S.role} » n'en est pas un` : 'cette session n\'a pas de rôle'}.`)
  }
  const role = descendantsOf(group, S.role!).find(one => key(one) === key(wanted))
  if (!role) throw new Error(`${gesture} refusée : « ${wanted} » n'est pas sous « ${S.role} » dans l'arbre du groupe « ${group.name} ».`)
  return role
}

export function ficheText() {
  const fiche = S.fiche!
  return `# Fiche de ton rôle « ${fiche.name} »\n` +
    `(${fiche.origin} ; elle vit dans yah, pas dans un fichier : tu la changes par l'outil ${ROLE_TOOL}, edit ou write « ${fiche.name} » ; ` +
    `« ${fiche.name} » est l'identifiant par lequel les autres sessions t'écrivent ; garde ce rôle, même après un résumé de contexte)\n\n${fiche.text}${extraText(fiche.group, fiche.extra)}${G.team}`
}

// Ce que la description du groupe ajoute à la fiche.
function extraText(group: string, extra: string) {
  return extra ? `\n\n## Dans le groupe « ${group} »\n${extra}` : ''
}

// Relit la fiche du rôle ; si elle a changé, la redemande au moteur.
export async function refreshFiche($: any) {
  if (S.creating && (await findRole($, S.creating))) {
    const made = (await findRole($, S.creating))!.name
    S.creating = undefined
    await setRole($, made)
    $.ui.toast(`Fiche « ${made} » créée : rôle pris.`)
  }
  const next = await readFiche($, S.role)
  const isChanged = next?.path !== S.fiche?.path || next?.version !== S.fiche?.version ||
    next?.extra !== S.fiche?.extra || next?.group !== S.fiche?.group || next?.origin !== S.fiche?.origin
  S.fiche = next
  // Un rôle rangé dans un groupe (ou qui en sort) change de groupe sans attendre une reprise
  // de la session : même règle que groupOf (identity.ts), sans quoi l'annuaire reste vide.
  if (isChanged) S.group = isTransverse() ? undefined : (S.fiche?.group || undefined) ?? S.dirGroup
  if (isChanged) await askContext($)
}

// Donne le rôle (déjà vérifié) à la session ; son nom ne change pas.
async function setRole($: any, role: string) {
  const before = S.fiche?.name
  S.role = role
  S.fiche = await readFiche($, role)
  nameAfterRoleChange(before)
  await moveTasksToRole($)
  await writeEntry($)
  await showStatus($)
  await refreshTasks($)
  await askContext($)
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
  return list.length ? `, et imite la forme de ${list.map(one => `« ${one.name} »`).join(' et ')} (outil ${ROLE_TOOL}, read)` : ''
}

// Le groupe où ira une fiche neuve : celui de la session ou de son dossier, sinon transverse.
function newGroupOf(all: Role[]): string {
  return focusGroup(all) ?? S.dirGroup ?? S.group ?? TRANSVERSE
}

// La forme d'une fiche neuve : le gabarit et des exemples.
async function howToWrite($: any, all: Role[], name: string, group: string) {
  const model = await modelFor($, name)
  const modelSaid = model ? `, lis d'abord le modèle « ${model} » que yah propose (outil ${ROLE_TOOL}, model « ${model} ») et adapte-le au projet` : ''
  return `d'après ce gabarit (${TEMPLATE_RULES}) :\n\n${TEMPLATE}\n\n` +
    `N'ajoute pas de rubrique au gabarit${modelSaid}${examplesText(examplesFor(all, name, group === TRANSVERSE ? undefined : group))}.`
}

// L'appel qui crée le rôle dans yah, avec sa fiche et son manager.
function howToSave(name: string, group: string, approval: string) {
  return `Après ${approval} seulement, crée-la dans yah : outil ${ROLE_TOOL}, write « ${name} », group « ${group} », manager : son superviseur (son rôle ; absent, le rôle n'a pas de manager), text : la fiche.`
}

// Fait rédiger la fiche par la session, avec la personne ; le rôle est pris dès qu'elle est dans yah.
async function createRole($: any, name: string) {
  const all = await roles($)
  const group = newGroupOf(all)
  S.creating = name
  await $.prompt.submit({
    text: `Rédige avec moi la fiche de rôle « ${name} » de cette session, ${await howToWrite($, all, name, group)}\n\n` +
      `Pose-moi d'abord tes questions (rôle, périmètre, hors périmètre, superviseur, accords), puis montre-moi le texte. ${howToSave(name, group, 'mon accord')}`,
  })
}

// Un rôle choisi ou tapé : rôle existant, ou proposition de créer sa fiche.
export async function chooseRole($: any, asked: string): Promise<string> {
  const name = asked.trim()
  if (!name) return ''
  const found = await findRole($, name)
  const role = found?.name
  if (!role && (await archivedNamed($, name))) return `Le rôle « ${name} » est archivé : rien n'est changé.`
  const reserved = await roleReservedElsewhere($, role ?? name, found?.group)
  if (reserved) return `Le rôle « ${role ?? name} » est d'un groupe réservé à la machine ${reserved} : il ne se prend que là-bas ; rien n'est changé.`
  // L'organigramme du groupe décide seul des rôles qui existent (décision d'Alexis du 21/12) : yah le tire
  // du manager de chaque rôle ; un rôle qui n'y est pas encore attend le prochain relevé.
  if (found?.isOutOfTree) return `Le rôle « ${found.name} » n'est pas encore dans l'organigramme du groupe « ${found.group} » que cette machine a relevé : réessaie dans une minute ; s'il n'y vient pas, donne-lui son manager (outil ${ROLE_TOOL}, move « ${found.name} », manager) ; rien n'est changé.`
  if (role) {
    // Déjà ouvert ailleurs : la personne tranche avant, les messages iraient à l'une ou l'autre.
    const twin = await twinOf($, role, true)
    let isTaken = false
    if (twin) {
      // Le reprendre (l'autre session arrêtée proprement), d'abord quand c'est possible ; le prendre aussi
      // (les deux le tiennent) ; ou rien.
      const now = await $.clock.now()
      const blocker = await stopBlocker($, twin, now)
      const [TAKE, ALSO, CANCEL] = ['Le reprendre : arrêter l\'autre session', 'Le prendre aussi', 'Annuler']
      const question = `Le rôle « ${role} » est déjà tenu par ${twinPlace(twin, now)}. `
        + (blocker ?? 'Le reprendre arrête l\'autre session proprement : sa conversation reste à rouvrir. ')
        + (blocker ? ' ' : '') + `Le prendre aussi : les messages adressés à « ${role} » arriveraient à l'une ou l'autre.`
      const answer = await $.ui.ask(question, { options: blocker ? [ALSO, CANCEL] : [TAKE, ALSO, CANCEL], header: 'Rôle' }).catch(() => CANCEL)
      if (answer !== TAKE && answer !== ALSO) throw new Error(`Le rôle « ${role} » est déjà tenu (${twinLabel(twin)}) et la personne n'a pas voulu le prendre ici : rien n'est changé.`)
      if (answer === TAKE) {
        await stopTwin($, twin)
        isTaken = true
      }
    }
    await setRole($, role)
    if (isTaken) return `Rôle « ${role} » repris : l'autre session est arrêtée (claude --resume ${twin!.sid} la rouvre), et celle-ci reçoit sa fiche (${S.fiche!.origin}).`
    const warn = twin ? `\n⚠ ${twinLabel(twin)} tient aussi ce rôle : les messages adressés à « ${role} » risquent d'arriver à l'une ou l'autre.` : ''
    return `Rôle « ${role} » pris : la session reçoit sa fiche (${S.fiche!.origin}).${warn}`
  }
  const answer = await $.ui.ask(`Pas de fiche « ${name} ». La créer avec cette session ?`, { options: ['Créer la fiche', 'Annuler'], header: 'Rôle' }).catch(() => 'Annuler')
  if (answer !== 'Créer la fiche') return `Pas de fiche « ${name} » : rien n'est changé.\n\n${await rolesText($)}`
  await createRole($, name)
  return `Fiche « ${name} » : la session la rédige avec toi ; le rôle est pris dès qu'elle est dans yah.`
}

export async function rolesText($: any) {
  const all = await roles($)
  if (!all.length) return 'Aucune fiche sur cette machine (client yah absent, pas encore relevé, ou aucun groupe adopté) : /role <nom> propose d\'en créer une.'
  const focus = focusGroup(all)
  const mine = rolesOf(all, focus)
  const others = all.length - mine.length
  return `Rôles${focus ? ` du groupe « ${focus} » et transverses` : ' disponibles'} :\n${mine.map(one => `- ${roleLabel(one)}`).join('\n')}` +
    (others ? `\n\n${others} autre(s) dans d'autres groupes : /role <nom> les prend aussi.` : '')
}

// Le rôle en place, tel que /role le montre quand la session en a un.
export function currentRoleText() {
  return `Rôle en place : ${roleLabel(S.fiche!)}\nFiche : ${S.fiche!.path}, ${S.fiche!.origin}\n` +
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
  const reserved = await roleReservedElsewhere($, role?.name ?? name, role?.group)
  if (reserved) throw new Error(`Le rôle « ${role?.name ?? name} » est d'un groupe réservé à la machine ${reserved} : il ne se prend que là-bas.`)
  if (!role) {
    const group = newGroupOf(all)
    throw new Error(`Pas de fiche « ${name} ». Rédige-la avec la personne, ${await howToWrite($, all, name, group)}\n\n${howToSave(name, group, 'son accord')} Puis rappelle cet outil avec name « ${name} ».`)
  }
  if (S.fiche && S.fiche.path === role.path) return `Rôle « ${role.name} » déjà en place.`
  if (S.fiche) {
    const answer = await $.ui.ask(`La session demande à quitter le rôle « ${S.fiche.name} » pour « ${role.name} ».`, { options: ['Changer de rôle', 'Garder le rôle'], header: 'Rôle' }).catch(() => 'Garder le rôle')
    if (answer !== 'Changer de rôle') throw new Error(`La personne garde le rôle « ${S.fiche.name} ».`)
  }
  return chooseRole($, role.name)
}
