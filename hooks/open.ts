import { archivedOf } from './cards'
import { findDirGroup, groupOfRole } from './groups'
import { entries, isAlive, who } from './registry'
import { S } from './state'
import type { Entry } from './state'
import { terminal } from './terminal'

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

// Rouvre des sessions fermées : en onglets dans la fenêtre où tournait la
// première, si elle est encore ouverte, sinon dans une fenêtre vivante de son
// groupe, sinon dans une nouvelle fenêtre.
// Un processus Claude Code tient encore cette conversation, même si son inscription
// la dit fermée (battement arrêté) : la rouvrir en ferait un doublon.
const RECENT_WRITE_MS = 120000

async function isHeld($: any, entry: Entry): Promise<boolean> {
  // Une inscription fermée par la session elle-même (session.end) : son processus est fini, son pid a pu resservir.
  if (entry.pid && !entry.closedAt) {
    const proc = await $.process.run(['sh', '-c', 'tr "\\0" " " < /proc/$1/cmdline', 'sh', String(entry.pid)])
    if (proc.exitCode === 0 && /claude/.test(proc.stdout)) return true
  }
  const out = await $.process.run(['pgrep', '-f', `claude.*${entry.sid}`])
  if (out.exitCode === 0) return true
  if (!entry.transcript || !(await $.fs.exists(entry.transcript))) return false
  return (await $.clock.now()) - (await $.fs.stat(entry.transcript)).mtimeMs < RECENT_WRITE_MS
}

export async function reopen($: any, asked: Entry[]): Promise<string> {
  const list: Entry[] = []
  const refused: string[] = []
  const held: string[] = []
  for (const one of asked) {
    if (await archivedOf($, one)) refused.push(who(one))
    else if (await isHeld($, one)) held.push(who(one))
    else list.push(one)
  }
  const note = (refused.length ? ` Non rouvertes, rôle archivé : ${refused.join(', ')}.` : '') +
    (held.length ? ` Non rouvertes, encore tenues par un processus Claude Code (le mod de cette session ne bat plus : elle lira son courrier quand il reprendra) : ${held.join(', ')}.` : '')
  if (!list.length) return `Rien à rouvrir.${note}`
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
  const alive = (await entries($)).filter(one => isAlive(one, now) && one.term)
  const window = list[0]!.term?.window
  const host = (window ? alive.find(one => one.term!.window === window) : undefined) ?? (group ? alive.find(one => one.group === group) : undefined)
  const tabs = list.map(one => ({ cwd: one.cwd, command: resumeCommand(one), name: one.role ?? who(one) }))
  let where: string
  try {
    where = (await terminal($, 'open', { near: host?.term?.place ?? null, title: group ?? null, tabs })).trim()
  } catch (err: any) {
    return `Échec de l'ouverture (${err?.message ?? err}). À la main : ${list.map(one => `cd ${one.cwd} && ${resumeCommand(one)}`).join(' ; ')}`
  }
  if (where) return `Rouvert ${where} : ${list.map(who).join(', ')}.`
  return host ? `Rouvert dans la fenêtre de « ${who(host)} » : ${list.map(who).join(', ')}.` : `Rouvert dans une nouvelle fenêtre : ${list.map(who).join(', ')}.`
}

export async function isStopping($: any): Promise<boolean> {
  try {
    const out = await $.process.run(['systemctl', 'is-system-running'], { timeoutMs: 2000 })
    return out.stdout.trim() === 'stopping'
  } catch {
    return true
  }
}
