import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'
import { findRolesDir, focusGroup, roleLabel, roles, rolesOf, titleOf } from './cards'
import { refreshDirectory, searchRoles } from './directory'
import { findDirGroup } from './groups'
import { loadIdentity, setGroup, setName, syncGroup } from './identity'
import { MAIL_HEAD, WAKE, sendMail, threshold, wakeOf } from './mail'
import { closeGroup, goTo, isStopping, openGroup } from './open'
import { entries, isAlive, stateOf, waitingList, who, writeEntry } from './registry'
import { archiveRole, chooseRole, currentRoleText, ficheText, readRole, refreshFiche, rolesText, takeRole } from './roles'
import { G, ROLE_TOOL, S, T, TASK_TOOL, TODO_TOOL, WRITE_TOOL } from './state'
import type { Entry } from './state'
import { statusRow, showStatus } from './status'
import { MINE_SHOWN, answerTask, bandAct, personSays, refreshTasks, signalWaiting, taskOwner, taskTool, tasksPath, todoTool, turnEnds } from './tasks'
import { where } from './terminal'
import { cardText, grouped, listText } from './texts'
import { tick } from './tick'
import { checkMemory, memoryDir, memoryReport, type MemoryReport } from './memory'
import { clip, cut, hhmm, key, launchArgs, plain } from './util'

// Au-delà, le bandeau montre une réponse réduite, avec « 8. Voir tout ».
const BAND_MAX = 1200

// Mod « session » : chaque session Claude Code a un nom, un rôle et un groupe,
// attachés à son identifiant (ils survivent à la reprise et au résumé).
// - Le nom : celui de /rename, par lequel les autres sessions la trouvent.
// - Le rôle : sa fiche « <rôle>.md », dans un dossier « .claude/roles » (ceux
//   trouvés en remontant depuis son dossier, et ceux que nomment les groupes),
//   envoyée comme un fichier d'instructions et renvoyée quand elle change sur
//   disque. /role propose les fiches de son groupe et les transverses.
// - Le groupe : celui dont le fichier (~/.claude/groups/<groupe>.md) nomme son
//   rôle, avec l'arbre de supervision et ce que le poste ajoute à chaque fiche ;
//   sans rôle groupé, celui du dossier (« .claude/session.json », { "group": "<nom>" },
//   cherché en remontant), sinon celui de sa fenêtre, nommée ; un onglet ouvert dedans le rejoint.
// Le terminal n'est connu que par un adaptateur, un exécutable externe
// (SESSION_TERMINAL, sinon terminals/default, le terminal du poste, qui passe à
// terminals/kitty dans kitty) : il dit où tourne la session et sait ouvrir un onglet
// ou le fermer. Sans lui, le mod
// marche sans fenêtres : pas de groupe automatique, la commande de reprise à la place.
// Registre commun : ~/.local/state/claude-pool/sessions/<id>.json.
// /me : voir et modifier les trois (/session est une commande de Claude Code). /sessions : chercher, aller à une
// session ouverte, rouvrir une session ou un groupe fermé.
// Ce fichier branche les hooks et dessine les panneaux (seul à lire et écrire les
// atomes) ; le reste vit dans un module par responsabilité : state, util, terminal,
// groups, cards, directory, roles, tasks, registry, mail, identity, status, tick, open, texts.

const BEAT_MS = 5000
const CARD = 'session'
const LIST = 'sessions'
const ROLE_PANE = 'role'
const filter = atom({ plugin: 'session', key: 'filter' } as const, '', { shape: 'filter-1' })
const view = atom({ plugin: 'session', key: 'view' } as const, 'card', { shape: 'view-1' })
const search = atom({ plugin: 'session', key: 'search' } as const, '', { shape: 'search-1' })
// Le choix du rôle montre tous les groupes, et non le seul groupe de la session.
const everyRole = atom({ plugin: 'session', key: 'everyRole' } as const, false, { shape: 'every-role-1' })
// Les fichiers d'instructions envoyés au dernier tour, dans l'ordre (prompt.context) : la pile que /role montre.
let injected: { path: string; kind: string; content: string; parent?: string }[] = []


// ---------- Panneaux ----------

async function closePane($: any, id: string) {
  await $.ui.close({ id })
  await update($, filter, () => '')
  await update($, view, () => 'card')
  await update($, everyRole, () => false)
}

async function pickRole($: any, pane: string, name: string) {
  await closePane($, pane)
  const text = await chooseRole($, name)
  if (text) $.ui.toast(text.split('\n')[0])
}

async function pickGroup($: any, name: string) {
  const clean = name.trim()
  if (!clean) return
  await closePane($, CARD)
  $.ui.toast(await setGroup($, clean))
}

async function leaveGroup($: any) {
  await closePane($, CARD)
  $.ui.toast(await setGroup($, undefined))
}

async function rename($: any, name: string) {
  await setName($, name)
  $.ui.toast(`Nom : ${name.trim()}`)
}

async function pickSession($: any, entry: Entry) {
  await $.ui.close({ id: LIST })
  await update($, search, () => '')
  $.ui.toast(await goTo($, entry))
}

async function pickGroupRow($: any, group: string) {
  await $.ui.close({ id: LIST })
  await update($, search, () => '')
  $.ui.toast(await openGroup($, group))
}

// Le choix d'un rôle, dans le panneau /role ou dans /me : les fiches du groupe
// de la session et les transverses ; « tous les groupes » montre le reste.
async function rolePicker($: any, e: any, pane: string) {
  const { Box, Text, Input, Button } = $.ui.resolve(e)
  const typed = await read($, filter)
  const isEvery = await read($, everyRole)
  const all = await roles($)
  const focus = focusGroup(all)
  const mine = rolesOf(all, focus)
  const base = isEvery ? all : mine
  const shown = base.filter(one => key(one.name).includes(key(typed)))
  const room = Math.max(1, (e.viewport?.rows ?? 24) - 8)
  const exact = all.find(one => key(one.name) === key(typed.trim()))
  const isNew = typed.trim() && !exact
  const others = all.length - mine.length
  return (
    <Box flexDirection="column">
      <Text dimColor>{S.fiche ? `Rôle actuel : ${roleLabel(S.fiche)}` : 'Pas de rôle'}{S.rolesDir ? ` · ${S.rolesDir}` : ' · aucun dossier .claude/roles'}</Text>
      <Input key="role" label="Rôle" placeholder="filtrer, ou nom d'un nouveau rôle" autoFocus submitLabel={isNew ? 'créer' : 'prendre'}
        value={typed}
        onInput={(value: string) => void update($, filter, () => value)}
        onSubmit={(value: string) => void pickRole($, pane, exact ? exact.name : shown.length === 1 && !isNew ? shown[0]!.name : value)} />
      {shown.slice(0, room).map(one => (
        <Button key={`role:${one.path}`} plain onPress={() => pickRole($, pane, one.name)}>
          {one.name}<Text dimColor>{one.group ? (isEvery || !focus ? ` · ${one.group}` : '') : ' · transverse'}{S.fiche?.path === one.path ? ' (actuel)' : ''}</Text>
        </Button>
      ))}
      {shown.length > room && <Text dimColor>… {shown.length - room} autres : tape pour filtrer</Text>}
      {focus && others > 0 && (
        <Button key="role:every" plain onPress={() => update($, everyRole, () => !isEvery)}>
          <Text dimColor>{isEvery ? `▸ seulement le groupe « ${focus} »` : `▸ tous les groupes (${others} de plus)`}</Text>
        </Button>
      )}
      {isNew && <Text color="warning">Entrée : créer la fiche « {typed.trim()} »{focus ?? S.dirGroup ? ` dans le groupe « ${focus ?? S.dirGroup} »` : ''}</Text>}
      {pane === ROLE_PANE && (
        <Box gap={2}>
          <Button key="role:stack" plain onPress={() => update($, view, () => 'stack')}>
            <Text dimColor>▸ consignes injectées : {stackSummary()}</Text>
          </Button>
          <Button key="role:memory" plain onPress={() => openMemory($)}><Text dimColor>▸ mémoire</Text></Button>
        </Box>
      )}
    </Box>
  )
}

// Ouvre un fichier d'instructions (fiche, CLAUDE.md) dans l'éditeur du bureau, détaché ;
// la session le relit dès qu'il est enregistré.
// Seulement un fichier Markdown, lien résolu : le gestionnaire par défaut d'un autre
// type (un fichier importé par @) pourrait exécuter quelque chose.
async function editFile($: any, path: string) {
  const real = (await $.process.run(['realpath', '--', path])).stdout.trim()
  if (!path.endsWith('.md') || !real.endsWith('.md')) {
    $.ui.toast(`${path} n'est pas un fichier Markdown : pas d'ouverture.`)
    return
  }
  const out = await $.process.run(['setsid', '-f', 'xdg-open', real])
  $.ui.toast(out.exitCode === 0 ? `${path.replace(S.home, '~')} ouvert dans l'éditeur : la session le relit dès qu'il est enregistré.` : `Ouverture refusée : ${out.stderr.trim()}`)
}

// Les fichiers que le mod écrit lui-même (annuaire, tâches) : réécrits sans cesse, pas à modifier à la main.
function isEditable(path: string) {
  return path.endsWith('.md') && !path.endsWith('/_DIRECTORY.md') && !path.startsWith(`${S.base}/`)
}

// La fiche du rôle en place, en pleine largeur, et ce qu'on peut en faire.
async function ficheView($: any, e: any) {
  const { Box, Text, Button } = $.ui.resolve(e)
  const fiche = S.fiche!
  return (
    <Box flexDirection="column">
      <Text dimColor>{titleOf(fiche)} · {fiche.group ? `groupe ${fiche.group}` : 'transverse'} · {fiche.path}</Text>
      <Box gap={2}>
        <Button key="fiche:edit" plain autoFocus onPress={() => editFile($, S.fiche!.path)}>✎ modifier</Button>
        <Button key="fiche:other" plain onPress={() => update($, view, () => 'role')}><Text dimColor>▸ changer de rôle</Text></Button>
        <Button key="fiche:stack" plain onPress={() => update($, view, () => 'stack')}><Text dimColor>▸ consignes injectées : {stackSummary()}</Text></Button>
        <Button key="fiche:memory" plain onPress={() => openMemory($)}><Text dimColor>▸ mémoire</Text></Button>
      </Box>
      <Text>{fiche.text}</Text>
    </Box>
  )
}

function stackSummary() {
  if (!injected.length) return 'connues au prochain tour'
  const chars = injected.reduce((sum, one) => sum + one.content.length, 0)
  return `${injected.length} fichiers, ${Math.round(chars / 1000)} k caractères`
}

// La pile des fichiers d'instructions envoyés au dernier tour ; un fichier choisi se lit en entier.
async function stackView($: any, e: any, current: string) {
  const { Box, Text, Button } = $.ui.resolve(e)
  const rows = Math.max(5, (e.viewport?.rows ?? 24) - 6)
  const back = (to: string, label: string) => (
    <Button key={`stack:back:${to}`} plain onPress={() => update($, view, () => to)}><Text dimColor>◂ {label}</Text></Button>
  )
  const open = current.startsWith('file:') ? injected.find(one => one.path === current.slice(5)) : undefined
  if (open) {
    return (
      <Box flexDirection="column">
        <Text dimColor>{open.kind} · {open.path}{open.parent ? ` · importé par ${open.parent}` : ''} · {open.content.length} car.</Text>
        <Box gap={2}>
          {isEditable(open.path) && <Button key="stack:edit" plain autoFocus onPress={() => editFile($, open.path)}>✎ modifier</Button>}
          {back('stack', 'la pile')}
        </Box>
        <Text>{open.content}</Text>
      </Box>
    )
  }
  return (
    <Box flexDirection="column">
      <Text dimColor>Envoyés au dernier tour, dans l'ordre : {stackSummary()}</Text>
      {injected.slice(0, rows).map(one => (
        <Button key={`stack:${one.path}`} plain onPress={() => update($, view, () => `file:${one.path}`)}>
          {one.path.replace(S.home, '~')}<Text dimColor> · {one.kind}{one.parent ? ' · importé' : ''} · {Math.round(one.content.length / 100) / 10} k</Text>
        </Button>
      ))}
      {back('card', S.fiche ? 'la fiche' : 'le choix du rôle')}
    </Box>
  )
}

// La mémoire de la session, lue par drift-lint à l'ouverture de la vue (pas à chaque dessin).
let memory: MemoryReport | { error: string } | undefined

async function openMemory($: any) {
  const dir = memoryDir(injected)
  try {
    memory = dir ? await memoryReport($, dir) : { error: injected.length ? 'Pas de mémoire chargée pour cette session (aucun MEMORY.md).' : 'Connue au prochain tour.' }
  } catch (err) {
    memory = { error: String((err as Error).message ?? err) }
  }
  await update($, view, () => 'memory')
  $.ui.invalidate('ui.render')
}

const LEVEL = { error: '✗', warn: '⚠' } as const

// Les fichiers de mémoire, du plus lourd au plus léger, et ce que drift-lint y relève ;
// un fichier s'ouvre dans l'éditeur. Le nettoyage guidé : skill session:memory.
async function memoryView($: any, e: any) {
  const { Box, Text, Button } = $.ui.resolve(e)
  const room = Math.max(6, (e.viewport?.rows ?? 24) - 8)
  const back = (
    <Box gap={2}>
      <Button key="memory:refresh" plain onPress={() => openMemory($)}><Text dimColor>↻ relire</Text></Button>
      <Button key="memory:back" plain onPress={() => update($, view, () => 'card')}><Text dimColor>◂ {S.fiche ? 'la fiche' : 'le choix du rôle'}</Text></Button>
    </Box>
  )
  if (!memory || 'error' in memory) return <Box flexDirection="column"><Text>{memory?.error ?? 'Pas encore lue.'}</Text>{back}</Box>
  const total = memory.files.reduce((sum, one) => sum + one.size, 0)
  const index = memory.files.find(one => one.name === 'MEMORY.md')
  const findings = memory.findings.slice(0, Math.ceil(room / 2))
  return (
    <Box flexDirection="column">
      <Text dimColor>{memory.dir.replace(S.home, '~')} · {memory.files.length} fichiers, {Math.round(total / 1024)} Ko · index {index ? Math.round(index.size / 100) / 10 : 0} k, relu à chaque session</Text>
      {S.memoryWarn && <Text color="warning">⚠ {S.memoryWarn}</Text>}
      {memory.findings.length ? (
        <Box flexDirection="column">
          <Text bold>drift-lint : {memory.findings.length} signalement(s)</Text>
          {findings.map((one, i) => (
            <Text key={`finding:${i}`} wrap="truncate-end"><Text color={one.level === 'error' ? 'error' : 'warning'}>{LEVEL[one.level]} {one.category}</Text> {one.file} : {one.message}</Text>
          ))}
          {memory.findings.length > findings.length && <Text dimColor>… {memory.findings.length - findings.length} autres : drift-lint memory {memory.dir}</Text>}
        </Box>
      ) : <Text color="success">✓ drift-lint : rien à signaler</Text>}
      <Text bold>Fichiers (✎ ouvre dans l'éditeur)</Text>
      {memory.files.slice(0, room - findings.length).map(one => (
        <Button key={`memory:${one.name}`} plain onPress={() => editFile($, one.path)}>
          {one.name}<Text dimColor> · {Math.round(one.size / 100) / 10} k</Text>
        </Button>
      ))}
      <Text dimColor>Nettoyer avec l'agent : /session:memory</Text>
      {back}
    </Box>
  )
}

async function groupPicker($: any, e: any) {
  const { Box, Text, Input, Button } = $.ui.resolve(e)
  const typed = await read($, filter)
  const now = await $.clock.now()
  const all = await entries($)
  const groups = [...new Set(all.map(one => one.group).filter((one): one is string => !!one))].sort((a, b) => a.localeCompare(b, 'fr'))
  const shown = groups.filter(one => key(one).includes(key(typed)))
  const isNew = typed.trim() && !groups.some(one => key(one) === key(typed.trim()))
  return (
    <Box flexDirection="column">
      <Text dimColor>{S.group ? `Groupe actuel : ${S.group}` : 'Pas de groupe'} · le groupe s'applique à toute la fenêtre</Text>
      <Input key="group" label="Groupe" placeholder="filtrer, ou nom d'un nouveau groupe" autoFocus submitLabel={isNew ? 'créer' : 'rejoindre'}
        value={typed}
        onInput={(value: string) => void update($, filter, () => value)}
        onSubmit={(value: string) => void pickGroup($, shown.length === 1 && !isNew ? shown[0]! : value)} />
      {shown.map(one => {
        const alive = all.filter(entry => entry.group === one && isAlive(entry, now)).length
        return (
          <Button key={`group:${one}`} plain onPress={() => pickGroup($, one)}>
            {one}<Text dimColor> · {alive} ouverte(s){S.group === one ? ' (actuel)' : ''}</Text>
          </Button>
        )
      })}
      {S.group && <Button key="group:-" plain onPress={() => leaveGroup($)}>(aucun groupe)<Text dimColor> · sortir la fenêtre de « {S.group} »</Text></Button>}
      {isNew && <Text color="warning">Entrée : créer le groupe « {typed.trim()} »</Text>}
    </Box>
  )
}

async function cardPane($: any, e: any) {
  const { Box, Text, Input, Button } = $.ui.resolve(e)
  return (
    <Box flexDirection="column">
      <Input key="name" label="Nom : " value={S.name ?? ''} placeholder="nom de la session" autoFocus submitLabel="renommer"
        onSubmit={(value: string) => void rename($, value)} />
      <Button key="to-role" plain onPress={() => update($, view, () => 'role')}>
        Rôle : {S.fiche?.name ?? S.role ?? '(aucun)'}<Text dimColor>  ▸ changer</Text>
      </Button>
      <Button key="to-group" plain onPress={() => update($, view, () => 'group')}>
        Groupe : {S.group ?? '(aucun)'}<Text dimColor>  ▸ changer</Text>
      </Button>
      <Text dimColor>Profil {S.profile} · {S.cwd}{S.term ? ` · onglet ${S.term.order + 1}` : ''} · id {S.sid.slice(0, 8)}</Text>
      <Text dimColor>/sessions : toutes les sessions · Échap : fermer</Text>
    </Box>
  )
}

async function listPane($: any, e: any) {
  const { Box, Text, Input, Button } = $.ui.resolve(e)
  const typed = await read($, search)
  const now = await $.clock.now()
  const groups = await grouped($, typed)
  // La liste tient dans le panneau, une ligne par entrée : les flèches passent
  // alors d'une ligne à l'autre au lieu de faire défiler le corps.
  const room = Math.max(3, (e.props?.scroll?.bodyRows ?? (e.viewport?.rows ?? 30) - 4) - 3)
  const width = Math.max(20, (e.props?.bodyColumns ?? 80) - 2)
  const cut = (head: string, tail: string) => tail.slice(0, Math.max(0, width - head.length))
  const rows: any[] = []
  let hidden = 0
  const waiting = (await waitingList($)).filter(one => one.sid !== S.sid &&
    (!typed.trim() || [one.name, one.role, one.group, one.cwd].some(field => field && key(field).includes(key(typed.trim())))))
  const first: Entry | undefined = waiting[0] ?? groups.flatMap(([, list]) => list).find(one => one.sid !== S.sid)
  if (waiting.length) {
    rows.push(<Text key="w:-" bold color="warning">T'attendent ({waiting.length})</Text>)
    for (const one of waiting) {
      if (rows.length >= room) { hidden++; continue }
      const head = `  ${who(one)}`
      rows.push(
        <Button key={`w:${one.sid}`} plain onPress={() => pickSession($, one)}>
          {head}<Text dimColor>{cut(head, `  ${stateOf(one, now)}${one.group ? ` · ${one.group}` : ''}`)}</Text>
        </Button>,
      )
    }
  }
  for (const [group, list] of groups) {
    const alive = list.filter(one => isAlive(one, now)).length
    if (rows.length < room) {
      rows.push(group
        ? <Button key={`g:${group}`} plain onPress={() => pickGroupRow($, group)}>
            <Text bold>{group}</Text><Text dimColor>{cut(group, ` · ${alive} ouverte(s), ${list.length - alive} fermée(s)`)}</Text>
          </Button>
        : <Text key="g:-" bold dimColor>sans groupe</Text>)
    }
    for (const one of list) {
      if (rows.length >= room) { hidden++; continue }
      const head = `  ${who(one)}`
      const tail = `${one.role && one.role !== one.name ? ` (rôle ${one.role})` : ''}  ${stateOf(one, now)}${one.sid === S.sid ? ' · ici' : ''} · ${one.cwd.replace(/^\/data\/(missions\/)?/, '')}`
      rows.push(
        <Button key={`s:${one.sid}`} plain onPress={() => pickSession($, one)}>
          {head}<Text dimColor>{cut(head, tail)}</Text>
        </Button>,
      )
    }
  }
  return (
    <Box flexDirection="column">
      <Input key="search" label="Chercher : " placeholder="nom, rôle, groupe ou dossier" autoFocus value={typed}
        onInput={(value: string) => void update($, search, () => value)}
        onSubmit={() => void (first && pickSession($, first))} />
      {rows}
      {hidden > 0 && <Text dimColor>… {hidden} autres : tape pour filtrer</Text>}
      <Text dimColor>{cut('', '↑↓ choisir · Entrée : aller (rouvrir si fermée) · Échap : fermer')}</Text>
    </Box>
  )
}

// ---------- Hooks ----------

// Les clés que l'appel d'un outil porte à côté de ses paramètres (ToolCallInput).
const CALL_KEYS = ['tool', 'tool_use_id', 'agentId', 'requestMeta']

// Un paramètre que l'outil ne connaît pas (une session qui garde une ancienne
// liste d'outils, par exemple) est refusé en le disant, jamais ignoré.
function checkParams(e: any, tool: string, own: string[]) {
  const unknown = Object.keys(e).filter(one => !CALL_KEYS.includes(one) && !own.includes(one))
  if (unknown.length) throw new Error(`Paramètre inconnu pour l'outil ${tool} : ${unknown.join(', ')}. Ses paramètres : ${own.join(', ')}.`)
}

// Un battement à la fois. Suspendu plus de BEAT_STUCK_MS (un appel qui attendrait
// la fin d'un tour), il est signalé une fois : la session paraîtrait fermée au registre.
const BEAT_STUCK_MS = 60000
// Le processus Claude Code de la session : le parent des commandes que le mod lance.
async function claudePid($: any): Promise<number> {
  const out = await $.process.run(['sh', '-c', 'echo $PPID; tr "\\0" " " < /proc/$PPID/cmdline'])
  const [pid, command = ''] = out.stdout.split('\n')
  if (out.exitCode !== 0 || !/claude/.test(command)) throw new Error(`processus de la session introuvable (${out.stderr.trim() || command})`)
  return Number(pid)
}

let isBeating = false
let beatSince = 0
let isStuckTold = false
async function beat($: any) {
  const now = await $.clock.now()
  if (isBeating) {
    if (now - beatSince > BEAT_STUCK_MS && !isStuckTold) {
      isStuckTold = true
      await tickFailed($, new Error(`battement suspendu depuis ${Math.round((now - beatSince) / 1000)} s à l'étape ${S.tickStep ?? '?'} : la session paraît fermée au registre`))
    }
    return
  }
  isBeating = true
  isStuckTold = false
  beatSince = now
  await tick($).catch((err: any) => tickFailed($, err)).finally(() => { isBeating = false })
}
let lastTickError = ''
async function tickFailed($: any, err: any) {
  const text = String(err?.stack ?? err).slice(0, 2000)
  const line = JSON.stringify({ t: await $.clock.now(), sid: S.sid, error: text })
  await $.process.run(['sh', '-c', 'printf "%s\\n" "$1" >> "$2"', 'sh', line, `${S.base}/errors.log`])
  if (text === lastTickError) return
  lastTickError = text
  $.ui.toast(`session : le battement a échoué (${(text.split('\n')[0] ?? '').slice(0, 160)})`)
}


export const register: Register = on => {
  // Un battement qui échoue ne se tait pas : l'erreur va au journal du poste, et une
  // fois par message différent en toast, sans quoi la session cesse d'être vue ouverte en silence.
  on('session.start', async ($, e, next) => {
    S.home = (await $.env.get('HOME')) ?? ''
    S.base = `${S.home}/.local/state/claude-pool`
    S.pid = await claudePid($)
    S.sid = await $.session.id()
    S.cwd = await $.session.root()
    S.profile = ((await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${S.home}/.claude`).replace(/^.*\/\.claude-?/, '') || 'claude'
    S.transcript = (await $.session.info()).transcriptPath ?? ''
    S.rolesDir = await findRolesDir($)
    S.dirGroup = await findDirGroup($)
    G.groupsDir = ((await $.env.get('SESSION_GROUPS_DIR')) || `${S.home}/.claude/groups`).replace(/\/$/, '')
    const args = await launchArgs($)
    S.isOneShot = args.includes('-p') || args.includes('--print')
    S.isBackground = (await $.env.get('CLAUDE_CODE_SESSION_KIND')) === 'bg'
    WAKE.maxOpen = threshold('SESSION_WAKE_MAX_OPEN', await $.env.get('SESSION_WAKE_MAX_OPEN'), 35)
    WAKE.minFreeGb = threshold('SESSION_WAKE_MIN_FREE_GB', await $.env.get('SESSION_WAKE_MIN_FREE_GB'), 4)
    const background = (await $.env.get('SESSION_WAKE_BACKGROUND')) ?? 'on'
    if (background !== 'on' && background !== 'off') throw new Error(`SESSION_WAKE_BACKGROUND=${background} : on ou off`)
    WAKE.isBackgroundOn = background === 'on'
    await loadIdentity($)
    S.isStarted = true
    S.group = S.dirGroup ?? S.group
    await $.command.register({ name: 'me', description: 'Cette session : nom, rôle, groupe (voir, modifier)' })
    await $.command.register({ name: 'sessions', description: 'Toutes les sessions : chercher, rouvrir', argumentHint: '[recherche]' })
    await $.command.register({ name: 'role', description: 'Le rôle de cette session : /role <nom>, ou /role pour choisir', argumentHint: '<nom>' })
    await $.command.register({ name: 'group', description: 'Le groupe de cette fenêtre : /group <nom> | open <nom> | close [--force] | - (aucun)', argumentHint: '[<nom> | open <nom> | close | -]' })
    // Les noms des outils (WRITE_TOOL, ROLE_TOOL, TODO_TOOL, TASK_TOOL de state.ts) sont écrits ici en
    // toutes lettres : le contrôle du mod veut lire dans ce fichier ce que $.tool.register déclare.
    await $.tool.register({
      name: 'send',
      isDeferred: false,
      description: 'Écrit à une autre session Claude Code de ce poste, désignée par son rôle (l\'identifiant de sa fiche, celui de l\'annuaire), ou, pour une session sans rôle, par son identifiant (ses 8 premiers caractères, /sessions), même fermée : '
        + 'le message attend dans sa boîte et elle le lit comme un tour dès qu\'elle est ouverte et libre. wake rouvre une session fermée pour qu\'elle le lise tout de suite : "tab" dans un onglet de la fenêtre de son groupe' + (WAKE.isBackgroundOn ? ', "background" en arrière-plan sans fenêtre (une tâche ponctuelle : compte rendu, brouillon)' : '') + ' ; au-delà de ' + WAKE.maxOpen + ' sessions ouvertes ou sous ' + WAKE.minFreeGb + ' Go de mémoire libre, le réveil est remis à plus tard et part seul dès que le poste repasse sous ces seuils. Réveillée, elle se referme seule après 30 min sans activité si personne ne la reprend : ne réveille que pour un travail qui ne peut pas attendre. '
        + 'Écris le message nu, sans en-tête « X → Y » ni signature : le mod dit qui l\'envoie. La destinataire répond avec cet outil. '
        + 'À préférer à SendMessage dès que la destinataire peut être fermée.',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Rôle de la session destinataire (ex. « ol cto »), ou identifiant d\'une session sans rôle (ex. « 0c2908b1 ») ; jamais son nom, libre et changeant' },
          message: { type: 'string', description: 'Le message, lisible sans le contexte de cette session' },
          wake: WAKE.isBackgroundOn
            ? { type: 'string', enum: ['tab', 'background'], description: 'Rouvrir la destinataire si elle est fermée : "tab" dans un onglet, "background" en arrière-plan (absent : non, elle lira à sa réouverture)' }
            : { type: 'string', enum: ['tab'], description: 'Rouvrir la destinataire si elle est fermée, dans un onglet (absent : non, elle lira à sa réouverture)' },
        },
        required: ['to', 'message'],
      },
    })
    await $.tool.register({
      name: 'role',
      isDeferred: false,
      description: 'Les rôles des sessions du poste : prendre le sien (name), chercher qui tient quoi (search), lire une fiche (read). '
        + 'Le rôle de cette session (sa fiche .claude/roles/[<groupe>/]<rôle>.md, chargée comme consigne, indépendante du nom de la session). '
        + 'Sans nom : le rôle en place et les fiches disponibles. Avec un nom : prend ce rôle ; changer de rôle demande l\'accord de la personne. '
        + 'Fiche absente : l\'outil dit où l\'écrire, à rédiger avec la personne avant de rappeler l\'outil.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Nom du rôle à prendre (ex. « ol cto ») ; vide pour voir le rôle en place et les fiches' },
          search: { type: 'string', description: 'Au lieu de prendre un rôle : les rôles de tous les groupes dont le nom, le groupe ou la phrase contient ce texte (« * » : tous), avec leur état (ouverte, fermée, personne)' },
          read: { type: 'string', description: 'Au lieu de prendre un rôle : le texte entier de la fiche de ce rôle' },
          archive: { type: 'string', description: 'Au lieu de prendre un rôle : archive ce rôle (la personne confirme) ; sa session ne s\'ouvre plus, ne se réveille plus, ne reçoit plus de messages ; sa fiche est gardée' },
          unarchive: { type: 'string', description: 'Au lieu de prendre un rôle : remet ce rôle archivé en service (la personne confirme)' },
        },
      },
    })
    await $.tool.register({
      name: 'task',
      isDeferred: false,
      description: 'Tes tâches, remises sous tes yeux à chaque tour ; celles que tu crées s\'affichent au-dessus de l\'invite de la personne, ses messages non. '
        + 'Chaque message qu\'elle tape y entre comme demande, et se ferme seul à la fin du tour qui y répond s\'il est encore à faire. '
        + 'Un travail qui dure : découpe-le en tâches (create), à l\'impératif et dans tes mots, passe chacune en cours puis faite (completed) ; dropped si tu y renonces. '
        + 'Ce que tu attends de la personne : l\'outil ' + TASK_TOOL + ', pas celui-ci. create, update, list, get.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['create', 'update', 'list', 'get'], description: 'Défaut : list' },
          id: { type: 'number', description: 'update, get : le numéro' },
          subject: { type: 'string', description: 'create : la tâche en une ligne, à l\'impératif, lisible par la personne sans le fil' },
          description: { type: 'string', description: 'create : le détail, si besoin' },
          status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'dropped'], description: 'create (défaut pending), update' },
          result: { type: 'string', description: 'update : ce qui a été fait, ou pourquoi tu y renonces' },
        },
      },
    })
    await $.tool.register({
      name: 'ask',
      isDeferred: false,
      description: 'Ce que tu veux de la personne sans t\'arrêter : une question qui peut attendre (ask, avec les 2 ou 3 réponses que tu proposes, la recommandée d\'abord), '
        + 'ou ce qu\'elle doit lire et n\'a sans doute pas vu (tell). Affiché dans un bandeau au-dessus de son invite jusqu\'à ce qu\'elle y réponde ; sa réponse t\'arrive comme un message. '
        + 'Urgent, ou tu ne peux plus avancer sans elle : AskUserQuestion. Tes propres tâches : l\'outil ' + TODO_TOOL + '. '
        + 'Pour une autre session : l\'outil ' + WRITE_TOOL + '. close : retirer ce qui n\'a plus lieu d\'être ; list : ce qui l\'attend.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['ask', 'tell', 'close', 'list'], description: 'Défaut : list' },
          subject: { type: 'string', description: 'ask, tell : le sujet, en une ligne' },
          text: { type: 'string', description: 'Lu par la personne hors contexte, au-dessus de son invite : des mots qu\'elle comprend sans le fil, sans jargon. ask : ta question ; tell : ce qu\'elle doit lire ; close : pourquoi, si utile' },
          options: { type: 'array', items: { type: 'string' }, description: 'ask : 2 ou 3 réponses courtes, la recommandée d\'abord' },
          id: { type: 'number', description: 'close : le numéro' },
        },
      },
    })
    // Le battement ne tient pas dans le budget de 10 s du démarrage : un premier battement
    // lent (grosses conversations, beaucoup de sessions) le faisait couper, et la session
    // restait sans battement jusqu'à sa relance. Il part à côté, un seul à la fois.
    $.clock.every(BEAT_MS, () => void beat($))
    void beat($)
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    S.doneAt = undefined
    S.askingSince = undefined
    S.isMailTurn = MAIL_HEAD.test(String((e as any).text ?? ''))
    // Un tour de la personne : la session réveillée est reprise, elle reste ouverte.
    if (!S.isMailTurn) S.wokenAt = undefined
    const kind = (e as any).origin?.kind
    // « 0. Autre réponse » : le message tapé répond à la question du bandeau, ce n'est pas une nouvelle demande.
    const typed = String((e as any).text ?? '').trim()
    if (T.otherFor !== undefined && (kind === 'composer' || kind === 'bridge') && !(e as any).command && typed && !typed.startsWith('/')) {
      const id = T.otherFor
      T.otherFor = undefined
      const said = await answerTask($, id, typed)
      $.ui.invalidate('ui.render')
      if (said) return next({ ...e, text: `La personne a répondu sur ta tâche, depuis le bandeau :\n${said}` } as any)
    }
    // Une fois tapé par la personne, le tour reste le sien jusqu'à sa fin, même si une
    // notification (tâche de fond, sous-agent) s'insère ensuite : ses demandes s'y ferment.
    const isPerson = (kind === 'composer' || kind === 'bridge') && !S.isMailTurn && !(e as any).isMeta && !(e as any).command
    T.isPersonTurn = T.isPersonTurn || isPerson
    if (isPerson && !S.isOneShot) await personSays($, String((e as any).text ?? '')).catch(err => $.ui.toast(`session, tâches : ${err?.message ?? err}`))
    await refreshFiche($).catch(() => undefined)
    return next(e)
  })

  // Une demande faite à la personne : Claude Code ne notifie une autorisation
  // ou une question que s'il l'attend vraiment d'elle (pas celles que le mode
  // auto ou le classifieur règlent seuls). L'inactivité n'en est pas une.
  on('classic.Notification' as any, async ($: any, e: any, next: any) => {
    const kind = String(e.notification_type ?? e.message ?? '')
    if (/permission|elicitation/i.test(kind) && !S.askingSince) {
      S.askingSince = await $.clock.now()
      await writeEntry($).catch(() => undefined)
    }
    return next(e)
  })

  // Une question ou un plan posés à la personne : la session l'attend jusqu'à
  // la réponse. Un outil fini : une autorisation demandée a reçu sa réponse.
  on('tool.call', async ($, e, next) => {
    const isAsking = e.tool === 'AskUserQuestion' || e.tool === 'ExitPlanMode'
    S.askingSince = isAsking ? await $.clock.now() : undefined
    await writeEntry($).catch(() => undefined)
    const out = await next(e)
    // Fini : une autorisation demandée pour cet outil a reçu sa réponse.
    if (S.askingSince) {
      S.askingSince = undefined
      await writeEntry($).catch(() => undefined)
    }
    return out
  })

  on('tool.run', { tool: 'mcp__session__send' as any }, async ($, e: any) => {
    try {
      checkParams(e, WRITE_TOOL, ['to', 'message', 'wake'])
      return { result: await sendMail($, String(e.to ?? ''), String(e.message ?? ''), wakeOf(e.wake)) }
    } catch (err: any) {
      return { deny: err?.message ?? String(err) }
    }
  })

  on('tool.run', { tool: 'mcp__session__task' as any }, async ($, e: any) => {
    try {
      checkParams(e, TODO_TOOL, ['action', 'id', 'subject', 'description', 'status', 'result'])
      return { result: await todoTool($, e) }
    } catch (err: any) {
      return { deny: err?.message ?? String(err) }
    }
  })
  on('tool.run', { tool: 'mcp__session__ask' as any }, async ($, e: any) => {
    try {
      checkParams(e, TASK_TOOL, ['action', 'id', 'subject', 'text', 'options'])
      return { result: await taskTool($, e) }
    } catch (err: any) {
      return { deny: err?.message ?? String(err) }
    }
  })

  on('tool.run', { tool: 'mcp__session__role' as any }, async ($, e: any) => {
    try {
      checkParams(e, ROLE_TOOL, ['name', 'search', 'read', 'archive', 'unarchive'])
      if (e.search !== undefined) return { result: await searchRoles($, String(e.search)) }
      if (e.read !== undefined) return { result: await readRole($, String(e.read)) }
      if (e.archive !== undefined) return { result: await archiveRole($, String(e.archive), true) }
      if (e.unarchive !== undefined) return { result: await archiveRole($, String(e.unarchive), false) }
      return { result: await takeRole($, String(e.name ?? '')) }
    } catch (err: any) {
      return { deny: err?.message ?? String(err) }
    }
  })

  on('prompt.context', async ($, e, next) => {
    const out = await next(e)
    await refreshFiche($)
    await refreshDirectory($)
    await refreshTasks($)
    // La fiche de la session, l'annuaire de son groupe et ses tâches, chacun s'il existe.
    const added: { path: string; kind: 'user'; content: string }[] = []
    if (S.fiche) added.push({ path: S.fiche.path, kind: 'user', content: ficheText() })
    if (G.directory) added.push({ path: G.directory.path, kind: 'user', content: G.directory.text })
    if (T.tasksText) added.push({ path: tasksPath(taskOwner()).replace(/\.json$/, '.md'), kind: 'user', content: T.tasksText })
    const below: readonly any[] = out.instructionFiles ?? e.instructionFiles ?? []
    const files = [...below.filter((one: any) => !added.some(mine => mine.path === one.path)), ...added]
    injected = files.map((one: any) => ({ path: one.path, kind: one.kind, content: one.content, parent: one.parent }))
    await checkMemory($, injected)
    await showStatus($)
    return added.length ? { ...out, instructionFiles: files } : out
  })

  // Au travail : un tour de la session elle-même (pas d'un sous-agent) est en cours.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      S.busy = true
      await writeEntry($).catch(() => undefined)
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const out = await next(e)
    if (e.agentId === undefined) {
      S.busy = false
      S.askingSince = undefined
      // Un tour ouvert par le courrier d'une autre session a répondu à elle, pas à la personne.
      S.doneAt = e.reason === 'aborted' || S.isMailTurn ? undefined : await $.clock.now()
      S.lastTurnAt = await $.clock.now()
      await writeEntry($).catch(() => undefined)
      if (!S.isOneShot && e.reason !== 'aborted') {
        await turnEnds($, String(out.text ?? '')).catch(err => $.ui.toast(`session, tâches : ${err?.message ?? err}`))
        await signalWaiting($).catch(err => $.ui.toast(`session, SESSION_WAITING_CMD : ${err?.message ?? err}`))
      }
      T.isPersonTurn = false
    }
    return out
  })

  // Fermée : /exit, /clear, une reprise ailleurs, ou un signal hors extinction de
  // la machine. Pendant une extinction (ou si on ne peut pas le savoir), elle
  // reste « perdue » : ouverte à l'arrêt, à rouvrir.
  on('session.end', async ($, e, next) => {
    const isShutdown = e.reason === 'other' && (await isStopping($))
    await writeEntry($, isShutdown ? undefined : await $.clock.now()).catch(() => undefined)
    return next(e)
  })

  on('ui.render', { component: 'StatusLine' }, async ($, e, next) => {
    const row = statusRow($, e)
    if (!row) return next(e)
    const { Box } = $.ui.resolve(e)
    if (!e.props.text) return row
    return (
      <Box flexDirection="column">
        {await next(e)}
        {row}
      </Box>
    )
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const isRoleless = !S.fiche && !!S.rolesDir
    const task = T.band[T.bandAt]
    if (!isRoleless && !task && !T.mine.length) return next(e)
    const { Box, Text, Button, Input } = $.ui.resolve(e)
    const choices = task ? (task.status === 'to_you' ? (task.options ?? []) : ['Lu']) : []
    const act = (answer: string | undefined) => () => void bandAct($, task!.id, answer).catch(err => $.ui.toast(err.message))
    // Le texte en entier ; réduit (8. Voir tout) seulement s'il est long.
    const asked = task ? (task.description ?? task.subject) : ''
    // Une demande recouverte montre la réponse que la personne n'a pas vue, sinon ce qu'en dit la session.
    const said = task ? (task.status === 'to_read' && task.answer ? task.answer : task.result ?? '') : ''
    const isLong = !!task && (plain(asked).length > BAND_MAX / 2 || plain(said).length > BAND_MAX)
    const isFull = !!task && T.bandFullId === task.id
    const toggleFull = (id: number) => { T.bandFullId = T.bandFullId === id ? undefined : id; $.ui.invalidate('ui.render') }
    const toggleOther = (id: number) => { T.otherFor = T.otherFor === id ? undefined : id; $.ui.invalidate('ui.render') }
    return (
      <Box flexDirection="column">
        {T.mine.slice(0, MINE_SHOWN).map(one => (
          <Text key={`mine:${one.id}`} dimColor wrap="truncate-end">{one.status === 'in_progress' ? '◐' : '○'} {clip(one.subject, 150)}</Text>
        ))}
        {T.mine.length > MINE_SHOWN && <Text dimColor>  +{T.mine.length - MINE_SHOWN} à faire</Text>}
        {task && (
          <Box flexDirection="column" borderStyle="round" borderColor="warning" paddingX={1}>
            <Text dimColor wrap="truncate-end">{T.band.length > 1 ? `${T.bandAt + 1}/${T.band.length} t'attendent · ` : 'T\'attend · '}chiffre (invite vide) ou Maj+chiffre : choisir · 0 : autre réponse, tapée dans l'invite</Text>
            {task.isRequest
              ? <Text><Text bold>Ta demande</Text><Text dimColor> ({hhmm(task.createdAt)})</Text> : {isFull ? plain(asked) : cut(plain(asked), BAND_MAX / 2)}</Text>
              : <Text bold>{clip(task.subject, 300)}</Text>}
            {said && <Text><Text bold>{task.status === 'to_you' ? 'Sa question' : 'Sa réponse'}</Text> : {isFull ? plain(said) : cut(plain(said), BAND_MAX)}</Text>}
            <Box>
              {choices.map((label, at) => (
                <Button key={`band:${task.id}:${at}`} hotkey={String(at + 1)} label={`${at + 1}. ${label}`}
                  onPress={act(task.status === 'to_read' ? undefined : label)} />
              ))}
              <Button key="band:other" hotkey="0" label={T.otherFor === task.id ? '0. Annuler la réponse libre' : '0. Autre réponse'} onPress={() => toggleOther(task.id)} />
              {isLong && <Button key="band:full" hotkey="8" label={isFull ? '8. Réduire' : '8. Voir tout'} onPress={() => toggleFull(task.id)} />}
              {T.band.length > 1 && <Button key="band:next" hotkey="9" label="9. Suivante" onPress={() => { T.bandAt = (T.bandAt + 1) % T.band.length; $.ui.invalidate('ui.render') }} />}
            </Box>
            {T.otherFor === task.id && <Text color="warning">Ton prochain message dans l'invite part comme réponse à cette question (0 : annuler).</Text>}
            <Input key={`band:other:${task.id}`} label="Autre réponse" placeholder="texte libre, envoyé à la session (Entrée)"
              onSubmit={(value: string) => { if (value.trim()) void bandAct($, task.id, value.trim()).catch(err => $.ui.toast(err.message)) }} />
          </Box>
        )}
        {isRoleless && <Text color="warning">Pas de rôle : /role pour en choisir un, /me pour tout voir</Text>}
      </Box>
    )
  })


  on('command.run', { command: 'me' }, async $ => {
    await refreshFiche($)
    await update($, view, () => 'card')
    const opened = await $.ui.open({ id: CARD, title: 'Cette session', focus: true, closeOnEscape: true })
    if (opened.isPlaced) return { text: 'Fiche de la session ouverte (Échap pour fermer).', isTextDisplayOnly: true }
    return { text: await cardText($) }
  })


  on('command.run', { command: 'sessions' }, async ($, e) => {
    await update($, search, () => e.args.trim())
    const opened = await $.ui.open({ id: LIST, title: 'Sessions', focus: true, closeOnEscape: true })
    if (opened.isPlaced) return { text: 'Liste des sessions ouverte (Échap pour fermer).', isTextDisplayOnly: true }
    return { text: await listText($, e.args) }
  })

  // /role seul : la fiche du rôle en place, à modifier, ou le choix d'un rôle s'il n'y en a pas.
  // /role <nom> : ce rôle, ou créer sa fiche.
  on('command.run', { command: 'role' }, async ($, e) => {
    await refreshFiche($)
    const asked = e.args.trim()
    if (!asked) {
      await update($, view, () => 'card')
      const opened = await $.ui.open({ id: ROLE_PANE, title: S.fiche ? `Rôle « ${S.fiche.name} »` : 'Rôle de cette session', focus: true, closeOnEscape: true })
      if (opened.isPlaced) return { text: S.fiche ? 'Fiche du rôle ouverte (Échap pour fermer).' : 'Choisis ou tape un rôle (Échap pour fermer).', isTextDisplayOnly: true }
      return { text: S.fiche ? currentRoleText() : `Pas de rôle.\n\n${await rolesText($)}`, isTextDisplayOnly: true }
    }
    const text = await chooseRole($, asked)
    return S.fiche && key(S.fiche.name) === key(asked) ? { text, context: [ficheText()] } : { text }
  })

  on('command.run', { command: 'group' }, async ($, e) => {
    const [word = '', ...rest] = e.args.trim().split(/\s+/)
    const arg = rest.join(' ')
    S.term = await where($).catch(() => undefined)
    S.termAt = await $.clock.now()
    await syncGroup($)
    if (!word) return { text: S.group ? `Groupe « ${S.group} » :\n\n${await listText($, S.group)}` : 'Pas de groupe : /group <nom> nomme cette fenêtre.' }
    if (word === 'open') return { text: arg ? await openGroup($, arg) : 'Lequel ? /group open <nom>' }
    if (word === 'close') return { text: await closeGroup($, arg === '--force') }
    if (word === '-') return { text: await setGroup($, undefined) }
    return { text: await setGroup($, e.args.trim()) }
  })

  // « /role h… », « /group open h… » : les noms connus, espaces compris.
  on('prompt.autocomplete', async ($, e, next) => {
    const out = await next(e)
    const before = e.text.slice(0, e.cursor)
    const found = /^\/(role|group open|group) (.*)$/.exec(before)
    if (!found) return out
    const typed = found[2] ?? ''
    const all = found[1] === 'role' ? await roles($) : []
    const options: { name: string; description: string }[] = found[1] === 'role'
      ? rolesOf(all, focusGroup(all)).map(one => ({ name: one.name, description: one.group ? `rôle · ${one.group}` : 'rôle transverse' }))
      : [...new Set((await entries($)).map(one => one.group).filter((one): one is string => !!one))].map(name => ({ name, description: 'groupe' }))
    const mine = options
      .filter(one => key(one.name).startsWith(key(typed)) && key(one.name) !== key(typed))
      .map(one => ({ text: one.name.slice(typed.length - e.token.length), label: one.name, description: one.description }))
    return { suggestions: [...out.suggestions, ...mine] }
  })

  on('ui.render', { component: 'Pane', requestId: ROLE_PANE }, async ($, e) => {
    const current = await read($, view)
    if (current === 'stack' || current.startsWith('file:')) return stackView($, e, current)
    if (current === 'memory') return memoryView($, e)
    return S.fiche && current !== 'role' ? ficheView($, e) : rolePicker($, e, ROLE_PANE)
  })

  on('ui.render', { component: 'Pane', requestId: CARD }, async ($, e) => {
    const current = await read($, view)
    if (current === 'role') return rolePicker($, e, CARD)
    if (current === 'group') return groupPicker($, e)
    return cardPane($, e)
  })

  on('ui.render', { component: 'Pane', requestId: LIST }, async ($, e) => listPane($, e))


  // Maj + chiffre depuis l'invite, même quand elle n'est pas vide : le bouton de ce chiffre dans le bandeau.
  on('ui.key', { component: 'Prompt' } as any, async ($, e: any, next) => {
    const task = T.band[T.bandAt]
    const digit = /^[0-9]$/.test(e.key) ? Number(e.key) : undefined
    if (!task || !e.shift || digit === undefined) return (next as any)(e)
    if (digit === 0) {
      T.otherFor = T.otherFor === task.id ? undefined : task.id
      $.ui.invalidate('ui.render')
      return {}
    }
    if (digit === 8) {
      T.bandFullId = T.bandFullId === task.id ? undefined : task.id
      $.ui.invalidate('ui.render')
      return {}
    }
    const choices = task.status === 'to_you' ? (task.options ?? []) : ['Lu']
    if (digit === 9 && T.band.length > 1) {
      T.bandAt = (T.bandAt + 1) % T.band.length
      $.ui.invalidate('ui.render')
      return {}
    }
    const label = choices[digit - 1]
    if (label === undefined) return (next as any)(e)
    await bandAct($, task.id, task.status === 'to_read' ? undefined : label)
    return {}
  })
}
