import { entries, isAlive, stateOf, waitingList, who } from './registry'
import { S } from './state'
import type { Entry } from './state'
import { key } from './util'

// ---------- Textes (sans écran) ----------

export async function cardText($: any) {
  return [
    `Nom : ${S.name ?? '(aucun)'}`,
    `Rôle : ${S.fiche ? `${S.fiche.name} (${S.fiche.path})` : S.role ? `${S.role} (fiche introuvable)` : '(aucun)'}`,
    `Groupe : ${S.group ?? '(aucun)'}`,
    `Profil : ${S.profile} · id ${S.sid}${S.term ? ` · onglet ${S.term.order + 1} de sa fenêtre` : ''}`,
  ].join('\n')
}

// Les sessions par groupe, filtrées par nom, rôle, groupe ou dossier.
export async function grouped($: any, typed: string): Promise<[string, Entry[]][]> {
  const now = await $.clock.now()
  const wanted = key(typed.trim())
  const all = (await entries($)).filter(one => !wanted ||
    [one.name, one.role, one.group, one.cwd].some(field => field && key(field).includes(wanted)))
  const byGroup = new Map<string, Entry[]>()
  for (const one of all) byGroup.set(one.group ?? '', [...(byGroup.get(one.group ?? '') ?? []), one])
  const order = (a: Entry, b: Entry) =>
    Number(isAlive(b, now)) - Number(isAlive(a, now)) || (a.term?.order ?? 99) - (b.term?.order ?? 99) || b.at - a.at
  return [...byGroup.entries()]
    .sort(([a], [b]) => (a ? 0 : 1) - (b ? 0 : 1) || a.localeCompare(b, 'fr'))
    .map(([group, list]) => [group, list.sort(order)])
}

export async function listText($: any, typed: string) {
  const now = await $.clock.now()
  const waiting = (await waitingList($)).filter(one => one.sid !== S.sid)
  const head = waiting.length ? `T'attendent :\n${waiting.map(one => `- ${who(one)} · ${stateOf(one, now)}`).join('\n')}\n\n` : ''
  return head + (await grouped($, typed)).map(([group, list]) =>
    `${group || 'sans groupe'} :\n${list.map(one => `- ${who(one)}${one.role && one.role !== one.name ? ` (rôle ${one.role})` : ''} · ${stateOf(one, now)} · ${one.cwd}`).join('\n')}`,
  ).join('\n\n') || 'Aucune session.'
}
