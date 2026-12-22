import { actorNamed, groupOfActor, liveText, originOfLive, projectNamed, putActor, putProject, putText } from './actors'
import type { Live, LiveWritten, Part } from './actors'
import { isManagerOf, loadGroups } from './groups'
import { GROUP, TRANSVERSE, addressOf, adoptedGroups, readTexts, setAdopted } from './store'
import { ROLE_TOOL, S } from './state'
import { key } from './util'
import { isWorkDir, workspaceRoot } from './yah'

// ---------- Lire et écrire les textes de yah ----------
// L'outil role désigne un texte par « <rôle> » (sa fiche) ou « <groupe>/<texte> » : brief (ce qui est
// donné à tout le groupe), en cours (managers seuls). Il le lit et l'écrit dans yah, aux routes des
// acteurs et des projets (actors.ts) : write remplace tout le texte, sur la version lue (version),
// edit remplace un passage, sur la version en vigueur. L'arbre des rôles ne s'écrit plus : chaque rôle
// porte son manager (outil role, move).

type Target = (Part & { name: string }) & { group: string }

// Les textes d'un groupe, tels que l'outil les nomme ; et les anciens, refusés avec ce qui les remplace.
const PARTS: Record<string, 'brief' | 'current'> = { brief: 'brief', 'en cours': 'current' }
const GONE: Record<string, (group: string) => string> = {
  description: group => `« ${group}/description » ne s'écrit plus : ce qu'elle donnait à tout le groupe est son brief (« ${group}/brief ») ; l'arbre des rôles se change rôle par rôle (outil ${ROLE_TOOL}, move « <rôle> », avec manager, group ou after).`,
  fiche: group => `la fiche du groupe « ${group} » a rejoint son brief (« ${group}/brief ») ; son dossier de travail se pose par l'outil ${ROLE_TOOL}, folder, avec group « ${group} ».`,
  chantier: group => `le chantier du groupe « ${group} » est devenu son en cours : « ${group}/en cours ».`,
}
const SYNTAX = '« <rôle> », ou « <groupe>/brief », « <groupe>/en cours »'

function parseTarget(raw: string): { part: 'brief' | 'current'; group: string } | { role: string } {
  const text = raw.trim().normalize('NFC')
  const cut = text.indexOf('/')
  if (cut < 0) {
    if (!text) throw new Error(`Texte à désigner vide : ${SYNTAX}.`)
    return { role: text }
  }
  const group = text.slice(0, cut).trim()
  const name = text.slice(cut + 1).trim()
  if (GROUP.test(group) && GONE[name]) throw new Error(`${GONE[name]!(group)} Rien n'est lu ni écrit.`)
  const part = PARTS[name]
  if (!GROUP.test(group) || !part) throw new Error(`« ${raw} » ne désigne rien : ${SYNTAX}, le groupe en minuscules.`)
  return { part, group }
}

// La cible complète : pour une fiche, le nom et le groupe du rôle tels que yah les tient (absent : un rôle neuf).
async function resolve($: any, raw: string, newGroup?: string): Promise<{ target: Target; isArchived?: boolean; card?: number | null; isKnown: boolean }> {
  const parsed = parseTarget(raw)
  if ('part' in parsed) return { target: { ...parsed, name: '' }, isKnown: true }
  const actor = await actorNamed($, parsed.role)
  if (actor) {
    if (actor.kind !== 'role') throw new Error(`« ${actor.name} » est une personne dans yah, pas un rôle : pas de fiche.`)
    return { target: { part: 'card', role: actor.name, name: actor.name, group: groupOfActor(actor) }, isArchived: actor.status === 'archived', card: actor.card, isKnown: true }
  }
  const group = newGroup?.trim() || S.group || TRANSVERSE
  if (group !== TRANSVERSE && !GROUP.test(group)) throw new Error(`Groupe « ${group} » : un nom en minuscules, chiffres, « _ » et « - », ou « _ » pour un rôle transverse.`)
  return { target: { part: 'card', role: parsed.role, name: parsed.role, group }, card: null, isKnown: false }
}

function addressOfTarget(target: Target) {
  return target.part === 'card' ? addressOf(target.group, 'role', target.name) : `yah://${target.group}/${target.part === 'brief' ? 'brief' : 'en cours'}`
}

function nameOf(target: Target) {
  return target.part === 'card' ? target.name : `${target.group}/${target.part === 'brief' ? 'brief' : 'en cours'}`
}

// Le texte et sa version, tels que yah les tient à l'instant.
export async function readText($: any, raw: string): Promise<string> {
  const { target, isArchived } = await resolve($, raw)
  const live = await liveText($, target)
  if (!live) throw new Error(`yah n'a pas « ${raw} ». Outil ${ROLE_TOOL}, paramètre « search », pour trouver un rôle.`)
  const state = isArchived ? ' ; le rôle est archivé' : ''
  return `${addressOfTarget(target)} — ${originOfLive(live)}${state}. ` +
    `Pour la changer : outil ${ROLE_TOOL}, edit « ${nameOf(target)} » (un passage), ou write avec version ${live.version} (tout le texte).\n\n${live.body}`
}

// L'en cours ne s'écrit que par un manager du groupe : dit avant d'appeler yah, qui le refuserait.
// Est manager un rôle qui a des rôles actifs sous lui, ou qui n'a aucun manager.
async function checkCurrent($: any, target: Target) {
  if (target.part !== 'current') return
  const group = (await loadGroups($)).find(one => one.name === target.group)
  if (isManagerOf(group, S.role)) return
  const managers = group ? [...group.managers].map(wanted => group.members.find(one => key(one) === wanted) ?? wanted) : []
  const who = S.role ? `le rôle « ${S.role} » n'en est pas manager` : 'cette session n\'a pas de rôle'
  throw new Error(`L'en cours du groupe « ${target.group} » ne s'écrit que par ses managers${managers.length ? ` (${managers.map(one => `« ${one} »`).join(', ')})` : ''} : un rôle qui a des rôles actifs sous lui, ou qui n'a aucun manager ; et ${who}. ` +
    (managers.length ? 'Ce qu\'il faut y changer, écris-le-leur avec l\'outil send.' : ''))
}

// Une écriture qui demande un rôle : yah veut savoir quel rôle a changé une fiche ou un en cours.
// Une session sans rôle crée pourtant sa propre fiche neuve (isOwnNew) : sous le nom de cette fiche, qu'elle prend.
function checkRole(target: Target, isOwnNew = false) {
  if (S.role || target.part === 'brief' || isOwnNew) return
  const what = target.part === 'card' ? 'une fiche de rôle existante' : 'un en cours'
  throw new Error(`yah ne prend ${what} que sous un rôle, et cette session n'en a pas : prends-en un (outil ${ROLE_TOOL}, name), ou demande-le à une session qui en a un. ` +
    'Une fiche neuve, elle, se crée sans rôle : la session la prend en l\'écrivant.')
}

// Une session sans rôle qui crée une fiche neuve la prend : la personne le confirme ici.
async function confirmOwnNew($: any, target: Target) {
  const where = target.group === TRANSVERSE ? 'transverse' : `groupe « ${target.group} »`
  const answer = await $.ui.ask(`Créer dans yah le rôle « ${target.name} » (${where}) et sa fiche, et le donner à cette session ?`, { options: ['Créer et prendre le rôle', 'Annuler'], header: 'Fiche neuve' }).catch(() => 'Annuler')
  if (answer !== 'Créer et prendre le rôle') throw new Error('La personne a refusé : rien n\'est écrit.')
}

// Un rôle neuf va dans un groupe que yah a et que cette machine a adopté (ou transverse).
async function checkNewRolePlace($: any, target: Target) {
  if (target.group === TRANSVERSE) return
  if (!(await projectNamed($, target.group))) throw new Error(`yah n'a pas de groupe « ${target.group} » : le créer d'abord (outil ${ROLE_TOOL}, write « ${target.group}/brief »).`)
  if (!(await adoptedGroups($)).includes(target.group)) throw new Error(`Le groupe « ${target.group} » n'est pas adopté sur cette machine : outil ${ROLE_TOOL}, adopt, d'abord (la personne confirme).`)
}

// Un groupe neuf : la personne le confirme, yah le crée, cette machine l'adopte.
async function createGroup($: any, group: string) {
  const answer = await $.ui.ask(`Créer le groupe « ${group} » dans yah et l'adopter sur cette machine ? Son brief devient une consigne pour ses sessions.`, { options: ['Créer le groupe', 'Annuler'], header: 'Groupe' }).catch(() => 'Annuler')
  if (answer !== 'Créer le groupe') throw new Error('La personne a refusé : rien n\'est écrit.')
  await putProject($, group, undefined, { status: 'active' })
  await setAdopted($, group, true)
}

function said(target: Target, written: LiveWritten, what: string): string {
  if ('version' in written) return `${addressOfTarget(target)} : ${what}, version ${written.version} de yah.`
  const now = written.conflict
  throw new Error(`${addressOfTarget(target)} : une autre écriture est passée entre-temps${now ? ` (${originOfLive(now)})` : ''} ; rien n'est écrit. Relis-le (read « ${nameOf(target)} »), puis refais ta modification.`)
}

// La version en vigueur d'un texte de groupe, telle que yah la liste ; null : pas encore écrit ;
// undefined : le groupe n'existe pas.
async function partVersion($: any, target: Target): Promise<number | null | undefined> {
  if (target.part === 'card') return undefined
  const project = await projectNamed($, target.group)
  if (!project) return undefined
  return target.part === 'brief' ? project.brief : project.current
}

// Une fiche neuve : le rôle d'abord (groupe, manager, rang), puis sa fiche ; la session sans rôle la prend.
async function createRole($: any, target: Target, body: string, manager: string | null, after: string | null | undefined, isOwnNew: boolean): Promise<string> {
  await checkNewRolePlace($, target)
  if (isOwnNew) await confirmOwnNew($, target)
  const signAs = isOwnNew ? target.name : undefined
  await putActor($, target.name, undefined, { group: target.group, manager, status: 'active', after }, signAs)
  const written = await putText($, target, body, 0, signAs)
  // Le rôle est pris au battement suivant, une fois la fiche dans le cache (refreshFiche).
  if ('version' in written && isOwnNew) S.creating = target.name
  const text = said(target, written, `créée, le rôle sous ${manager ? `« ${manager} »` : 'aucun manager'}`)
  return isOwnNew ? `${text} La session prend le rôle « ${target.name} » dans un instant.` : text
}

// Tout le texte, sur la version lue ; un texte que yah n'a pas : créé. group, manager, after : ceux d'un rôle neuf.
export async function writeText($: any, raw: string, body: string, version: number | undefined, place: { group?: string; manager?: string; after?: string } = {}): Promise<string> {
  const { target, isArchived, card, isKnown } = await resolve($, raw, place.group)
  if (!body.trim()) throw new Error('Texte vide : yah ne prend pas un texte vide ; pour retirer un rôle, archive.')
  if (isArchived) throw new Error(`Le rôle « ${target.name} » est archivé : le désarchiver d'abord (outil ${ROLE_TOOL}, unarchive).`)
  if (target.part === 'card' && !isKnown) {
    const isOwnNew = !S.role
    checkRole(target, isOwnNew)
    return createRole($, target, body, place.manager?.trim() || null, place.after === undefined ? undefined : place.after.trim() || null, isOwnNew)
  }
  if (place.manager !== undefined || place.after !== undefined) throw new Error(`manager et after ne vont qu'avec la fiche d'un rôle neuf ; pour déplacer « ${nameOf(target)} » : outil ${ROLE_TOOL}, move.`)
  checkRole(target)
  await checkCurrent($, target)
  const current = target.part === 'card' ? card : await partVersion($, target)
  if (current === undefined) {
    if (target.part !== 'brief') throw new Error(`yah n'a pas de groupe « ${target.group} » : le créer d'abord (outil ${ROLE_TOOL}, write « ${target.group}/brief »).`)
    await createGroup($, target.group)
  }
  if (current && version === undefined) throw new Error(`« ${nameOf(target)} » existe (version ${current}) : write remplace tout le texte, il faut la version lue (version, par read), ou edit pour un passage.`)
  if (current && version !== current) throw new Error(`« ${nameOf(target)} » est en version ${current}, et tu écris sur la version ${version} : relis-le (read), puis refais ta modification.`)
  return said(target, await putText($, target, body, current ?? 0), current ? 'écrit' : 'créé')
}

// Remplace l'unique occurrence de oldText, sur la version en vigueur ; une autre écriture entre-temps fait
// refaire sur la version de yah, une fois.
export async function editText($: any, raw: string, oldText: string, newText: string): Promise<string> {
  const { target, isArchived } = await resolve($, raw)
  if (isArchived) throw new Error(`Le rôle « ${target.name} » est archivé : le désarchiver d'abord (outil ${ROLE_TOOL}, unarchive).`)
  if (!oldText) throw new Error('old_text vide : le passage à remplacer, tel qu\'il est dans le texte.')
  checkRole(target)
  await checkCurrent($, target)
  let current: Live | undefined = await liveText($, target)
  if (!current) throw new Error(`yah n'a pas « ${raw} » : write pour le créer.`)
  for (let isRetry = false; ; isRetry = true) {
    const count = current.body.split(oldText).length - 1
    if (count !== 1) {
      throw new Error(`${addressOfTarget(target)} (${originOfLive(current)}) : old_text ${count ? `y est ${count} fois : élargis-le pour qu'il n'y soit qu'une fois` : 'n\'y est pas : relis le texte (read)'} ; rien n'est écrit.`)
    }
    const body = current.body.replace(oldText, () => newText)
    if (!body.trim()) throw new Error('Le texte serait vide : yah ne prend pas un texte vide ; rien n\'est écrit.')
    const written = await putText($, target, body, current.version)
    if ('version' in written) return said(target, written, 'modifié')
    if (isRetry || !written.conflict) return said(target, written, '')
    current = written.conflict
  }
}

// Adopter un groupe, ou le quitter, sur cette machine ; la personne tranche.
export async function adoptGroup($: any, raw: string, isAdopting: boolean): Promise<string> {
  const group = raw.trim()
  if (!GROUP.test(group)) throw new Error(`Groupe « ${raw} » : un nom en minuscules, chiffres, « _ » et « - ».`)
  const adopted = await adoptedGroups($)
  if (isAdopting === adopted.includes(group)) return `Le groupe « ${group} » ${isAdopting ? 'est déjà adopté' : 'n\'est pas adopté'} sur cette machine : rien n'est changé.`
  const docs = Object.values((await readTexts($))?.docs ?? {}).filter(doc => doc.group === group && !doc.deleted)
  if (isAdopting && !docs.some(doc => doc.kind === 'description')) throw new Error(`yah n'a pas de groupe « ${group} » (ou cette machine ne l'a pas encore relevé).`)
  const roleCount = docs.filter(doc => doc.kind === 'role').length
  const question = isAdopting
    ? `Adopter le groupe « ${group} » sur cette machine ? Ses ${roleCount} rôle(s) y deviennent disponibles, et son brief et son en cours des consignes pour ses sessions.`
    : `Quitter le groupe « ${group} » sur cette machine ? Ses rôles n'y sont plus disponibles (rien n'est supprimé dans yah).`
  const answer = await $.ui.ask(question, { options: ['Oui', 'Non'], header: 'Groupe' }).catch(() => 'Non')
  if (answer !== 'Oui') throw new Error('La personne a refusé : rien n\'est changé.')
  await setAdopted($, group, isAdopting)
  return isAdopting ? `Groupe « ${group} » adopté sur cette machine.` : `Groupe « ${group} » quitté sur cette machine.`
}


// Le dossier de travail d'un groupe (PUT /projects/{g}, folder) : un chemin sous le dossier des projets
// (workspaceRoot de client.json, le YAH_WORKSPACE_ROOT du serveur), ou « » pour le
// retirer. Le mod y écrit .claude/session.json dès que yah le rend (fiche du groupe, pendant la bascule).
export async function setFolder($: any, rawGroup: string | undefined, rawFolder: string): Promise<string> {
  const group = (rawGroup ?? S.group ?? '').trim()
  if (!GROUP.test(group)) throw new Error(`folder : il faut group, le groupe en minuscules${S.group ? '' : ' (cette session n\'en a pas)'}.`)
  const folder = rawFolder.trim().replace(/\/+$/, '') || null
  const base = workspaceRoot()
  if (folder !== null && !base) throw new Error('Le client yah est coupé (~/.config/yah/client.json absent ou refusé) : rien n\'est changé.')
  if (folder !== null && !isWorkDir(folder, base!)) throw new Error(`Dossier « ${rawFolder} » : un chemin absolu sous le dossier des projets ${base} (workspaceRoot de client.json), six niveaux au plus, sans dossier caché ni « .. ».`)
  const project = await projectNamed($, group)
  if (!project) throw new Error(`yah n'a pas de groupe « ${group} » : le créer d'abord (outil ${ROLE_TOOL}, write « ${group}/brief »).`)
  if (project.folder === folder) return `Le groupe « ${group} » a déjà ${folder ? `le dossier de travail ${folder}` : 'aucun dossier de travail'} : rien n'est changé.`
  const written = await putProject($, group, project, { folder })
  return `Groupe « ${group} » : ${written.folder ? `dossier de travail ${written.folder}` : 'plus de dossier de travail'} (version ${written.version} de yah).`
}
