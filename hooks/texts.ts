import { isManagerOf, loadGroups } from './groups'
import { GROUP, TRANSVERSE, addressOf, adoptedGroups, originOf, readTexts, setAdopted, targetOf } from './store'
import type { Doc, Kind } from './store'
import { ROLE_TOOL, S } from './state'
import { key } from './util'
import { yahFresh, yahPut } from './yah'
import type { Written } from './yah'

// ---------- Lire et écrire les textes de yah ----------
// L'outil role désigne un texte par « <rôle> » (sa fiche) ou « <groupe>/<texte> » : description,
// chantier, fiche (du groupe), CLAUDE.md ou .mcp.json (de son dossier de travail). Il le lit dans le
// cache (store.ts), et l'écrit dans yah (yahPut) : write remplace tout le texte, sur la version lue
// (version), edit remplace un passage, sur la version en vigueur.

type Target = { group: string; kind: Kind; name: string }

const PARTS: Record<string, Kind> = { description: 'description', chantier: 'chantier', fiche: 'fiche', 'CLAUDE.md': 'file', '.mcp.json': 'file' }

function parseTarget(raw: string): Target | { role: string } {
  const text = raw.trim().normalize('NFC')
  const cut = text.indexOf('/')
  if (cut < 0) {
    if (!text) throw new Error('Texte à désigner vide : « <rôle> », ou « <groupe>/description », « <groupe>/chantier », « <groupe>/fiche », « <groupe>/CLAUDE.md », « <groupe>/.mcp.json ».')
    return { role: text }
  }
  const group = text.slice(0, cut).trim()
  const part = text.slice(cut + 1).trim()
  const kind = PARTS[part]
  if (!GROUP.test(group) || !kind) {
    throw new Error(`« ${raw} » ne désigne rien : « <rôle> », ou « <groupe>/<texte> », le groupe en minuscules, le texte parmi ${Object.keys(PARTS).join(', ')}.`)
  }
  return { group, kind, name: kind === 'file' ? part : '' }
}

// Le document qu'une cible désigne dans le cache (vivant ou supprimé), et la cible complète.
async function resolve($: any, raw: string, newGroup?: string): Promise<{ target: Target; doc?: Doc }> {
  const parsed = parseTarget(raw)
  const docs = Object.values((await readTexts($))?.docs ?? {})
  if ('role' in parsed) {
    const same = docs.filter(doc => doc.kind === 'role' && key(doc.name) === key(parsed.role))
    const doc = same.find(one => !one.deleted) ?? same.sort((a, b) => b.version - a.version)[0]
    if (doc) return { target: { group: doc.group, kind: 'role', name: doc.name }, doc }
    const group = (newGroup?.trim() || S.group || TRANSVERSE)
    if (group !== TRANSVERSE && !GROUP.test(group)) throw new Error(`Groupe « ${group} » : un nom en minuscules, chiffres, « _ » et « - », ou « _ » pour un rôle transverse.`)
    return { target: { group, kind: 'role', name: parsed.role } }
  }
  return { target: parsed, doc: docs.find(doc => doc.group === parsed.group && doc.kind === parsed.kind && doc.name === parsed.name) }
}

function addressOfTarget(target: Target) {
  return addressOf(target.group, target.kind, target.name)
}

function nameOf(target: Target) {
  return targetOf({ ...target, version: 0, deleted: false, body: '' })
}

// Le texte et sa version, tels que cette machine les a.
export async function readText($: any, raw: string): Promise<string> {
  const { target, doc } = await resolve($, raw)
  if (!doc) throw new Error(`yah n'a pas « ${raw} » (ou cette machine ne l'a pas encore relevé). Outil ${ROLE_TOOL}, paramètre « search », pour trouver un rôle.`)
  const state = doc.deleted ? ` ; supprimée (archivée) à cette version, voici la précédente` : ''
  return `${addressOfTarget(target)} — ${originOf(doc)}${state}. ` +
    `Pour la changer : outil ${ROLE_TOOL}, edit « ${nameOf(target)} » (un passage), ou write avec version ${doc.version} (tout le texte).\n\n${doc.body}`
}

// Le chantier ne s'écrit que par un manager du groupe : dit avant d'appeler yah, qui le refuserait.
async function checkChantier($: any, target: Target) {
  if (target.kind !== 'chantier') return
  const group = (await loadGroups($)).find(one => one.name === target.group)
  if (isManagerOf(group, S.role)) return
  const managers = group ? [...group.managers].map(wanted => group.members.find(one => key(one) === wanted) ?? wanted) : []
  const who = S.role ? `le rôle « ${S.role} » n'en est pas manager` : 'cette session n\'a pas de rôle'
  throw new Error(`Le chantier du groupe « ${target.group} » ne s'écrit que par ses managers${managers.length ? ` (${managers.map(one => `« ${one} »`).join(', ')})` : ' (il n\'en a aucun : marquer un rôle « (manager) » dans l\'arbre de sa description)'}, et ${who}. ` +
    (managers.length ? 'Ce qu\'il faut y changer, écris-le-leur avec l\'outil send.' : ''))
}

// Une écriture qui demande un rôle : yah veut savoir quel rôle a changé une fiche, un chantier, un fichier.
// Une session sans rôle crée pourtant sa propre fiche neuve (isOwnNew) : sous le nom de cette fiche, qu'elle prend.
function checkRole(target: Target, isOwnNew = false) {
  if (S.role || target.kind === 'description' || target.kind === 'fiche' || isOwnNew) return
  const what = target.kind === 'role' ? 'une fiche de rôle existante' : target.kind === 'chantier' ? 'un chantier' : 'un fichier de dossier de travail'
  throw new Error(`yah ne prend ${what} que sous un rôle, et cette session n'en a pas : prends-en un (outil ${ROLE_TOOL}, name), ou demande-le à une session qui en a un. ` +
    'Une fiche neuve, elle, se crée sans rôle : la session la prend en l\'écrivant.')
}

// Une session sans rôle qui crée une fiche neuve la prend : la personne le confirme ici.
async function confirmOwnNew($: any, target: Target) {
  const where = target.group === TRANSVERSE ? 'transverse' : `groupe « ${target.group} »`
  const answer = await $.ui.ask(`Créer dans yah la fiche du rôle « ${target.name} » (${where}), et la donner à cette session ?`, { options: ['Créer et prendre le rôle', 'Annuler'], header: 'Fiche neuve' }).catch(() => 'Annuler')
  if (answer !== 'Créer et prendre le rôle') throw new Error('La personne a refusé : rien n\'est écrit.')
}

// Un texte neuf dans un groupe : le groupe doit être adopté ici ; sa description neuve crée le groupe,
// ce que la personne confirme, et l'adopte ici.
async function checkNewPlace($: any, target: Target) {
  const adopted = await adoptedGroups($)
  if (target.group === TRANSVERSE || adopted.includes(target.group)) return
  const isNewGroup = target.kind === 'description' && !Object.values((await readTexts($))?.docs ?? {}).some(doc => doc.group === target.group && doc.kind === 'description')
  if (!isNewGroup) throw new Error(`Le groupe « ${target.group} » n'est pas adopté sur cette machine : outil ${ROLE_TOOL}, adopt, d'abord (la personne confirme).`)
  const answer = await $.ui.ask(`Créer le groupe « ${target.group} » dans yah et l'adopter sur cette machine ? Sa description devient une consigne pour ses sessions.`, { options: ['Créer le groupe', 'Annuler'], header: 'Groupe' }).catch(() => 'Annuler')
  if (answer !== 'Créer le groupe') throw new Error('La personne a refusé : rien n\'est écrit.')
}

function said(target: Target, written: Written, what: string): string {
  if ('doc' in written) return `${addressOfTarget(target)} : ${what}, ${originOf(written.doc)}.`
  const now = written.conflict
  throw new Error(`${addressOfTarget(target)} : une autre écriture est passée entre-temps${now ? ` (${originOf(now)})` : ''} ; rien n'est écrit. Relis-le (read « ${nameOf(target)} »), puis refais ta modification.`)
}

// Tout le texte, sur la version lue ; un texte que yah n'a pas (ou plus) : créé. group : celui d'une fiche neuve.
export async function writeText($: any, raw: string, body: string, version: number | undefined, group?: string): Promise<string> {
  const { target, doc } = await resolve($, raw, group)
  if (!body.trim()) throw new Error('Texte vide : yah ne prend pas un texte vide ; pour retirer un rôle, archive.')
  const isLive = !!doc && !doc.deleted
  const isOwnNew = !S.role && target.kind === 'role' && !doc
  checkRole(target, isOwnNew)
  await checkChantier($, target)
  if (isLive && version === undefined) throw new Error(`« ${nameOf(target)} » existe (version ${doc!.version}) : write remplace tout le texte, il faut la version lue (version, par read), ou edit pour un passage.`)
  if (isLive && version !== doc!.version) throw new Error(`« ${nameOf(target)} » est en version ${doc!.version}, et tu écris sur la version ${version} : relis-le (read), puis refais ta modification.`)
  if (!isLive) await checkNewPlace($, target)
  if (isOwnNew) await confirmOwnNew($, target)
  const written = await yahPut($, target.group, target.kind, target.name, body, isLive ? doc!.version : 0, isOwnNew ? target.name : undefined)
  if ('doc' in written && !isLive && target.kind === 'description' && target.group !== TRANSVERSE) await setAdopted($, target.group, true)
  // Le rôle est pris au battement suivant, une fois la fiche dans le cache (refreshFiche).
  if ('doc' in written && isOwnNew) S.creating = target.name
  const text = said(target, written, isLive ? 'écrit' : 'créé')
  return isOwnNew ? `${text} La session prend le rôle « ${target.name} » dans un instant.` : text
}

// Remplace l'unique occurrence de oldText. Le cache a pu prendre du retard : un passage introuvable, ou une
// autre écriture entre-temps, fait relire la version de yah, une fois, et refaire sur elle.
export async function editText($: any, raw: string, oldText: string, newText: string): Promise<string> {
  const { target, doc } = await resolve($, raw)
  if (!doc || doc.deleted) throw new Error(`yah n'a pas « ${raw} » en vigueur : write pour le créer.`)
  if (!oldText) throw new Error('old_text vide : le passage à remplacer, tel qu\'il est dans le texte.')
  checkRole(target)
  await checkChantier($, target)
  let current = doc
  let isFresh = false
  for (;;) {
    const count = current.body.split(oldText).length - 1
    if (!count && !isFresh) {
      const fresh = await yahFresh($, target.group, target.kind, target.name)
      isFresh = true
      if (fresh && !fresh.deleted && fresh.version !== current.version) {
        current = fresh
        continue
      }
    }
    if (count !== 1) {
      throw new Error(`${addressOfTarget(target)} (${originOf(current)}) : old_text ${count ? `y est ${count} fois : élargis-le pour qu'il n'y soit qu'une fois` : 'n\'y est pas : relis le texte (read)'} ; rien n'est écrit.`)
    }
    const body = current.body.replace(oldText, () => newText)
    if (!body.trim()) throw new Error('Le texte serait vide : yah ne prend pas un texte vide ; rien n\'est écrit.')
    const written = await yahPut($, target.group, target.kind, target.name, body, current.version)
    if ('doc' in written) return said(target, written, 'modifié')
    if (isFresh || !written.conflict || written.conflict.deleted) return said(target, written, '')
    isFresh = true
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
    ? `Adopter le groupe « ${group} » sur cette machine ? Ses ${roleCount} rôle(s) y deviennent disponibles, sa description et son chantier des consignes pour ses sessions, et le mod écrit les fichiers de son dossier de travail.`
    : `Quitter le groupe « ${group} » sur cette machine ? Ses rôles n'y sont plus disponibles (rien n'est supprimé dans yah).`
  const answer = await $.ui.ask(question, { options: ['Oui', 'Non'], header: 'Groupe' }).catch(() => 'Non')
  if (answer !== 'Oui') throw new Error('La personne a refusé : rien n\'est changé.')
  await setAdopted($, group, isAdopting)
  return isAdopting ? `Groupe « ${group} » adopté sur cette machine.` : `Groupe « ${group} » quitté sur cette machine.`
}

