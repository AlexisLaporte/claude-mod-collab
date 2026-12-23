// Banc des outils et des fils : le mod contre un vrai yah, dans un dossier personnel vide. Lancé par
// test_bench.py : YAH_URL, MACHINE_HERE et TOKEN_HERE (cette machine), MACHINE_OTHER et TOKEN_OTHER (une
// autre), BENCH_HOME (le dossier vide), BENCH_MOD (la copie du mod).
import * as fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as http from 'node:http'
const M = process.env.BENCH_MOD! + '/hooks'
const B = process.env.BENCH_HOME!
const url = process.env.YAH_URL!
const HERE = process.env.MACHINE_HERE!, OTHER = process.env.MACHINE_OTHER!
const TOKENS: Record<string, string> = { [HERE]: process.env.TOKEN_HERE!, [OTHER]: process.env.TOKEN_OTHER! }
const ROLE = 'essai dev', CTO = 'essai cto', BOSS = 'chief alpha', PERSON = 'personne'
const low = (s: unknown) => String(s ?? '').toLowerCase()

// ---------- Les autres : yah au nom d'un rôle, comme le ferait sa session ----------
const sids: Record<string, string> = {}
async function as(role: string, method: string, path: string, body?: unknown, o: { machine?: string; channel?: string; version?: number; key?: string } = {}) {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${TOKENS[o.machine ?? HERE]}`, 'Content-Type': 'application/json',
    'Yah-Session': sids[`${role}@${o.machine ?? HERE}`] ??= randomUUID(), 'Yah-Role': encodeURIComponent(role),
  }
  if (o.channel) headers['Yah-Channel'] = o.channel
  if (o.version !== undefined) headers['If-Match'] = `"${o.version}"`
  if (method === 'POST' && !path.endsWith('/read')) headers['Idempotency-Key'] = o.key ?? randomUUID()
  const r = await fetch(url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await r.text()
  let parsed: any
  try { parsed = text ? JSON.parse(text) : undefined } catch { parsed = text }
  return { status: r.status, body: parsed }
}

// ---------- Le poste ----------
const home = B, base = B + '/.local/state/claude-pool'
const projects = home + '/projets'
fs.mkdirSync(home + '/.config/yah', { recursive: true }); fs.mkdirSync(base + '/yah', { recursive: true }); fs.mkdirSync(base + '/tasks', { recursive: true })
fs.mkdirSync(projects + '/essai', { recursive: true })
let accessHeaders = 0
// Entre le mod et yah, un relais qui peut couper la connexion après que yah a répondu (yah a donc
// enregistré) : cut, par route (« POST /threads »), le nombre de réponses à couper.
const cut = new Map<string, number>()
// Chaque PUT de la liste des sessions de cette machine, avec la réponse de yah.
const sessionPuts: { status: number; body: any }[] = []
const relay = http.createServer(async (req, res) => {
  const chunks: Buffer[] = []
  for await (const one of req) chunks.push(one as Buffer)
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(req.headers)) if (!['host', 'connection', 'content-length'].includes(k) && typeof v === 'string') headers[k] = v
  if (Object.keys(headers).some(k => k.startsWith('cf-access'))) accessHeaders++
  const r = await fetch(url + req.url, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined, redirect: 'manual' })
  const text = await r.text()
  const route = `${req.method} ${new URL(req.url!, 'http://x').pathname}`
  if (route === `PUT /machines/${HERE}/sessions`) sessionPuts.push({ status: r.status, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') })
  if ((cut.get(route) ?? 0) > 0) { cut.set(route, cut.get(route)! - 1); req.socket.destroy(); return }
  res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') ?? 'application/json' }); res.end(text)
})
await new Promise<void>(ok => relay.listen(0, '127.0.0.1', () => ok()))
const relayUrl = `http://127.0.0.1:${(relay.address() as any).port}`
const cfg = home + '/.config/yah/client.json'
fs.writeFileSync(cfg, JSON.stringify({ url: relayUrl, machine: HERE, token: TOKENS[HERE], workspaceRoot: projects }), { mode: 0o600 })
fs.chmodSync(cfg, 0o600)
const toasts: string[] = [], submitted: string[] = []
const $: any = {
  state: new Map(),
  fs: {
    stat: async (p: string) => { const s = fs.statSync(p); return { kind: s.isFile() ? 'file' : s.isDirectory() ? 'dir' : 'other', mtimeMs: s.mtimeMs, size: s.size, realPath: fs.realpathSync(p) } },
    read: async (p: string) => fs.readFileSync(p, 'utf8'),
    write: async (p: string, t: string) => { fs.mkdirSync(p.slice(0, p.lastIndexOf('/')), { recursive: true }); fs.writeFileSync(p, t) },
    exists: async (p: string) => fs.existsSync(p),
    list: async (p: string) => fs.readdirSync(p, { withFileTypes: true }).map(d => ({ name: d.name, kind: d.isFile() ? 'file' : 'dir' })),
    remove: async (p: string) => fs.rmSync(p, { force: true }),
    mkdir: async (p: string) => fs.mkdirSync(p, { recursive: true }),
  },
  process: { run: async (argv: string[]) => { const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8' }); return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr } } },
  clock: { now: async () => Date.now(), sleep: async (ms: number) => new Promise(r => setTimeout(r, ms)), after: (ms: number, fn: () => void) => setTimeout(fn, ms) },
  env: { get: async () => undefined },
  http: { fetch: async (u: string, o: any) => { const r = await fetch(u, { method: o.method, headers: o.headers, body: o.body, redirect: 'manual' }); return { status: r.status, text: await r.text() } } },
  prompt: { submit: async (o: any) => { submitted.push(o.text) } },
  ui: { toast: (t: string) => { toasts.push(t) }, invalidate: () => undefined },
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const { S, T } = await import(M + '/state')
Object.assign(S, { home, base, sid: randomUUID(), pid: process.pid, isOneShot: false, isStarted: true, cwd: projects + '/essai', role: ROLE, machine: HERE })
const yah = await import(M + '/yah')
const threadsMod = await import(M + '/threads')
const fils = await import(M + '/fils')
const vues = await import(M + '/vues')
const tasks = await import(M + '/tasks')
// Chaque appel d'outil passe par runTool, comme dans une session, et il est chronométré (TEMPS à la fin).
;(globalThis as any).h = (type: any, props: any, ...children: any[]) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
;(globalThis as any).React = { createElement: (globalThis as any).h, Fragment: 'Fragment' }
const outilsMod: any = await import(M + '/outils')
const regMod: any = await import(M + '/register.tsx')
const timings: Record<string, number[]> = {}
async function timed<T>(label: string, work: () => Promise<T>): Promise<T> {
  const t0 = performance.now()
  try { return await work() } finally { (timings[label] ??= []).push(performance.now() - t0) }
}
const declaredTools: any[] = []
await outilsMod.startTools($, async (tools: any) => { declaredTools.push(tools) })
for (let i = 0; i < 50 && !outilsMod.hasTools(); i++) await sleep(100)
const via = async (tool: string, e: any) => {
  const r = await regMod.runTool($, { tool: `mcp__yah__${tool}`, tool_use_id: randomUUID(), ...e }, tool)
  if ('deny' in r) { console.log(`REFUS ${tool} ${JSON.stringify(e)} → ${r.deny}`); throw new Error(r.deny) }
  return r.result
}
const outils: any = {
  sendTool: (_: any, e: any) => timed(`send ${e.action ?? 'send'}`, () => via('send', e)),
  taskTool: (_: any, e: any) => timed(`task ${e.action ?? 'list'}`, () => via('task', e)),
  askTool: (_: any, e: any) => timed(`ask ${e.action ?? 'list'}`, () => via('ask', e)),
}
const etat: any = { etatText: (_: any, wanted: string) => timed('role etat', () => via('role', { etat: wanted })) }
const num = (text: string) => Number(/n° (\d+)/.exec(text)?.[1])
const cachePath = base + '/yah/fils.json'
const cache = () => JSON.parse(fs.readFileSync(cachePath, 'utf8'))

// La relève de la session du bail : la vraie (pullThreads), sous un verrou tenu pour l'essai.
async function pull() {
  await yah.pullThreads($, { token: 'essai', version: 0, deadline: Date.now() + 60_000, keptAt: Date.now(), isLeader: true }, Date.now())
}
const thread = async (id: number) => (await as(ROLE, 'GET', `/threads/${id}`)).body
const readerOf = (t: any, name: string) => t?.readers?.find((r: any) => low(r.actor) === low(name))

let ok = 0, bad = 0
function check(label: string, cond: boolean, detail: unknown = '') {
  if (cond) { ok++; console.log('OK  ', label) } else { bad++; console.log('FAIL', label, '→', typeof detail === 'string' ? detail : JSON.stringify(detail)) }
}
async function refusal(work: () => Promise<unknown>) { try { await work(); return '' } catch (err: any) { return String(err?.message ?? err) } }

try {
  // ---------- La relève ----------
  check('client yah : prêt', (await yah.yahState($)) === 'ready')
  await pull()
  check('relève : complète, un cache de ce serveur', cache().source.startsWith(relayUrl) && Number.isSafeInteger(cache().seq), cache())

  // ---------- ask, puis le bandeau : un choix ----------
  const asked = await outils.askTool($, { action: 'ask', subject: 'Publier la 0.78 ?', text: 'On publie ?', options: ['Oui', 'Non'], about: 'pub-078' })
  const qId = num(asked)
  check('ask : la question est posée', /Question n° \d+ posée/.test(asked), asked)
  check('ask : yah refuse une seconde question sur le même sujet (about_open)', /une demande ouverte porte déjà sur « pub-078 »/.test(await refusal(() => outils.askTool($, { action: 'ask', subject: 'Encore', text: 'x', options: ['A', 'B'], about: 'pub-078' }))))
  await pull(); await vues.fetchBandBodies($); await tasks.refreshTasks($)
  check('bandeau : la question y est, avec son texte', T.band.some((t: any) => t.id === qId && t.result === 'On publie ?'), T.band)
  await vues.bandAct($, qId, 'Oui')
  await sleep(300)
  let t = await thread(qId)
  check('bandeau : le choix part avec upTo et clôt la question', t.status === 'faite' && t.messages.at(-1).channel === 'bandeau' && t.messages.at(-1).choice === 0, t.messages?.at(-1))
  check('bandeau : la réponse va à la session comme un tour', submitted.some(x => x.includes(`n° ${qId}`) && x.includes(': Oui')), submitted)
  check('bandeau : le rôle a lu la clôture', readerOf(t, ROLE)?.unread === 0, t.readers)

  // ---------- Un message arrivé depuis l'affichage : thread_moved ----------
  const q2 = num(await outils.askTool($, { action: 'ask', subject: 'Migrer ?', text: 'On migre ?', options: ['Oui', 'Non'] }))
  await pull(); await vues.fetchBandBodies($)
  await outils.sendTool($, { reply_to: q2, message: 'Précision : la migration touche les listes.' })
  const moved = await refusal(() => vues.bandAct($, q2, 'Oui'))
  check('bandeau : yah refuse la réponse (thread_moved), rien ne part', /a changé depuis que tu l'as lu/.test(moved) && (await thread(q2)).status === 'ouverte', moved)
  await vues.fetchBandBodies($); await tasks.refreshTasks($)
  check('bandeau : relu, il montre le fil entier', String(T.band.find((x: any) => x.id === q2)?.result ?? '').includes('Précision : la migration touche les listes.'), T.band.find((x: any) => x.id === q2))
  await vues.bandAct($, q2, 'Plutôt demain')
  t = await thread(q2)
  check('bandeau : une réponse libre clôt « faite » avec son texte', t.status === 'faite' && t.messages.at(-1).text === 'Plutôt demain' && t.messages.at(-1).channel === 'bandeau', t.messages?.at(-1))

  // ---------- tell, puis « Lu » ; écarter ----------
  const iId = num(await outils.askTool($, { action: 'tell', subject: 'À lire', text: 'Le serveur est en ligne.' }))
  await pull(); await vues.fetchBandBodies($)
  await vues.bandAct($, iId, undefined)
  t = await thread(iId)
  check('bandeau : « Lu » pose l\'accusé de la personne', readerOf(t, PERSON)?.unread === 0, t.readers)
  const q3 = num(await outils.askTool($, { action: 'ask', subject: 'Garder ?', text: 'On garde ?', options: ['Oui', 'Non'] }))
  await pull(); await vues.fetchBandBodies($)
  await vues.bandAct($, q3, vues.NO_ANSWER)
  t = await thread(q3)
  check('bandeau : écarter clôt « abandonnee », « écartée sans réponse »', t.status === 'abandonnee' && t.messages.at(-1).text === 'écartée sans réponse', t.messages?.at(-1))

  // ---------- La machine du bandeau : celle de la session qui a passé la demande ----------
  const d0 = num(await outils.sendTool($, { to: CTO, kind: 'demande', subject: 'Trancher avec la personne', message: 'À elle de voir.' }))
  let h = await thread(d0)
  const passed = await as(CTO, 'PATCH', `/threads/${d0}`, { assignee: PERSON }, { machine: OTHER, version: h.version })
  check('essai cto la passe à la personne depuis l\'autre machine', passed.status === 200, passed)
  await pull(); await vues.fetchBandBodies($)
  const here = await refusal(() => vues.bandAct($, d0, 'Oui'))
  check('bandeau : refusé ici, la demande a été passée depuis l\'autre machine', here.includes(`machine ${OTHER}`), here)
  h = await thread(d0)
  const fromHere = await as(ROLE, 'POST', `/threads/${d0}/close`, { status: 'faite', result: 'x', upTo: h.last.id }, { channel: 'bandeau', version: h.version })
  const fromThere = await as(ROLE, 'POST', `/threads/${d0}/close`, { status: 'faite', result: 'Oui, d\'accord.', upTo: h.last.id }, { channel: 'bandeau', version: h.version, machine: OTHER })
  check('yah : même règle, le bandeau est refusé des deux machines (403)', fromHere.status === 403 && fromThere.status === 403, { fromHere, fromThere })

  // ---------- send : une demande à essai cto, qu'il range et clôt ----------
  const dId = num(await outils.sendTool($, { to: CTO, kind: 'demande', subject: 'Tester la bascule', message: 'Peux-tu ?', blocking: true, priority: 'P1' }))
  await pull()
  let list = await outils.taskTool($, { action: 'list' })
  check('task list : elle est dans J\'attends', new RegExp(`J'attends :[\\s\\S]*n° ${dId} \\(P1, bloquante\\) « Tester la bascule » chez « essai cto »`).test(list), list)
  // Un yah qui met une demande en « maintenant » dès l'arrivée, ou un plus ancien, qui la laisse sans file.
  const isPlaced = (await thread(dId)).queue === 'now'
  let ctoViews = (await as(CTO, 'GET', `/actors/${encodeURIComponent(CTO)}/views`)).body
  check('essai cto la voit, à sa place, une seule fois', ctoViews?.[isPlaced ? 'now' : 'news']?.some((x: any) => x.id === dId) && !ctoViews?.[isPlaced ? 'news' : 'now']?.some((x: any) => x.id === dId), ctoViews)
  h = await thread(dId)
  await as(CTO, 'POST', `/threads/${dId}/read`, { upTo: h.last.id })
  const ranged = await as(CTO, 'PATCH', `/threads/${dId}`, { queue: 'now' }, { version: h.version })
  const done = await as(CTO, 'POST', `/threads/${dId}/close`, { status: 'faite', result: 'Fait, commit abc123.' }, { version: ranged.body?.version })
  check('essai cto la range et la clôt', ranged.status === 200 && done.status === 200, { ranged: ranged.status, done })
  await pull()
  const line = await fils.newsLine($)
  check('ligne : « ta demande … faite par « essai cto » », avec la garde', !!line && line.text.includes('ta demande « Tester la bascule » : faite par « essai cto »') && line.text.includes('pas la personne'), line)
  const read = await outils.sendTool($, { action: 'read', id: dId })
  check('read : le résultat de clôture, encadré', read.includes('Fait, commit abc123.') && read.includes('│'), read)
  await pull()
  t = await thread(dId)
  check('read : accusé posé, elle quitte les Nouvelles', readerOf(t, ROLE)?.unread === 0 && !threadsMod.viewsOf(ROLE, await yah.threadHeaders($)).news.some((x: any) => x.id === dId), t.readers)

  // ---------- read : les seuls messages nouveaux, d'après l'accusé de yah ----------
  const lg = (await as(CTO, 'POST', '/threads', { kind: 'info', to: { actor: ROLE }, subject: 'Fil à relire', text: 'Fait, commit abc123.' })).body.id
  await pull()
  await outils.sendTool($, { action: 'read', id: lg })
  await outils.sendTool($, { reply_to: lg, message: 'Vu, merci.' })
  const more = await as(CTO, 'POST', `/threads/${lg}/messages`, { text: 'Un mot de plus.' })
  check('essai cto écrit encore dans le fil', more.status === 201 || more.status === 200, more)
  const fresh = await outils.sendTool($, { action: 'read', id: lg })
  check('read : le seul message nouveau, et ce qui est tu se dit', fresh.includes('Un mot de plus.') && !fresh.includes('Fait, commit abc123.') && !fresh.includes('Vu, merci.') && /\d+ messages plus anciens, déjà lus ou de toi : action read, id \d+, full true\./.test(fresh), fresh)
  const whole = await outils.sendTool($, { action: 'read', id: lg, full: true })
  check('read full : le fil entier', ['Fait, commit abc123.', 'Vu, merci.', 'Un mot de plus.'].every(one => whole.includes(one)), whole)
  t = await thread(lg)
  check('read : l\'accusé au dernier message', readerOf(t, ROLE)?.upTo === t.last.id && readerOf(t, ROLE)?.unread === 0, t.readers)

  // ---------- task : une demande reçue, lue, rangée, close ----------
  const rec = await as(CTO, 'POST', '/threads', { kind: 'demande', to: { actor: ROLE }, subject: 'Coder le vidage', text: 'Le vidage de la file.', priority: 'P2' })
  check('essai cto ouvre une demande à essai dev', rec.status === 201, rec)
  const rId = rec.body.id
  await pull()
  const line2 = await fils.newsLine($)
  check('ligne : la demande reçue s\'annonce', !!line2 && line2.text.includes(`n° ${rId}, demande (P2) de « essai cto » : « Coder le vidage »`), line2)
  list = await outils.taskTool($, { action: 'list' })
  const part = (title: string) => new RegExp(`^${title}[^\\n]*:\\n([\\s\\S]*?)(?:\\n\\n|(?![\\s\\S]))`, 'm').exec(list)?.[1] ?? ''
  check('task list : la demande reçue est à sa place, une seule fois', part(isPlaced ? 'Maintenant' : 'Nouvelles').includes('Coder le vidage') && !part(isPlaced ? 'Nouvelles' : 'Maintenant').includes('Coder le vidage'), list)
  await tasks.refreshTasks($)
  check('écran : la demande reçue est « à lire », à sa place, une seule fois', T[isPlaced ? 'mine' : 'news'].some((x: any) => x.id === rId && x.isToRead) && !T[isPlaced ? 'news' : 'mine'].some((x: any) => x.id === rId), { mine: T.mine, news: T.news })
  await outils.sendTool($, { action: 'read', id: rId })
  const movedTo = await outils.taskTool($, { action: 'move', id: rId, queue: 'now', at: 1 })
  await pull()
  list = await outils.taskTool($, { action: 'list' })
  check('task move : rangée en tête de Maintenant', new RegExp(`Maintenant \\(dans l'ordre, la première en cours\\) :\\n1\\. n° ${rId} `).test(list), { movedTo, list })
  check('task update : completed sans result refusé', /result/.test(await refusal(() => outils.taskTool($, { action: 'update', id: rId, status: 'completed' }))))
  await outils.taskTool($, { action: 'update', id: rId, status: 'completed', result: 'Fait, commit def456.' })
  t = await thread(rId)
  check('task update : close « faite » avec son résultat', t.status === 'faite' && t.messages.at(-1).text === 'Fait, commit def456.', t.messages?.at(-1))
  ctoViews = (await as(CTO, 'GET', `/actors/${encodeURIComponent(CTO)}/views`)).body
  check('l\'auteur voit la clôture en Nouvelles', ctoViews?.news?.some((x: any) => x.id === rId), ctoViews?.news?.map((x: any) => x.id))

  // ---------- Une tâche à soi, abandonnée, puis l'archive ----------
  const cId = num(await outils.taskTool($, { action: 'create', subject: 'Écrire le banc réel', queue: 'later' }))
  await pull()
  list = await outils.taskTool($, { action: 'list' })
  check('task create : une tâche à soi, en Plus tard', new RegExp(`Plus tard :\\n1\\. n° ${cId} `).test(list), list)
  await outils.taskTool($, { action: 'update', id: cId, status: 'dropped', result: 'remplacée par le banc réel' })
  const arch = await outils.taskTool($, { action: 'archive' })
  const isHistory = fs.existsSync(M + '/historique.tsx')
  check('task archive : les closes et leur résultat', (isHistory ? new RegExp(`n° ${cId} · abandonnée le \\d\\d/\\d\\d · `).test(arch) : arch.includes('Écrire le banc réel'))
    && arch.includes('remplacée par le banc réel') && arch.includes('Fait, commit def456.'), arch)

  // ---------- L'historique : l'outil (archive, par GET /history) et la vue de la liste dépliée ----------
  if (isHistory) {
    const historyCalls: string[] = []
    const realFetch = $.http.fetch
    let slow = 0
    $.http.fetch = async (u: string, o: any) => {
      if (u.includes('/history')) historyCalls.push(u.slice(u.indexOf('/history') + 8))
      if (slow && (u.includes('/history') || u.includes('/threads?ids='))) await sleep(slow)
      return realFetch(u, o)
    }
    const found = await outils.taskTool($, { action: 'archive', q: 'banc réel' })
    check('archive q : la tâche abandonnée, son état et son jour, qui → qui, son résultat sur une ligne',
      new RegExp(`n° ${cId} · abandonnée le \\d\\d/\\d\\d · « ${ROLE} » → « ${ROLE} »\\n  remplacée par le banc réel`).test(found)
      && found.includes(`pour « banc réel », parmi ce que « ${ROLE} » peut lire`) && found.includes(`Lire l'échange entier : action get, id ${cId}.`), found)
    check('archive q : rien d\'autre que ce qui a les mots', !found.includes('def456') && !found.includes('La suite'), found)
    const none = await outils.taskTool($, { action: 'archive', q: 'zzzintrouvable' })
    check('archive q : rien trouvé, dit tel', none === `Rien trouvé pour « zzzintrouvable », parmi ce que « ${ROLE} » peut lire.`, none)
    const got = await outils.taskTool($, { action: 'get', id: cId })
    check('get : l\'échange entier d\'un fil clos', got.includes('Écrire le banc réel') && got.includes('remplacée par le banc réel'), got)
    for (let i = 1; i <= 22; i++) {
      const opened = (await as(ROLE, 'POST', '/threads', { kind: 'demande', to: { actor: ROLE }, subject: `Tâche de pagination ${i}`, queue: 'later' })).body
      await as(ROLE, 'POST', `/threads/${opened.id}/close`, { status: 'faite', result: i === 22 ? 'Faite **22**.' : `Faite ${i}.` }, { version: opened.version })
    }
    const infoId = Number((await as(CTO, 'POST', '/threads', { kind: 'info', to: { actor: ROLE }, subject: 'Info pour l\'historique', text: 'La migration de l\'historique est passée.' })).body?.id)
    const first = await outils.taskTool($, { action: 'archive' })
    const cursor = /before « ([^»]+) »/.exec(first)?.[1]
    check('archive : les 20 plus récentes, l\'info en tête, et de quoi demander la suite', first.startsWith(`Les 20 plus récentes, parmi ce que « ${ROLE} » peut lire :\nn° ${infoId} · info du `)
      && first.includes(`« ${CTO} » → « ${ROLE} »\n  La migration de l'historique est passée.`) && !!cursor && first.endsWith(`La suite : la même action archive, avec before « ${cursor} ».`), first)
    const second = await outils.taskTool($, { action: 'archive', before: cursor })
    const ids = (text: string) => [...text.matchAll(/^n° (\d+)/gm)].map(m => Number(m[1]))
    check('archive before : la page suivante, sans redite', ids(second).length > 0 && !ids(second).some(id => ids(first).includes(id)) && second.includes('Tâche de pagination') === false && second.includes('Faite 2.'), second)
    check('archive before : un repère mal formé, refusé par yah', /before : le repère que donne la page d'avant/.test(await refusal(() => outils.taskTool($, { action: 'archive', before: 'abc' }))))
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
    check('archive until : hier, rien', (await outils.taskTool($, { action: 'archive', until: day(Date.now() - 2 * 86400000) })).startsWith('Rien trouvé'))
    check('archive since : aujourd\'hui, tout', (await outils.taskTool($, { action: 'archive', since: day(Date.now() - 86400000) })).startsWith('Les 20 plus récentes'))
    check('archive : refuse un paramètre d\'une autre action', /archive/.test(await refusal(() => outils.taskTool($, { action: 'archive', subject: 'x' }))))

    // La vue, dans la liste dépliée
    ;(globalThis as any).h = (type: any, props: any, ...children: any[]) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
    ;(globalThis as any).React = { createElement: (globalThis as any).h, Fragment: 'Fragment' }
    const reg = await import(M + '/register.tsx')
    const { H } = await import(M + '/historique.tsx')
    const viaTool = await reg.runTool($, { tool: 'mcp__yah__task', tool_use_id: 'essai', action: 'archive', q: 'banc réel' }, 'task')
    check('outil task, par son vrai chemin (runTool) : archive accepte q', typeof viaTool?.result === 'string' && viaTool.result.includes(`n° ${cId} · abandonnée le`), viaTool)
    const viaToolMore = await reg.runTool($, { tool: 'mcp__yah__task', tool_use_id: 'essai2', action: 'archive', before: cursor }, 'task')
    check('outil task, par son vrai chemin : archive accepte before', typeof viaToolMore?.result === 'string' && viaToolMore.result.includes('Faite 2.'), viaToolMore)
    const hooks: any[] = []
    reg.register(((event: string, a: any, b?: any) => { hooks.push({ event, matcher: b ? a : undefined, hook: b ?? a }); return { catch: () => undefined } }) as any, {} as any)
    const hookOf = (event: string, pick: (m: any) => boolean) => hooks.find(one => one.event === event && one.matcher && pick(one.matcher))!.hook
    const above = hookOf('ui.render', m => m.component === 'AbovePrompt')
    const keyPrompt = hookOf('ui.key', m => m.component === 'Prompt')
    const historyCmd = hookOf('command.run', m => m.command === 'historique')
    let promptText = ''
    const filled: string[] = []
    $.prompt.read = async () => ({ text: promptText })
    $.prompt.fill = async (o: any) => { filled.push(o.text); return { isFilled: true } }
    $.ui.resolve = () => ({ Box: 'Box', Text: 'Text', Button: 'Button', Input: 'Input' })
    const textOf = (node: any): string => node == null || node === false ? '' : typeof node === 'string' || typeof node === 'number' ? String(node) : Array.isArray(node) ? node.map(textOf).join('')
      : (node.type === 'Text' || node.type === 'Box' || node.type === 'Button') ? node.children.map(textOf).join(node.type === 'Box' && node.props.flexDirection === 'column' ? '\n' : '') : node.children ? node.children.map(textOf).join('') : ''
    const screen = async () => textOf(await above($, { surface: 'terminal', props: {} }, async () => null))
    // Claude Code laisse 50 ms à un hook de touche : chaque appui est chronométré, les lectures chez yah ralenties.
    const keyTimes: { k: string; ms: number }[] = []
    const press = async (k: string, shift = false) => {
      let passed = false
      const t0 = performance.now()
      await keyPrompt($, { key: k, ...(shift ? { shift: true } : {}), component: 'Prompt', requestId: 'site:prompt' }, async () => { passed = true; return {} })
      keyTimes.push({ k, ms: performance.now() - t0 })
      return passed
    }
    const settle = async () => { for (let i = 0; i < 150 && (H.isLoading || H.opened?.lines[0] === 'Lecture de l\'échange…'); i++) await sleep(20) }
    slow = 150
    const calls = historyCalls.length
    await pull()
    T.isUnfolded = true
    let shown = await screen()
    check('dépliée : ses vues en tête, Historique après les quatre files, le rôle à droite', /Maintenant \d+ · Nouvelles \d+ · Plus tard \d+ · J'attends \d+ · Historique {2}essai dev/.test(shown) && shown.includes('→ : l\'historique'), shown)
    check('ni la relève ni les files ne lisent l\'historique', historyCalls.length === calls, historyCalls.slice(calls))
    const tookRight = !(await press('right'))
    check('→ : la vue se montre avant que la lecture n\'arrive', H.isShown && H.isLoading && (await screen()).includes('Lecture de l\'historique…'))
    await settle()
    check('→ depuis l\'invite vide : pris, une lecture, actor = le rôle', tookRight && H.isShown && historyCalls.length === calls + 1 && historyCalls.at(-1) === `?actor=${encodeURIComponent(ROLE)}&limit=20`, historyCalls.slice(calls))
    shown = await screen()
    check('historique : par jour, avec ses closes et ses infos', shown.includes('Aujourd\'hui') && /19\+ closes · 1\+ info/.test(shown), shown)
    check('historique : l\'heure, le sujet, l\'autre partie, le numéro court', new RegExp(` ▸ \\d\\d:\\d\\d  Info pour l'historique  ${CTO}  n° ${String(infoId).slice(-3)}`).test(shown)
      && /   \d\d:\d\d  Tâche de pagination 22  à soi  n° \d{3}/.test(shown), shown)
    check('historique : ses touches au pied', shown.includes('← → changer de vue · ↑ ↓ choisir · Entrée : ouvrir · / chercher') && shown.includes('↓ la suite'), shown)
    if (process.env.MONTRER) console.log('ÉCRAN 1\n' + shown)
    check('↓ : la ligne d\'après', !(await press('down')) && H.at === 1)
    const tookEnter = !(await press('return'))
    await settle()
    check('Entrée : l\'échange s\'ouvre sous la ligne', tookEnter && H.opened?.id === H.rows[1]!.id && H.opened!.lines.length > 0 && !H.opened!.lines[0]!.startsWith('GET '), H.opened)
    shown = await screen()
    check('échange : chaque message à son heure, son auteur, le geste et le résultat', /\d\d:\d\d essai dev : Tâche de pagination 22[\s\S]*\d\d:\d\d essai dev — faite : Faite 22\./.test(shown) || /\d\d:\d\d essai dev — faite : Faite 22\./.test(shown), shown)
    if (process.env.MONTRER) console.log('ÉCRAN 2\n' + shown)
    check('Entrée encore : l\'échange se replie', !(await press('return')) && H.opened === undefined)
    for (let i = 0; i < 19; i++) { await press('down'); await settle() }
    check('↓ passé la 20e ligne : la page suivante, par before', H.at === 20 && H.rows.length > 20 && /^\?actor=[^&]+&before=\d+-\d+&limit=20$/.test(historyCalls.at(-1)!), { at: H.at, rows: H.rows.length, last: historyCalls.at(-1) })
    shown = await screen()
    check('la ligne choisie reste à l\'écran, ce qui est au-dessus est compté', / ▸ \d\d:\d\d  /.test(shown) && /↑ \d+ plus récentes?/.test(shown), shown)
    const tookSlash = !(await press('/', true))
    await settle()
    check('« / » (Maj+: sur un clavier AZERTY) : /historique dans l\'invite', tookSlash && filled.at(-1) === '/historique ')
    const said = await historyCmd($, { args: 'banc réel' })
    shown = await screen()
    check('/historique <mots> : la recherche, et elle seule', H.query === 'banc réel' && shown.includes('Recherche « banc réel »') && shown.includes('Écrire le banc réel') && !shown.includes('Tâche de pagination')
      && historyCalls.at(-1) === `?actor=${encodeURIComponent(ROLE)}&q=${encodeURIComponent('banc réel')}&limit=20`, { said, shown, last: historyCalls.at(-1) })
    await historyCmd($, { args: '' })
    shown = await screen()
    check('/historique sans mots : tout', H.query === '' && !shown.includes('Recherche') && shown.includes('Info pour l\'historique'), shown)
    const settled = historyCalls.length
    await screen(); await screen(); await pull()
    check('le rendu et la relève ne relisent pas l\'historique', historyCalls.length === settled, historyCalls.slice(settled))
    promptText = 'du texte'
    check('invite non vide : les touches suivent leur cours', await press('left') && await press('down') && await press('return') && H.isShown)
    promptText = ''
    check('← : les files reprennent', !(await press('left')) && !H.isShown && !(await screen()).includes('Aujourd\'hui'))
    check('← dans les files : suit son cours', await press('left'))
    T.isUnfolded = false
    check('repliée : ← → suivent leur cours', await press('right') && !H.isShown)
    const late = keyTimes.filter(one => one.ms >= 50)
    check('chaque touche répond en moins de 50 ms, lectures de yah ralenties de 150 ms', keyTimes.length > 20 && late.length === 0, late)
    $.http.fetch = realFetch
  }

  // ---------- Les demandes tapées à l'invite ----------
  await pull()
  tasks.personSays($, 'Peux-tu regarder pourquoi la ligne ne part pas ?', Date.now())
  await sleep(600)
  const localList = await tasks.readTasks($)
  const req = localList.tasks.find((x: any) => x.isRequest)
  check('invite : la demande du poste a le numéro de son fil', !!req?.thread, localList.tasks)
  t = await thread(req?.thread)
  check('invite : un fil de la personne au rôle, canal invite, en maintenant, lu par le rôle',
    t?.author === PERSON && t.channel === 'invite' && low(t.assignee) === ROLE && t.queue === 'now' && readerOf(t, ROLE)?.unread === 0, t)
  T.isPersonTurn = true; T.personTurnAt = req?.turnAt
  await tasks.turnEnds($, 'La ligne attendait la fin du tour : corrigé.')
  await sleep(400)
  t = await thread(req?.thread)
  check('invite : close à la fin du tour, avec le début de la réponse', t?.status === 'faite' && t.messages.at(-1).text === 'La ligne attendait la fin du tour : corrigé.', t?.messages?.at(-1))
  T.isPersonTurn = false

  // ---------- La relève incrémentale ----------
  await pull()
  const c1 = cache()
  await pull()
  const c2 = cache()
  check('relève : rien de neuf, le cache ne bouge pas (304)', c2.seq === c1.seq && c2.threads.length === c1.threads.length, { c1: c1.seq, c2: c2.seq })
  const info = await as(CTO, 'POST', '/threads', { kind: 'info', to: { actor: ROLE }, subject: 'Pour info', text: 'Rien à faire.' })
  await pull()
  const c3 = cache()
  check('relève : incrémentale, le nouveau fil et le repère avancé', c3.seq > c2.seq && c3.threads.some((x: any) => x.id === info.body?.id) && c3.fullAt === c2.fullAt, { info, seq: c3.seq })
  const line3 = await fils.newsLine($)
  check('ligne : une info s\'annonce', !!line3 && line3.text.includes(`info de « essai cto » : « Pour info »`), line3)
  await outils.sendTool($, { action: 'read', ids: [info.body?.id] })

  // ---------- Le rappel ----------
  await pull()
  submitted.length = 0
  vues.noteTurnEnd(); await vues.noteStart($); await vues.deliverLine($)
  await sleep(100)
  check('rappel : « maintenant » vide, seuls les fils nouveaux sont annoncés', submitted.length === 1 && !submitted[0].includes('Rappel de tes tâches'), submitted)
  await outils.taskTool($, { action: 'create', subject: 'Tâche du rappel' })
  await pull()
  const recalled = threadsMod.viewsOf(ROLE, await yah.threadHeaders($)).now[0]
  submitted.length = 0
  vues.noteCompacted(); vues.noteTurnEnd(); await vues.deliverLine($)
  await sleep(100)
  check('rappel : avec une tâche, aucun tour', !submitted.length, submitted)
  const reminder = await vues.takeReminder($)
  check('rappel : joint au tour suivant, Maintenant et trois comptes, une seule fois', !!reminder && reminder.includes('Rappel de tes tâches (« essai dev »)') && reminder.includes('Tâche du rappel') && /Nouvelles : \d+ · Plus tard : \d+ · J'attends : \d+/.test(reminder) && !(await vues.takeReminder($)), reminder)
  await outils.taskTool($, { action: 'update', id: recalled?.id, status: 'dropped', result: 'essai fini' })

  // ---------- etat ----------
  const said = await etat.etatText($, ROLE)
  // Le poste d'essai n'a ni fiches ni groupes adoptés (pas de /sync) : etat répond sans le bloc du rôle.
  // Sa part tirée des fils (viewsOf, yahClosed) est couverte par les vues et l'archive.
  check('role etat : répond (sans fiche sur le poste d\'essai)', said.startsWith('État de 1 rôle(s)') && said.includes('Pas de fiche dans yah'), said)

  // ---------- Les quatre vues du mod, comme celles du serveur ----------
  await pull()
  const mine = threadsMod.viewsOf(ROLE, await yah.threadHeaders($))
  const srv = (await as(ROLE, 'GET', `/actors/${encodeURIComponent(ROLE)}/views`)).body
  const ids = (v: any[], isOrdered = false) => { const out = v.map((x: any) => x.id); return (isOrdered ? out : out.sort((a: number, b: number) => a - b)).join() }
  for (const k of ['news', 'now', 'later', 'waiting'] as const) {
    check(`vues : ${k} comme le serveur`, ids(mine[k], k === 'now' || k === 'later') === ids(srv[k], k === 'now' || k === 'later'), { mod: ids(mine[k], true), yah: ids(srv[k], true) })
  }

  // ---------- Sa propre clôture ne lui est pas annoncée ----------
  const forMe = Number((await as(CTO, 'POST', '/threads', { kind: 'demande', to: { actor: ROLE }, subject: 'À clore par moi', text: 'x' })).body?.id)
  await pull()
  const firstLine = await fils.newsLine($)
  await firstLine?.note()
  await outils.taskTool($, { action: 'update', id: forMe, status: 'completed', result: 'fait' })
  await pull()
  const lineAfterClose = await fils.newsLine($)
  check('ligne : sa propre clôture ne lui est pas annoncée', !lineAfterClose || !lineAfterClose.text.includes(`n° ${forMe}`), lineAfterClose)
  const reopened = await as(CTO, 'POST', `/threads/${forMe}/reopen`, { text: 'Pas fini : une suite ?' })
  check('essai cto rouvre le fil', reopened.status === 200, reopened)
  await pull()
  const lineAfterReply = await fils.newsLine($)
  check('ligne : le fil revient s\'il bouge encore, par un autre', !!lineAfterReply && lineAfterReply.text.includes(`n° ${forMe}`), lineAfterReply)

  // ---------- Un message d'un autre, pas lu, puis le sien ----------
  await lineAfterReply?.note()
  await as(CTO, 'POST', `/threads/${forMe}/messages`, { text: 'Une précision.' })
  await outils.sendTool($, { reply_to: forMe, message: 'Je m\'en occupe.' })
  await pull()
  const masked = await fils.newsLine($)
  check('ligne : le message d\'un autre, caché par le sien, est annoncé', !!masked && new RegExp(`n° ${forMe}, \\d messages? non lus? sur`).test(masked.text), masked?.text)
  await masked?.note()
  check('ligne : une seule fois', !(await fils.newsLine($))?.text.includes(`n° ${forMe}`))

  // ---------- Un numéro que le cache du poste n'a pas encore ----------
  const notCached = Number((await as(CTO, 'POST', '/threads', { kind: 'demande', to: { actor: ROLE }, subject: 'Pas encore relevée', text: 'x' })).body?.id)
  const closedFirst = await outils.taskTool($, { action: 'update', id: notCached, status: 'completed', result: 'fait du premier coup' })
  t = await thread(notCached)
  check('task : un fil absent du cache est demandé à yah, la clôture prise du premier coup', /faite/.test(closedFirst) && t?.status === 'faite', { closedFirst, status: t?.status })
  check('task : déjà close, refusée en le disant', /déjà faite/.test(await outils.taskTool($, { action: 'update', id: notCached, status: 'completed', result: 'r' }).catch((err: any) => String(err?.message))))

  // ---------- yah enregistre, puis la connexion tombe avant la réponse ----------
  cut.set('POST /threads', 1)
  const sentCut = await outils.sendTool($, { to: CTO, kind: 'info', subject: 'Coupé après écriture', message: 'x' })
  await pull()
  const cutCount = (await yah.threadHeaders($)).filter((h: any) => h.subject === 'Coupé après écriture').length
  check('coupure après écriture : rejoué sous la même clé, l\'outil dit parti, un seul fil chez yah', /n° \d+/.test(sentCut) && cutCount === 1, { sentCut, cutCount })
  const q5 = num(await outils.askTool($, { action: 'ask', subject: 'Coupé au bandeau', text: 'On coupe ?', options: ['Oui', 'Non'] }))
  await pull(); await vues.fetchBandBodies($)
  cut.set(`POST /threads/${q5}/messages`, 3)
  toasts.length = 0; submitted.length = 0
  await vues.bandAct($, q5, 'Non')
  await sleep(300)
  const choices5 = async () => ((await thread(q5))?.messages ?? []).filter((m: any) => m.choice !== undefined && m.choice !== null).length
  check('bandeau coupé après écriture : gardée, la session n\'a rien reçu, un choix chez yah', toasts.some(t => /gardée ici/.test(t)) && submitted.length === 0 && (await choices5()) === 1, { toasts, submitted, choices: await choices5() })
  vues.replayBand($, Date.now() + 60_000)
  await sleep(1500)
  t = await thread(q5)
  check('bandeau coupé après écriture : rejouée, toujours un seul choix, puis le tour de la session', (await choices5()) === 1 && t?.status === 'faite' && submitted.some(x => x.includes(`n° ${q5}`) && x.includes(': Non')), { choices: await choices5(), status: t?.status, submitted })

  // ---------- Un rôle archivé avec des demandes ouvertes ----------
  const pre = num(await outils.sendTool($, { to: CTO, kind: 'demande', subject: 'Avant l\'archivage', message: 'À faire.' }))
  const cto = (await as(CTO, 'GET', `/actors/${encodeURIComponent(CTO)}`)).body
  const archived = await as(BOSS, 'PUT', `/actors/${encodeURIComponent(CTO)}`, { group: cto?.group, manager: cto?.manager, status: 'archived' }, { version: cto?.version })
  check('le manager archive essai cto', archived.status === 200, archived)
  await pull()
  t = await thread(pre)
  check('archivage : la demande ouverte qu\'il portait est abandonnée', t?.status === 'abandonnee', t?.messages?.at(-1))
  const line4 = await fils.newsLine($)
  check('archivage : son auteur la retrouve, annoncée', !!line4 && line4.text.includes('ta demande « Avant l\'archivage » : abandonnée'), line4)
  list = await outils.taskTool($, { action: 'list' })
  check('archivage : elle quitte J\'attends', !new RegExp(`J'attends :[\\s\\S]*n° ${pre} `).test(list), list)
  const mine2 = threadsMod.viewsOf(ROLE, await yah.threadHeaders($))
  const srv2 = (await as(ROLE, 'GET', `/actors/${encodeURIComponent(ROLE)}/views`)).body
  for (const k of ['news', 'waiting'] as const) {
    check(`archivage : vue ${k} comme le serveur`, ids(mine2[k]) === ids(srv2[k]), { mod: ids(mine2[k]), yah: ids(srv2[k]) })
  }
if (fs.existsSync(M + '/screens.ts')) {
  // ---------- Copie d'écran : un yah qui ne la connaît pas encore (404) ----------
  const screens = await import(M + '/screens')
  const logBefore = fs.existsSync(base + '/errors.log') ? fs.readFileSync(base + '/errors.log', 'utf8') : ''
  const toastsBefore = toasts.length
  screens.screensBeat($, Date.now())
  await new Promise(r => setTimeout(r, 1500))
  const logAfter = fs.existsSync(base + '/errors.log') ? fs.readFileSync(base + '/errors.log', 'utf8') : ''
  check('écran : yah sans copies (404 du vrai serveur), rien de dit ni de cassé', logAfter === logBefore && toasts.length === toastsBefore, logAfter.slice(logBefore.length))
}
} catch (err: any) {
  bad++
  console.log('ERREUR', err?.stack ?? err)
}

{
  // Un battement de la session du bail : il faut un fs versionné (le verrou de la machine, le bail),
  // la racine du mod (sa version) et une inscription de la session dans le registre.
  const versions = new Map<string, number>()
  Object.assign($.fs, {
    stat: async (p: string) => { const s = fs.statSync(p); return { version: versions.get(p) ?? 1, kind: s.isFile() ? 'file' : s.isDirectory() ? 'dir' : 'other', mtimeMs: s.mtimeMs, size: s.size, realPath: fs.realpathSync(p) } },
    write: async (p: string, t: string, o?: any) => {
      const current = fs.existsSync(p) ? versions.get(p) ?? 1 : 0
      if (o?.ifVersion !== undefined && o.ifVersion !== current) return { isSet: false, version: current }
      fs.mkdirSync(p.slice(0, p.lastIndexOf('/')), { recursive: true }); fs.writeFileSync(p, t)
      versions.set(p, current + 1)
      return { isSet: true, version: current + 1 }
    },
    remove: async (p: string, o?: any) => {
      if (o?.ifVersion !== undefined && (versions.get(p) ?? 1) !== o.ifVersion) return { isDeleted: false }
      fs.rmSync(p, { force: true }); versions.delete(p)
      return { isDeleted: true }
    },
  })
  $.process.hookEnv = async () => ({ CLAUDE_PLUGIN_ROOT: process.env.BENCH_MOD! })
  fs.mkdirSync(base + '/sessions', { recursive: true })
  fs.writeFileSync(`${base}/sessions/${S.sid}.json`, JSON.stringify({ sid: S.sid, role: ROLE, name: 'essai', cwd: projects + '/essai', profile: 'default', transcript: '', busy: false, at: Date.now(), busyAt: Date.now(), pid: process.pid, term: { place: 'essai', window: 'essai', order: 0, visible: true } }))
  fs.rmSync(base + '/yah/leader.json', { force: true })
  for (let i = 0; i < 3 && sessionPuts.length === 0; i++) { await yah.yahBeat($, Date.now()); await sleep(200) }
  const refused = sessionPuts.filter(one => one.status >= 300)
  const sent = sessionPuts.flatMap(one => (one.body?.sessions ?? []).flatMap((s: any) => Object.keys(s)))
  check('sessions : la liste part et yah l\'accepte à chaque fois', sessionPuts.length > 0 && refused.length === 0, refused.map(one => one.status))
  check('sessions : ni inbox, ni tasks, ni doing, ni visible', !sent.some(k => ['inbox', 'tasks', 'doing', 'visible'].includes(k)), [...new Set(sent)])
  const listed = await as(ROLE, 'GET', `/machines/${HERE}/sessions`)
  const all = await as(ROLE, 'GET', '/sessions')
  const mine = (all.body?.machines ?? []).flatMap((m: any) => m.sessions ?? []).find((s: any) => s.sid === S.sid)
  check('sessions : yah tient la session publiée', !!mine, { listed: listed.status, all: all.status })
}
check('autonome : aucun en-tête Cloudflare Access n\'est parti', accessHeaders === 0, accessHeaders)
check('autonome : le dossier des projets est celui de client.json', yah.workspaceRoot() === projects)
console.log(`\n${ok} OK, ${bad} échec(s).`)
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!
console.log(`TEMPS (outils de yah) :`, Object.entries(timings).sort().map(([k, xs]) => `${k} : ${xs.length} appel(s), médiane ${median(xs).toFixed(1)} ms, max ${Math.max(...xs).toFixed(1)} ms`).join(' ; '))
console.log('OUTILS déclarés :', declaredTools.map(one => `${one.version} (${one.tools.map((t: any) => t.name).join(', ')})`).join(' ; '))
if (toasts.length) console.log('Toasts :', toasts)
const log = base + '/errors.log'
if (fs.existsSync(log)) console.log('errors.log :\n' + fs.readFileSync(log, 'utf8').slice(-3000))
process.exit(bad ? 1 : 0)
