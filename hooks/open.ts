import { archivedOf } from './cards'
import { findDirGroup, groupOfRole } from './groups'
import { entries, entryPath, isAlive, who, writeEntry } from './registry'
import { S } from './state'
import type { Entry } from './state'
import { terminal } from './terminal'
import { writeAtomic } from './util'

// ---------- Ouvrir, aller, fermer ----------

export function attachCommand(entry: Entry) {
  return `claude attach ${entry.sid.slice(0, 8)}`
}

function quoted(text: string) {
  return `'${text.replace(/'/g, `'\\''`)}'`
}

function resumeCommand(entry: Entry) {
  return `claude --resume ${entry.sid}`
}

async function focus($: any, entry: Entry) {
  if (entry.isBackground) return attachTab($, entry)
  if (!entry.term) return `« ${who(entry)} » : fenêtre inconnue. Pour la reprendre ailleurs : cd ${entry.cwd} && ${resumeCommand(entry)}`
  try {
    await terminal($, 'focus', entry.term.place)
    return `« ${who(entry)} » au premier plan.`
  } catch (err: any) {
    return `Impossible d'atteindre l'onglet de « ${who(entry)} » : ${err?.message ?? err}`
  }
}

// Une session en arrière-plan n'a pas d'onglet : on lui en ouvre un, dans la
// fenêtre de cette session, qui s'y attache.
async function attachTab($: any, entry: Entry) {
  const command = attachCommand(entry)
  try {
    await terminal($, 'open', { near: S.term?.place ?? null, title: S.group ?? null, tabs: [{ cwd: entry.cwd, command }] })
  } catch (err: any) {
    return `« ${who(entry)} » tourne en arrière-plan ; pour la voir : ${command} (onglet refusé : ${err?.message ?? err})`
  }
  return `« ${who(entry)} » tourne en arrière-plan : ouverte dans un onglet (${command}).`
}

// Rouvre des sessions fermées : en onglets dans la fenêtre vivante de leur
// groupe s'il y en a une, sinon dans une nouvelle fenêtre.
export async function reopen($: any, asked: Entry[]): Promise<string> {
  const list: Entry[] = []
  const refused: string[] = []
  for (const one of asked) ((await archivedOf($, one)) ? refused.push(who(one)) : list.push(one))
  const note = refused.length ? ` Non rouvertes, rôle archivé : ${refused.join(', ')}.` : ''
  if (!list.length) return refused.length ? `Rien à rouvrir.${note}` : 'Rien à rouvrir.'
  return (await reopenTabs($, list)) + note
}

// Le groupe d'une session inscrite : celui de son rôle, sinon celui de son
// dossier, l'emportent sur celui qu'elle avait à sa fermeture, qui peut dater
// d'avant ces réglages ou venir de la fenêtre où elle tournait.
async function groupOf($: any, entry: Entry): Promise<string | undefined> {
  const byRole = entry.role ? (await groupOfRole($, entry.role))?.name : undefined
  return byRole ?? (await findDirGroup($, entry.cwd)) ?? entry.group
}

async function reopenTabs($: any, list: Entry[]): Promise<string> {
  const now = await $.clock.now()
  const group = await groupOf($, list[0]!)
  const host = group ? (await entries($)).find(one => one.group === group && isAlive(one, now) && one.term) : undefined
  const tabs = list.map(one => ({ cwd: one.cwd, command: resumeCommand(one) }))
  try {
    await terminal($, 'open', { near: host?.term?.place ?? null, title: group ?? null, tabs })
  } catch (err: any) {
    return `Échec de l'ouverture (${err?.message ?? err}). À la main : ${list.map(one => `cd ${one.cwd} && ${resumeCommand(one)}`).join(' ; ')}`
  }
  return host ? `Rouvert dans la fenêtre « ${group} » : ${list.map(who).join(', ')}.` : `Rouvert dans une nouvelle fenêtre : ${list.map(who).join(', ')}.`
}

async function members($: any, group: string): Promise<Entry[]> {
  return (await entries($))
    .filter(one => one.group === group)
    .sort((a, b) => (a.term?.order ?? 99) - (b.term?.order ?? 99))
}

export async function openGroup($: any, group: string) {
  const now = await $.clock.now()
  const all = await members($, group)
  if (!all.length) return `Pas de groupe « ${group} ».`
  const closed = all.filter(one => !isAlive(one, now))
  if (closed.length) return reopen($, closed)
  return focus($, all[0]!)
}

// La prochaine session qui t'attend, hors celle-ci : les questions d'abord, puis
// la plus ancienne. Son onglet passe au premier plan.
// Ouverte : son onglet passe au premier plan. Fermée ou perdue : rouverte.
export async function goTo($: any, entry: Entry) {
  const now = await $.clock.now()
  return isAlive(entry, now) ? focus($, entry) : reopen($, [entry])
}

// Ferme les onglets du groupe (cette session en dernier) ; refuse si un autre membre travaille.
export async function closeGroup($: any, isForced: boolean) {
  if (!S.group) return 'Cette session n\'a pas de groupe : /me pour lui en donner un.'
  const now = await $.clock.now()
  const alive = (await members($, S.group)).filter(one => isAlive(one, now) && one.sid !== S.sid)
  const busy = alive.filter(one => one.busy)
  if (busy.length && !isForced) {
    return `Refusé : au travail dans « ${S.group} » : ${busy.map(who).join(', ')}. /group close --force pour fermer quand même.`
  }
  for (const one of alive) {
    await writeAtomic($, entryPath(one.sid), JSON.stringify({ ...one, closedAt: now }))
    if (one.term) await terminal($, 'close', one.term.place).catch(() => undefined)
  }
  await writeEntry($, now)
  if (S.term) void terminal($, 'close', S.term.place).catch(() => undefined)
  return `Groupe « ${S.group} » fermé.`
}

export async function isStopping($: any): Promise<boolean> {
  try {
    const out = await $.process.run(['systemctl', 'is-system-running'], { timeoutMs: 2000 })
    return out.stdout.trim() === 'stopping'
  } catch {
    return true
  }
}
