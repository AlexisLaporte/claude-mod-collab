// Banc du classement : le réveil, l'écran, l'annonce et le rappel, sur des fils écrits à la main, sans serveur.
// Lancé par test_bench.py : BENCH_HOME (un dossier vide), BENCH_MOD (la copie du mod).
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

const B = process.env.BENCH_HOME!, M = process.env.BENCH_MOD! + '/hooks'
const home = B, base = B + '/.local/state/claude-pool'
const URL = 'http://127.0.0.1:9', MACHINE = 'ici'
for (const d of [home + '/.claude', home + '/.config/yah', base + '/yah', base + '/sessions', base + '/sessions-archive', B + '/projet', B + '/transcripts']) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(home + '/.config/yah/client.json', JSON.stringify({ url: URL, machine: MACHINE, token: 'essai', workspaceRoot: B }), { mode: 0o600 })

const state = new Map<string, any>(), said: string[] = []
;(globalThis as any).React = { createElement: (t: any, p: any, ...c: any[]) => (globalThis as any).h(t, p, ...c), Fragment: 'Fragment' }
;(globalThis as any).h = (type: any, props: any, ...children: any[]) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
const adapter = B + '/adaptateur'
fs.writeFileSync(adapter, `#!/bin/sh\n[ "$1" = open ] || exit 1\ncat >> ${B}/ouvertures.jsonl\necho >> ${B}/ouvertures.jsonl\necho "dans essai"\n`, { mode: 0o755 })
// Un « claude » connecté, celui de claude-helper : avant d'ouvrir une session, le mod demande la connexion de son profil.
fs.mkdirSync(B + '/bin', { recursive: true })
fs.writeFileSync(B + '/bin/claude', `#!/bin/sh\necho '{"loggedIn": true}'\n`, { mode: 0o755 }); fs.writeFileSync(B + '/bin/claude-helper', '#!/bin/sh\n', { mode: 0o755 })
process.env.PATH = `${B}/bin:${process.env.PATH}`
const envOver: Record<string, string> = { SESSION_TERMINAL: adapter }
const $: any = {
  fs: {
    stat: async (p: string) => { const s = fs.statSync(p); return { kind: s.isFile() ? 'file' : s.isDirectory() ? 'dir' : 'other', mtimeMs: s.mtimeMs, size: s.size } },
    read: async (p: string) => fs.readFileSync(p, 'utf8'),
    write: async (p: string, t: string) => { fs.mkdirSync(p.slice(0, p.lastIndexOf('/')), { recursive: true }); fs.writeFileSync(p, t) },
    exists: async (p: string) => fs.existsSync(p),
    list: async (p: string) => fs.readdirSync(p, { withFileTypes: true }).map(d => ({ name: d.name, kind: d.isFile() ? 'file' : 'dir', mtimeMs: fs.statSync(p + '/' + d.name).mtimeMs })),
    remove: async (p: string) => fs.rmSync(p, { force: true }),
    rename: async (a: string, b: string) => fs.renameSync(a, b),
    mkdir: async (p: string) => fs.mkdirSync(p, { recursive: true }),
  },
  process: { run: async (argv: string[], o: any = {}) => { const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', input: o.stdin }); return { exitCode: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' } }, hookEnv: async () => ({ CLAUDE_PLUGIN_ROOT: process.env.BENCH_MOD! }) },
  clock: { now: async () => Date.now(), after: (ms: number, fn: () => void) => setTimeout(fn, ms) },
  env: { get: async (k: string) => envOver[k] },
  state,
  prompt: { submit: async (o: any) => { said.push(o.text) }, read: async () => ({ text: '' }) },
  ui: { resolve: () => ({ Box: 'Box', Text: 'Text', Button: 'Button', Input: 'Input' }), toast: (t: string) => said.push('TOAST ' + t), invalidate: () => undefined },
}

let ok = 0, bad = 0
function check(label: string, cond: boolean, detail: unknown = '') {
  if (cond) { ok++; console.log('OK  ', label) } else { bad++; console.log('FAIL', label, '→', typeof detail === 'string' ? detail : JSON.stringify(detail)) }
}

const DAY = 24 * 3600_000
const now = Date.now()
const sid = randomUUID()

type H = any
let id = 200000
const demand = (role: string, more: H = {}, read: 'jamais' | 'lue' | 'précisée' = 'jamais'): H => {
  id += 10
  const last = read === 'lue' ? id : id + 1
  return { id, seq: id, version: 1, kind: 'demande', subject: `essai ${id}`, author: 'autre', channel: 'session', to: { actor: role }, assignee: role,
    status: 'ouverte', queue: 'now', rank: id, starred: false, priority: 'P2', blocking: false, due: null, reminders: [], returnsOn: null, urgency: 'low',
    ref: null, owner: null, options: null, about: null, task: null, at: now - 60_000, changedAt: now - 60_000, closedAt: null,
    last: { id: read === 'jamais' ? id : last, kind: 'message', author: 'autre', channel: 'session', at: now - 60_000 },
    readers: [{ actor: 'autre', upTo: last, unread: 0 }, { actor: role, upTo: read === 'jamais' ? 0 : id, unread: read === 'lue' ? 0 : 1 }], ...more }
}
const rangee = (h: H, author: string | null, channel: string) => ({ ...h, last: { id: h.id + 1, kind: 'rangee', author, channel, at: now } })
// rôle → [doit se rouvrir, son fil]
const CASES: Record<string, [boolean, H]> = {
  neuveancien: [true, demand('neuveancien', { queue: null, rank: null })],
  neuvenow: [true, demand('neuvenow')],
  lueancien: [true, demand('lueancien', { queue: null, rank: null }, 'lue')],
  luenow: [false, demand('luenow', {}, 'lue')],
  precisee: [true, demand('precisee', {}, 'précisée')],
  plustard: [false, demand('plustard', { queue: 'later' }, 'précisée')],
  plustardneuve: [false, demand('plustardneuve', { queue: 'later' })],
  rappel: [true, rangee(demand('rappel', {}, 'précisée'), null, 'rappel')],
  rappellu: [false, rangee(demand('rappellu', {}, 'lue'), null, 'rappel')],
  rappelowner: [true, rangee(demand('rappelowner', { queue: null, owner: 'Camille' }, 'précisée'), null, 'rappel')],
  ownerlu: [false, demand('ownerlu', { queue: null, owner: 'Camille' }, 'lue')],
  rangeeparmanager: [true, rangee(demand('rangeeparmanager', {}, 'précisée'), 'autre', 'session')],
  info: [false, demand('info', { kind: 'info', status: null, queue: null, assignee: null })],
  close: [false, demand('close', { status: 'faite', queue: null }, 'précisée')],
  tapee: [false, demand('tapee', { channel: 'invite', author: 'la personne' }, 'lue')],
  reponse: [true, demand('porteur', { author: 'reponse', readers: [{ actor: 'reponse', upTo: 1, unread: 1 }] })],
  reponselue: [false, demand('porteur', { author: 'reponselue', readers: [{ actor: 'reponselue', upTo: 9e9, unread: 0 }] })],
  archive: [false, demand('archive')],
}
const names = Object.keys(CASES)
const releve = { source: `${URL}|${MACHINE}`,
  texts: { since: 0, fullAt: now, items: Object.fromEntries(names.map(name => [`card/${name}`, { kind: 'card', owner: name, version: 1, body: `# ${name}\n`, machine: MACHINE, role: 'essai dev', at: now }])) },
  actors: { since: 0, fullAt: now, items: Object.fromEntries(names.map(name => [name, { name, group: null, manager: null, status: name === 'archive' ? 'archived' : 'active', manages: [] }])) },
  projects: { since: 0, fullAt: now, items: {} } }
fs.writeFileSync(base + '/yah/releve.json', JSON.stringify(releve))
fs.writeFileSync(base + '/yah/adopted.json', JSON.stringify({ groups: [] }))
const putThreads = (threads: H[]) => fs.writeFileSync(base + '/yah/fils.json', JSON.stringify({ source: `${URL}|${MACHINE}`, shape: 2, seq: id, fullAt: now, threads }))
fs.writeFileSync(base + '/yah/sessions.json', JSON.stringify({ source: `${URL}|${MACHINE}`, seq: 1, fullAt: now, machines: [] }))
putThreads(Object.values(CASES).map(([, h]) => h))
const bySid = new Map<string, string>()
for (const role of names) {
  const s = randomUUID(), path = `${B}/transcripts/${s}.jsonl`, at = now - DAY
  fs.writeFileSync(path, '{}\n'); const old = new Date(now - 600_000); fs.utimesSync(path, old, old); bySid.set(s, role)
  fs.writeFileSync(`${base}/sessions/${s}.json`, JSON.stringify({ sid: s, role, name: null, group: null, cwd: B + '/projet', profile: 'claude', transcript: path, busy: false, closedAt: at, at, pid: 999999, mod: '0.89.1', plugin: 'yah' }))
}
const { S, T } = await import(M + '/state')
const yah = await import(M + '/yah'), wake = await import(M + '/wake')
Object.assign(S, { home, base, sid, pid: process.pid, isOneShot: false, isStarted: true, cwd: B + '/projet', machine: MACHINE })
await yah.yahState($)
wake.WAKE.maxOpen = 100; wake.WAKE.minFreeGb = 0.1
async function pass() { S.wakeScanAt = 0; fs.rmSync(base + '/wake-at', { force: true }); await wake.wakeForThreads($, Date.now()) }
const woken = () => (fs.existsSync(B + '/ouvertures.jsonl') ? fs.readFileSync(B + '/ouvertures.jsonl', 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [])
  .flatMap((one: any) => one.tabs.map((tab: any) => bySid.get(/--resume '?([0-9a-f-]+)/.exec(tab.command)?.[1] ?? '') ?? tab.command))
for (let i = 0; i < names.length + 3; i++) await pass()
const got = woken()
for (const role of names) check(`réveil ${role} : ${CASES[role]![0] ? 'oui' : 'non'}`, got.includes(role) === CASES[role]![0], got)
check('réveil : une seule fois par rôle', new Set(got).size === got.length, got)

// ---------- L'écran, le rappel, l'annonce ----------
const reg = await import(M + '/register.tsx')
const hooks: any[] = []
reg.register(((event: string, a: any, b?: any) => { hooks.push({ event, matcher: b ? a : undefined, hook: b ?? a }); return { catch: () => undefined } }) as any, {} as any)
const find = (event: string, pick: (m: any) => boolean) => hooks.find(one => one.event === event && one.matcher && pick(one.matcher))!.hook
const above = find('ui.render', m => m.component === 'AbovePrompt'), pane = find('ui.render', m => m.component === 'Pane' && m.requestId === 'band')
const text = (n: any): string => n == null || n === false ? '' : typeof n !== 'object' ? String(n) : Array.isArray(n) ? n.map(text).join('') : (n.children ?? []).map(text).join(n.type === 'Box' && n.props.flexDirection === 'column' ? '\n' : '')
const nodes = (n: any): any[] => !n || typeof n !== 'object' ? [] : Array.isArray(n) ? n.flatMap(nodes) : [n, ...(n.children ?? []).flatMap(nodes)]
const render = (hook: any) => hook($, { surface: 'terminal', props: {} }, async () => null)
const tasks = await import(M + '/tasks'), vues = await import(M + '/vues'), registry = await import(M + '/registry'), urgency = await import(M + '/urgency')
Object.assign(S, { role: 'moi', fiche: { name: 'moi', path: 'yah://x/roles/moi', group: 'x' } })
const show = async (threads: H[]) => { putThreads(threads); T.isUnfolded = false; await tasks.refreshTasks($); const folded = await render(above); T.isUnfolded = true; const full = text(await render(above)); T.isUnfolded = false; return { folded, line: text(folded), full, pane: text(await render(pane)) } }
const short = (h: H) => `n° ${String(h.id).slice(-3)}`

const p1 = demand('moi', { priority: 'P1', urgency: 'high', subject: 'Renommer l\'action' })
let out = await show([p1])
check('P1 neuve seule : titre visible, « à lire », pas ◐', out.line.includes(`○ ${short(p1)} P1 · à lire · Renommer l'action`) && !out.line.includes('◐'), out.line)
check('P1 neuve : marques en rouge', nodes(out.folded).some(n => n.type === 'Text' && n.props.color === 'error' && text(n).includes('P1')), out.line)
check('P1 neuve : ni « nouvelle » ni « Rien en cours »', !/nouvelle|Rien en cours/.test(out.line), out.line)
check('dépliée : dans Maintenant seul', out.full.includes('Maintenant (1)') && !out.full.includes('Nouvelles (') && out.full.includes('Nouvelles 0'), out.full)
check('vue d\'ensemble : « À lire »', out.pane.includes('À lire') && !out.pane.includes('En cours'), out.pane)
check('pas de tâche en cours : pas d\'alerte d\'arrêt', tasks.currentTask() === undefined && T.idle === undefined)
const readOne = demand('moi', { subject: 'Déjà lue' }, 'lue')
out = await show([p1, readOne])
check('neuve en tête, lue ensuite : ◐ sur la lue', out.line.includes(`○ ${short(p1)}`) && out.line.includes(`◐ ${short(readOne)}`), out.line)
const more = demand('moi', { subject: 'Précisée' }, 'précisée')
out = await show([more])
check('message non lu sur une demande lue : en cours et dans Nouvelles', out.line.includes(`◐ ${short(more)}`) && !out.line.includes('à lire') && out.line.includes('1 nouvelle'), out.line)
const oldShape = demand('moi', { queue: null, rank: null })
out = await show([oldShape])
check('ancien serveur : demande sans file dans Nouvelles', out.line.includes('1 nouvelle') && T.mine.length === 0, out.line)
const later = demand('moi', { queue: 'later' })
out = await show([later])
check('neuve reportée par un manager : dans Plus tard seul', T.later.length === 1 && T.news.length === 0, T.news)
// L'arrêt : au repos depuis 25 minutes.
S.busy = false
check('au repos : une demande lue le dit, une jamais lue non', urgency.idleMinutes(now, now - 25 * 60_000, true) === 25 && urgency.idleMinutes(now, now - 25 * 60_000, false) === undefined)
S.isStarted = true
fs.writeFileSync(`${base}/sessions/${S.sid}.json`, JSON.stringify({ sid: S.sid, busy: false, busyAt: now - 41 * 60_000 - 5000, at: now, pid: S.pid }))
await registry.writeEntry($)
const asks = (assignee: string, more: H = {}) => demand(assignee, { author: 'moi', ...more })
const idleNode = (tree: any) => nodes(tree).find(n => n.type === 'Text' && n.props.key === 'idle')
const idle = async (...threads: H[]) => { const { folded, pane } = await show([readOne, ...threads]), node = idleNode(folded); return node && { said: text(node), isNeutral: node.props.dimColor === true && !node.props.color, isInPane: pane.includes(text(node)) } }
const lines: [string, string | undefined, H[]][] = [
  ['seule', 'Au repos depuis 41 min', []],
  ['attend un rôle', 'Au repos depuis 41 min · attend ops', [asks('ops')]],
  ['deux noms, chacun une fois', 'Au repos depuis 41 min · attend ops et relecture', [asks('ops'), asks('relecture'), asks('ops')]],
  ['au-delà, leur nombre', 'Au repos depuis 41 min · attend ops, relecture et 2 autres', [asks('ops'), asks('relecture'), asks('essai a'), asks('essai b')]],
  ['une personne extérieure', 'Au repos depuis 41 min · attend Camille', [demand('moi', { queue: null, owner: 'Camille' }, 'lue')]],
  ['une bloquante : sans durée, elle d\'abord', 'Attend relecture et ops', [asks('ops'), asks('relecture', { blocking: true })]],
  ['une question à la personne : rien', undefined, [asks('ops'), asks('personne')]],
]
for (const [label, wanted, threads] of lines) { const got = await idle(...threads); check(`au repos, ${label} : ${wanted ?? 'aucune ligne'}`, got?.said === wanted && (!got || (got.isNeutral && got.isInPane)), got ?? 'aucune ligne') }

// L'annonce d'arrivée et le rappel.
putThreads([p1, readOne]); T.isUnfolded = false
await vues.noteStart($); await vues.deliverLine($)
const line = said.join('\n')
check('annonce d\'arrivée inchangée', line.includes(`✉ Nouveau pour « moi »`) && line.includes(`n° ${p1.id}, demande (P1) de « autre » : « Renommer l'action »`), line)
check('rappel : « à lire : n° … »', line.includes(`1. à lire : n° ${p1.id} (P1)`) && line.includes(`2. n° ${readOne.id}`) && line.includes('Nouvelles : 0'), line)
const { goPrompt } = await import(M + '/go')
check('/go : nouvelle consigne', goPrompt('').includes('ce qui est nouveau, puis reporte ce qui peut attendre') && !goPrompt('').includes('range tes Nouvelles'))
console.log(`\n${ok} OK, ${bad} échec(s).`)
process.exit(bad ? 1 : 0)
