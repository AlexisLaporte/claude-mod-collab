// Banc du rappel des tâches : il ne lance jamais de tour ; dû après une ouverture, une reprise ou un résumé, il se
// joint une fois au tour suivant, parti d'un message de la personne ou des fils nouveaux. Des fils écrits à la main,
// sans serveur ; les crochets du mod sont ceux que register pose.
// Lancé par test_bench.py : BENCH_HOME (un dossier vide), BENCH_MOD (la copie du mod).
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'

const B = process.env.BENCH_HOME!, M = process.env.BENCH_MOD! + '/hooks', base = B + '/.local/state/claude-pool'
const URL_HERE = 'http://127.0.0.1:9', source = `${URL_HERE}|ici`
for (const d of [B + '/.config/yah', base + '/yah']) fs.mkdirSync(d, { recursive: true })
fs.writeFileSync(B + '/.config/yah/client.json', JSON.stringify({ url: URL_HERE, machine: 'ici', token: 'essai', workspaceRoot: B }), { mode: 0o600 })
;(globalThis as any).h = (type: any, props: any, ...children: any[]) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
;(globalThis as any).React = { createElement: (globalThis as any).h, Fragment: 'Fragment' }
let late = 0
const turns: string[] = []
const { spawnSync } = await import('node:child_process')
const make = (): any => ({
  state: new Map(),
  fs: {
    stat: async (p: string) => { const s = fs.statSync(p); return { kind: s.isFile() ? 'file' : 'dir', mtimeMs: s.mtimeMs, size: s.size } },
    read: async (p: string) => fs.readFileSync(p, 'utf8'),
    write: async (p: string, t: string) => { fs.mkdirSync(p.slice(0, p.lastIndexOf('/')), { recursive: true }); fs.writeFileSync(p, t) },
    exists: async (p: string) => fs.existsSync(p),
    list: async (p: string) => fs.readdirSync(p, { withFileTypes: true }).map(d => ({ name: d.name, kind: d.isFile() ? 'file' : 'dir', mtimeMs: 0 })),
    remove: async (p: string) => fs.rmSync(p, { force: true }),
    rename: async (a: string, b: string) => fs.renameSync(a, b),
  },
  process: { run: async (argv: string[]) => { const r = spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8' }); return { exitCode: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' } } },
  clock: { now: async () => Date.now() + late, after: (ms: number, fn: () => void) => setTimeout(fn, ms) },
  env: { get: async () => undefined },
  prompt: { submit: async (o: any) => { turns.push(o.text) } },
  ui: { toast: () => undefined, invalidate: () => undefined },
})
const { S } = await import(M + '/state'), yah = await import(M + '/yah'), vues = await import(M + '/vues')
Object.assign(S, { home: B, base, sid: randomUUID(), pid: process.pid, isOneShot: false, isStarted: true, cwd: B, role: 'essai dev', machine: 'ici', busy: false })

let id = 100
type Kind = { queue?: 'now' | 'later'; isRead?: boolean; starred?: boolean; mine?: boolean; kind?: 'info' }
const thread = ({ queue, isRead = true, starred = false, mine = false, kind }: Kind) => {
  const one = ++id, at = Date.now(), [author, assignee] = mine ? ['essai dev', 'chief alpha'] : ['chief alpha', 'essai dev']
  return { id: one, seq: one, version: 1, kind: kind ?? 'demande', subject: `essai ${one}`, author, channel: 'session', to: { actor: assignee }, assignee: kind ? null : assignee, status: kind ? null : 'ouverte',
    queue: queue ?? null, rank: queue ? one : null, starred, priority: null, blocking: false, due: null, reminders: [], returnsOn: null, urgency: 'low', ref: null, owner: null, options: null, about: null, task: null,
    at, changedAt: at, closedAt: null, last: { id: one, kind: 'message', author, channel: 'session', at },
    readers: [{ actor: author, upTo: one, unread: 0 }, { actor: assignee, upTo: isRead ? one : 0, unread: isRead ? 0 : 1 }] }
}
const put = (...threads: any[]) => fs.writeFileSync(base + '/yah/fils.json', JSON.stringify({ source, shape: 2, seq: id, fullAt: Date.now(), threads }))
const hooks = new Map<string, any>()
;(await import(M + '/register')).register(((event: string, ...rest: any[]) => { if (!hooks.has(event)) hooks.set(event, rest.at(-1)) }) as any, {} as any)
const beats = async ($: any) => { for (let i = 0; i < 4; i++) await vues.deliverLine($) }
// Quatre minutes de repos : assez pour un rappel qui partirait plus tard.
const rest = async ($: any) => { for (let i = 0; i < 8; i++) { await beats($); late += 30_000 } await beats($) }
// Un processus neuf : une ouverture, ou la reprise d'une conversation.
async function open() {
  const $ = make()
  turns.length = 0
  vues.noteTurnEnd()
  await yah.yahState($)
  await vues.noteStart($)
  return $
}
// La personne tape : ce que la session reçoit, le texte et ce qui l'accompagne. Puis le tour finit.
async function types($: any, extra: any = {}) {
  let got: any
  await hooks.get('prompt.submit')($, { text: 'ok', origin: { kind: 'composer' }, ...extra }, async (e: any) => { got = e; return e })
  vues.noteTurnEnd()
  return got
}
const compact = ($: any, e: any = {}) => hooks.get('session.compact')($, { trigger: 'auto', ...e }, async () => ({}))
const isReminder = (text: unknown) => /Rappel de tes tâches/.test(String(text))

let ok = 0, bad = 0
function check(label: string, cond: boolean, detail: unknown = turns) {
  if (cond) { ok++; console.log('OK  ', label) } else { bad++; console.log('FAIL', label, '→', JSON.stringify(detail)) }
}

const later = thread({ queue: 'later' }), waiting = thread({ mine: true })
put(later, waiting)
let $ = await open()
await rest($)
check('reprise, « maintenant » vide : aucun tour', !turns.length)
let got = await types($)
check('ni rien de joint au message de la personne', got.text === 'ok' && !got.context, got)

const now = thread({ queue: 'now' }), star = thread({ queue: 'now', starred: true })
put(later, waiting, now)
$ = await open()
await rest($)
check('reprise avec une tâche : aucun tour', !turns.length)
got = await types($)
check('le message de la personne porte le rappel, son texte reste le sien', got.text === 'ok' && got.context?.length === 1 && isReminder(got.context[0]) && got.context[0].includes(`1. n° ${now.id}`) && /Plus tard : 1 · J'attends : 1/.test(got.context[0]), got)
got = await types($)
check('une seule fois', !got.context, got)
await rest($)
check('le tour fini : aucun autre', !turns.length)

await compact($)
await rest($)
check('après un résumé : aucun tour', !turns.length)
got = await types($, { context: ['déjà là'] })
check('et le rappel suit le message de la personne, après ce qui l\'accompagnait', got.context?.length === 2 && got.context[0] === 'déjà là' && isReminder(got.context[1]), got)
await compact($, { trigger: 'precompute' })
await compact($, { agentId: 'sous-agent' })
got = await types($)
check('un précalcul ou un sous-agent : rien', !got.context, got)

put(later, waiting, star, now)
$ = await open()
await rest($)
got = await types($)
check('une étoilée : aucun tour, et marquée ★ dans le rappel', !turns.length && got.context?.[0].includes(`★ n° ${star.id}`) && got.context[0].includes(`. n° ${now.id}`), { turns, got })
await rest($)
check('l\'étoilée ne relance pas la session après un tour', !turns.length)

const news = thread({ kind: 'info', isRead: false })
put(later, now, news)
$ = await open()
await rest($)
check('un message d\'une autre session arrive, avec le rappel dû, en un seul tour', turns.length === 1 && turns[0]!.includes(`n° ${news.id}`) && isReminder(turns[0]))
const next = thread({ kind: 'info', isRead: false })
vues.noteTurnEnd()
put(later, now, news, next)
await rest($)
check('le suivant aussi, sans rappel', turns.length === 2 && turns[1]!.includes(`n° ${next.id}`) && !isReminder(turns[1]))
got = await types($)
check('le rappel parti avec la ligne ne revient pas au message de la personne', !got.context, got)

// Le mod rechargé dans une session ouverte : le démarrage revient, l'état reste.
vues.noteTurnEnd()
turns.length = 0
await vues.noteStart($)
await rest($)
got = await types($)
check('le mod rechargé dans une session ouverte : aucun tour, rien de joint', !turns.length && !got.context, { turns, got })
console.log(`\n${ok} OK, ${bad} échec(s).`)
process.exit(bad ? 1 : 0)
