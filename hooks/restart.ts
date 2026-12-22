import { S } from './state'
import { terminalPath, where } from './terminal'
import { launchArgs } from './util'

// ---------- /redemarrer ----------
// La session repart dans son onglet, avec sa conversation : un connecteur MCP ajouté ou un réglage
// changé ne se voit qu'ainsi. scripts/relancer, détaché de la session, attend qu'elle soit au repos
// (le statut de son fichier de processus Claude Code), l'arrête proprement, puis l'adaptateur de
// terminal la relance dans son onglet (restart), sur le même compte (resumeCommand). /redemarrer <profil>
// passe par claude-helper, s'il est installé : une façon parmi d'autres, la seule qui change de profil.

// La ligne de lancement relue pour la relance (les options de claude --help). Ne tombe que ce qui décrit
// l'invite et la conversation : --resume, --continue, --session-id, --fork-session, --from-pr, l'invite.
// Tout le reste est gardé tel quel, limites comprises (--allowedTools, --disallowedTools, --tools,
// --setting-sources…), avec toutes ses valeurs. Une option inconnue fait refuser la relance : repartir sans
// elle pourrait changer ce que la session a le droit de faire.
const DROP_FLAGS = ['-c', '--continue', '--fork-session']
const DROP_VALUE = ['--session-id']
const DROP_OPTIONAL = ['-r', '--resume', '--from-pr']
const KEEP_FLAGS = ['--allow-account-switch', '--allow-dangerously-skip-permissions', '--ax-screen-reader', '--bare', '--brief', '--chrome',
  '--dangerously-skip-permissions', '--disable-slash-commands', '--exclude-dynamic-system-prompt-sections', '--forward-subagent-text', '--ide',
  '--include-hook-events', '--include-partial-messages', '--no-chrome', '--replay-user-messages', '--restricted', '--safe-mode',
  '--strict-mcp-config', '--verbose']
const KEEP_VALUE = ['--agent', '--agents', '--append-system-prompt', '--append-system-prompt-file', '--autocompact', '--debug-file', '--effort',
  '--fallback-model', '--max-budget-usd', '--model', '-n', '--name', '--permission-mode', '--permission-prompts', '--plugin-dir', '--plugin-url',
  '--remote-control-session-name-prefix', '--setting-sources', '--settings', '--system-prompt', '--system-prompt-file', '--system-prompt-snapshot']
const KEEP_OPTIONAL = ['-d', '--debug', '--prompt-suggestions', '--remote-control']
// Plusieurs valeurs : toutes celles qui suivent, jusqu'à la prochaine option (comme claude les lit).
const KEEP_MANY = ['--add-dir', '--allowedTools', '--allowed-tools', '--betas', '--disallowedTools', '--disallowed-tools', '--file', '--mcp-config', '--tools']

export function relaunchOptions(args: string[]): { kept: string[] } | { unknown: string } {
  const kept: string[] = []
  const isValue = (i: number) => i < args.length && !args[i]!.startsWith('-')
  let i = 1
  while (i < args.length) {
    const arg = args[i++]!
    if (arg === '--') break
    if (!arg.startsWith('-')) continue
    const eq = arg.indexOf('=')
    const name = arg.startsWith('--') && eq > 0 ? arg.slice(0, eq) : arg
    const isInline = name !== arg
    if (DROP_FLAGS.includes(name) && !isInline) continue
    if (DROP_VALUE.includes(name)) {
      if (!isInline) i++
      continue
    }
    if (DROP_OPTIONAL.includes(name)) {
      if (!isInline && isValue(i)) i++
      continue
    }
    if (KEEP_FLAGS.includes(name) && !isInline) kept.push(arg)
    else if (KEEP_VALUE.includes(name)) {
      if (!isInline && i >= args.length) return { unknown: arg }
      kept.push(arg, ...(isInline ? [] : [args[i++]!]))
    } else if (KEEP_OPTIONAL.includes(name)) kept.push(arg, ...(!isInline && isValue(i) ? [args[i++]!] : []))
    else if (KEEP_MANY.includes(name)) {
      kept.push(arg)
      while (!isInline && isValue(i)) kept.push(args[i++]!)
    } else return { unknown: arg }
  }
  return { kept }
}

const PROFILE = /^[A-Za-z0-9_-]{1,40}$/

function quoted(text: string) {
  return /^[A-Za-z0-9_./=:@%+-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`
}

// La commande qui reprend la conversation, sur le même compte : le même dossier de configuration de
// Claude Code (CLAUDE_CONFIG_DIR) et, pour une session lancée par claude-helper, le même profil
// (CLAUDE_PROFILE, que son « claude » lit avant son profil courant). Une session sans CLAUDE_PROFILE,
// sur une machine où claude-helper est installé, repartirait sur le profil courant de claude-helper,
// peut-être un autre compte : refusé. Une option inconnue de la ligne de lancement aussi.
async function resumeCommand($: any): Promise<{ command: string } | { refusal: string }> {
  const configDir = await $.env.get('CLAUDE_CONFIG_DIR')
  const profile = await $.env.get('CLAUDE_PROFILE')
  const manual = `À la main : /exit, puis la même ligne de lancement, sans invite, avec --resume ${S.sid}.`
  if (profile !== undefined && !PROFILE.test(profile)) return { refusal: `Le profil de cette session (CLAUDE_PROFILE) est illisible : rien n'est redémarré. ${manual}` }
  if (profile === undefined && !configDir && (await $.process.run(['sh', '-c', 'command -v claude-helper']).catch(() => ({ exitCode: 1 }))).exitCode === 0) {
    return { refusal: `Cette session n'a pas été lancée par claude-helper (pas de CLAUDE_PROFILE), qui est installé ici : relancée par « claude », elle prendrait son profil courant, peut-être un autre compte. Rien n'est redémarré. ${manual}` }
  }
  const options = relaunchOptions(await launchArgs($))
  if ('unknown' in options) return { refusal: `L'option ${options.unknown} de la ligne de lancement est inconnue du mod : rien n'est redémarré, car repartir sans elle pourrait changer ce que la session a le droit de faire. ${manual}` }
  const env = [...(configDir ? [`CLAUDE_CONFIG_DIR=${quoted(configDir)}`] : []), ...(profile ? [`CLAUDE_PROFILE=${profile}`] : [])]
  return { command: [...env, 'claude', ...options.kept.map(quoted), '--resume', S.sid].join(' ') }
}

export async function restart($: any, profile: string): Promise<string> {
  if (!S.sid) return 'Session inconnue du mod : rien n\'est redémarré.'
  if (profile) return viaHelper($, profile)
  let resumed: { command: string } | { refusal: string }
  try {
    resumed = await resumeCommand($)
  } catch (err: any) {
    return `La ligne de lancement de cette session est illisible (${err?.message ?? err}) : rien n'est redémarré.`
  }
  if ('refusal' in resumed) return resumed.refusal
  const command = resumed.command
  const manual = `À la main : /exit, puis ${command}`
  if (!S.transcript || !(await $.fs.exists(S.transcript))) return 'Cette session n\'a pas encore de conversation à reprendre : rien n\'est redémarré.'
  const adapter = await terminalPath($)
  if (!adapter) return `Pas d'adaptateur de terminal (SESSION_TERMINAL vide) : rien n'est redémarré. ${manual}`
  let place: any
  try {
    place = (await where($))?.place
  } catch (err: any) {
    return `L'adaptateur de terminal ne sait pas où tourne cette session (${err?.message ?? err}) : rien n'est redémarré. ${manual}`
  }
  if (!place) return `Cette session ne tourne dans aucun terminal que l'adaptateur connaît : rien n'est redémarré. ${manual}`
  const processFile = `${S.configDir}/sessions/${S.pid}.json`
  if (!S.pid || !(await $.fs.exists(processFile))) return `Claude Code ne publie pas l'état de cette session (${processFile}) : rien n'est redémarré. ${manual}`
  const request = { pid: S.pid, sid: S.sid, processFile, adapter, place, cwd: S.cwd, command, log: `${S.base}/errors.log` }
  const root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT
  const out = await $.process.run([`${root}/scripts/relancer`], { stdin: JSON.stringify(request), timeoutMs: 10000 })
    .catch((err: any) => ({ exitCode: -1, stdout: '', stderr: String(err?.message ?? err) }))
  if (out.exitCode !== 0) return `Redémarrage refusé (${(out.stderr || out.stdout).trim() || `code ${out.exitCode}`}). ${manual}`
  return `Redémarrage programmé : la session repart dans son onglet, avec sa conversation, dès qu'elle est au repos. Si rien ne repart : ${command}`
}

// claude-helper (profile restart) relance la session sur un autre profil, dans sa fenêtre.
async function viaHelper($: any, profile: string): Promise<string> {
  if (!PROFILE.test(profile)) return `« ${profile} » n'est pas un nom de profil : rien n'est redémarré.`
  const out = await $.process.run(['claude-helper', 'profile', 'restart', S.sid, '--to', profile], { timeoutMs: 20_000 })
    .catch((err: any) => ({ exitCode: -1, stdout: '', stderr: String(err?.message ?? err) }))
  if (out.exitCode === -1 && /ENOENT|not found/i.test(out.stderr)) return 'Changer de profil demande claude-helper, qui n\'est pas installé ici : rien n\'est redémarré. /redemarrer sans argument relance la session sur le même profil.'
  const said = (out.stderr || out.stdout).trim()
  if (out.exitCode === 0) return `Redémarrage programmé : la session repart dans sa fenêtre, avec sa conversation, sur le profil ${profile}, dans quelques secondes.`
  return `Redémarrage refusé (claude-helper profile restart, code ${out.exitCode}) : ${said || 'sans message'}.`
}
