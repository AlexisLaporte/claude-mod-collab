import { isManagerOf, loadGroups } from './groups'
import { G, ROLE_TOOL, S } from './state'
import { addressOf, originOf, shownGroups, textOf } from './store'
import type { Chantier, Group } from './state'
import { key } from './util'
import { askContext } from './context'

// ---------- En cours du groupe ----------
// L'en cours facultatif d'un groupe, que yah tient : son cap, ses priorités, ses décisions récentes.
// Non vide, il est envoyé comme consigne à toutes les sessions du groupe, quel que soit leur dossier,
// et renvoyé quand il change. Seuls les managers du groupe (un rôle qui a des rôles actifs sous lui, ou
// qui n'a aucun manager) l'écrivent, par l'outil role : yah refuse les autres. Son adresse garde
// l'ancien nom de chantier, que les sessions lisent en tête de la consigne.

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
  if (!managers.length) return 'aucun manager dans le groupe : aucune session ne le modifie'
  return managers.length === 1 ? `tenu par ${quoted(managers)} ; seul ce rôle le modifie` : `tenu par ${quoted(managers)} ; seuls ces rôles le modifient`
}

// Le chantier du groupe de la session ; null sans groupe ou sans chantier.
async function readChantier($: any): Promise<Chantier | null> {
  if (!S.group) return null
  const group = await groupNamed($, S.group)
  const name = group?.name ?? S.group
  const doc = (await shownGroups($)).includes(name) ? await textOf($, 'current', name) : undefined
  if (!doc) return null
  const managers = managersOf(group)
  const path = addressOf(name, 'chantier')
  const signature = `${name}|${doc.version}|${managers.join(',')}`
  if (signature === G.chantier?.signature) return G.chantier
  const body = doc.body.trim()
  if (!body) return { path, text: '', signature }
  const text = `# En cours du groupe « ${name} »\n` +
    `(${originOf(doc)}${doc.at ? `, ${when(doc.at)}` : ''} ; ${holders(managers)} ; il vit dans yah, pas dans un fichier, et se change par l'outil ${ROLE_TOOL}, edit « ${name}/en cours »)\n\n${body}`
  return { path, text, signature }
}

// Relit le chantier ; s'il a changé, le redemande au moteur.
export async function refreshChantier($: any) {
  const next = await readChantier($)
  if (next?.signature === G.chantier?.signature) return
  G.chantier = next
  await askContext($)
}
