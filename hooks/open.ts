import { archivedOf } from './cards'
import { findDirGroup, groupOfRole } from './groups'
import { entries, entryPath, isAlive, wakeMarkPath, who } from './registry'
import { S } from './state'
import type { Entry } from './state'
import { actorRows } from './store'
import { terminal } from './terminal'
import { PROFILE, key, quoted, writeAtomic } from './util'
import { groupFolder } from './yah'

// ---------- Ouvrir, aller, fermer ----------

// Le dernier changement de compte voulu par la personne (claude-helper profile switch) : { to, at }, écrit par
// claude-helper. undefined : aucun. Un fichier illisible ou mal formé est une erreur : il ne dit plus quel compte prendre.
async function accountSwitch($: any): Promise<{ to: string; at: number } | undefined> {
  const path = `${S.home}/.local/state/claude-helper/switch.json`
  if (!(await $.fs.exists(path))) return undefined
  let asked: any
  try {
    asked = JSON.parse(await $.fs.read(path))
  } catch (err: any) {
    throw new Error(`le dernier changement de compte est illisible (${path} : ${err?.message ?? err})`)
  }
  if (typeof asked?.to !== 'string' || !PROFILE.test(asked.to) || !Number.isSafeInteger(asked.at) || asked.at <= 0) {
    throw new Error(`le dernier changement de compte est mal formé (${path})`)
  }
  return { to: asked.to, at: asked.at }
}

// Le compte d'une session à rouvrir, ou de la session neuve qui la remplace : celui de son dernier tour, sauf si
// la personne a changé de compte depuis, ou si l'heure de ce tour est inconnue ; le compte choisi vaut alors.
async function profileFor($: any, entry: Entry): Promise<string> {
  const asked = await accountSwitch($)
  return asked && (entry.turnAt ?? 0) < asked.at ? asked.to : entry.profile
}

// Le compte où la session repart (profileFor), en tête de sa ligne de commande : son dossier
// de configuration de Claude Code, ~/.claude ou ~/.claude-<profil>, par CLAUDE_CONFIG_DIR, sans le CLAUDE_PROFILE
// que l'onglet hériterait. Le « claude » de claude-helper en tire le profil, au lieu de prendre son profil
// courant ; Claude Code seul s'en sert directement (son dossier par défaut se dit sans la variable). Rouverte
// sous un autre compte, une conversation s'arrête à une question que seule la personne peut trancher : un
// profil illisible, absent d'ici ou déconnecté est donc un refus, jamais un autre profil à la place.
async function accountEnv($: any, profile: string | undefined): Promise<string[]> {
  if (!profile || !PROFILE.test(profile)) throw new Error(`son profil est inconnu (${profile || 'aucun'})`)
  const configDir = profile === 'claude' ? `${S.home}/.claude` : `${S.home}/.claude-${profile}`
  if ((await $.fs.stat(configDir).catch(() => undefined))?.kind !== 'dir') throw new Error(`le dossier de son profil, ${configDir}, n'existe pas ici`)
  const isPlain = profile === 'claude' && (await $.process.run(['sh', '-c', 'command -v claude-helper'])).exitCode !== 0
  const words = ['env', '-u', 'CLAUDE_PROFILE', ...(isPlain ? ['-u', 'CLAUDE_CONFIG_DIR'] : [`CLAUDE_CONFIG_DIR=${configDir}`])]
  const status = await $.process.run([...words, 'claude', 'auth', 'status'], { timeoutMs: 20_000 })
  let isLoggedIn: unknown
  try {
    isLoggedIn = JSON.parse(status.stdout).loggedIn
  } catch {
    throw new Error(`la connexion de son profil « ${profile} » est illisible (claude auth status, code ${status.exitCode})`)
  }
  if (isLoggedIn !== true) throw new Error(`son profil « ${profile} » est déconnecté`)
  return words
}

async function resumeCommand($: any, entry: Entry): Promise<string> {
  const words = await profileFor($, entry).then(profile => accountEnv($, profile)).catch((err: any) => {
    throw new Error(`« ${who(entry)} » n'est pas rouverte : ${err?.message ?? err}. Aucun autre profil n'est pris à la place`)
  })
  return [...words, 'claude', '--resume', entry.sid].map(quoted).join(' ')
}

// Rouvre des sessions fermées : en onglets dans la fenêtre où tournait la
// première, si elle est encore ouverte, sinon dans une fenêtre vivante de son
// groupe, sinon dans une nouvelle fenêtre.
// Un processus Claude Code tient encore cette conversation, même si son inscription
// la dit fermée (battement arrêté) : la rouvrir en ferait un doublon.
const RECENT_WRITE_MS = 120000

export async function isHeld($: any, entry: Entry): Promise<boolean> {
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
    (held.length ? ` Non rouvertes, encore tenues par un processus Claude Code (le mod de cette session ne bat plus, souvent parce qu'une question attend à son écran : elle lira son courrier quand il reprendra) : ${held.join(', ')}.` : '')
  if (!list.length) throw new Error(`rien à rouvrir.${note}`)
  return (await reopenTabs($, list)) + note
}

// Le groupe d'une session inscrite : celui de son rôle, sinon celui de son
// dossier, l'emportent sur celui qu'elle avait à sa fermeture, qui peut dater
// d'avant ces réglages ou venir de la fenêtre où elle tournait.
async function groupOf($: any, entry: Entry): Promise<string | undefined> {
  const byRole = entry.role ? (await groupOfRole($, entry.role))?.name : undefined
  return byRole ?? (await findDirGroup($, entry.cwd)) ?? entry.group
}

// L'onglet s'ouvre près de la fenêtre où tournait la première session, sinon d'une session vivante de son groupe.
async function hostOf($: any, first: Entry): Promise<{ host?: Entry; group?: string }> {
  const now = await $.clock.now()
  const group = await groupOf($, first)
  const alive = (await entries($)).filter(one => isAlive(one, now) && one.term)
  const window = first.term?.window
  return { host: (window ? alive.find(one => one.term!.window === window) : undefined) ?? (group ? alive.find(one => one.group === group) : undefined), group }
}

async function reopenTabs($: any, list: Entry[]): Promise<string> {
  const { host, group } = await hostOf($, list[0]!)
  const tabs: { cwd: string; command: string; name: string }[] = []
  for (const one of list) tabs.push({ cwd: one.cwd, command: await resumeCommand($, one), name: one.role ?? who(one) })
  let where: string
  try {
    where = (await terminal($, 'open', { near: host?.term?.place ?? null, title: group ?? null, tabs })).trim()
  } catch (err: any) {
    throw new Error(`échec de l'ouverture (${err?.message ?? err}). À la main : ${tabs.map(one => `cd ${quoted(one.cwd)} && ${one.command}`).join(' ; ')}`)
  }
  if (where) return `Rouvert ${where} : ${list.map(who).join(', ')}.`
  return host ? `Rouvert dans la fenêtre de « ${who(host)} » : ${list.map(who).join(', ')}.` : `Rouvert dans une nouvelle fenêtre : ${list.map(who).join(', ')}.`
}

// ---------- Session neuve d'un rôle ----------
// Le réveil d'un rôle dont la dernière conversation n'est plus sur le disque (Claude Code efface celles inactives
// depuis 30 jours) : une session neuve, sous un identifiant tiré ici, prend le rôle dès le départ, car son
// inscription est écrite avant son lancement et la session lit son rôle au registre (identity.ts). Seul le
// réveil le fait ; aucune autre session ne prend un rôle par ce chemin.
// Même choix de compte que pour la rouvrir (profileFor, accountEnv, avec les mêmes refus) et même dossier que la
// dernière session ; ce dossier disparu, celui du groupe du rôle dans yah, s'il existe ici ; sinon rien ne
// s'ouvre, jamais dans le dossier personnel.
// Rend l'identifiant lancé.
export async function openFresh($: any, last: Entry, now: number): Promise<string> {
  const cwd = await freshFolder($, last)
  const refuse = (err: any) => {
    throw new Error(`session neuve pour « ${last.role} » impossible : ${err?.message ?? err}. Aucun autre profil n'est pris à la place`)
  }
  const profile = await profileFor($, last).catch(refuse)
  const account = await accountEnv($, profile).catch(refuse)
  // Une ouverture ratée laisse son inscription : l'essai suivant reprend le même identifiant, et une session
  // partie en retard y trouve son rôle. Jamais deux sessions neuves pour un rôle.
  const isRetry = !last.pid && !last.transcript
  if (isRetry && (await isHeld($, last))) throw new Error(`session neuve de « ${last.role} » déjà lancée, pas encore démarrée`)
  const sid = isRetry ? last.sid : crypto.randomUUID()
  const command = [...account, 'claude', '--session-id', sid].map(quoted).join(' ')
  const entry: Entry = { sid, name: undefined, role: last.role, group: last.group, cwd, profile, transcript: '', busy: false, at: now, mod: last.mod, plugin: last.plugin }
  const { host, group } = await hostOf($, last)
  await writeAtomic($, entryPath(sid), JSON.stringify(entry))
  await writeAtomic($, wakeMarkPath(sid), String(now))
  try {
    await terminal($, 'open', { near: host?.term?.place ?? null, title: group ?? null, tabs: [{ cwd, command, name: last.role ?? who(last) }] })
  } catch (err: any) {
    throw new Error(`échec de l'ouverture d'une session neuve pour « ${last.role} » (${err?.message ?? err})`)
  }
  return sid
}

async function isDir($: any, path: string | undefined): Promise<boolean> {
  return !!path && (await $.fs.stat(path).catch(() => undefined))?.kind === 'dir'
}

async function freshFolder($: any, last: Entry): Promise<string> {
  if (await isDir($, last.cwd)) return last.cwd
  const group = last.role ? (await actorRows($)).find(one => key(one.name) === key(last.role!))?.group : undefined
  if (!group) throw new Error(`session neuve pour « ${last.role} » impossible : son dossier ${last.cwd} n'existe plus, et le rôle n'a pas de groupe dans yah`)
  const place = await groupFolder($, group)
  if ('refusal' in place) throw new Error(`session neuve pour « ${last.role} » impossible : son dossier ${last.cwd} n'existe plus, et ${place.refusal}`)
  return place.folder
}

export async function isStopping($: any): Promise<boolean> {
  try {
    const out = await $.process.run(['systemctl', 'is-system-running'], { timeoutMs: 2000 })
    return out.stdout.trim() === 'stopping'
  } catch {
    return true
  }
}
