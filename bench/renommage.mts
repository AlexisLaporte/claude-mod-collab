// Banc d'un rôle renommé dans yah : la session ouverte, la session fermée puis réveillée, les copies du poste.
// Le yah d'ici est simulé, dans la forme de ses échanges (GET /actors, /texts, /projects, /threads, /sessions).
// Lancé par test_bench.py : BENCH_HOME (un dossier vide), BENCH_MOD (la copie du mod).
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { check, clock, key, poste, readJson, run } from './poste.mts'
import type { Session } from './poste.mts'

const MACHINE = 'ici'

// ---------- Le yah simulé ----------
let seq = 100, knowsRenames = false
const actors = new Map<string, any>(), texts = new Map<string, any>(), threads = new Map<number, any>()
let machines: any[] = []
const addRole = (name: string, manager: string | null, status = 'active') => {
  actors.set(key(name), { kind: 'role', name, group: 'essai', manager, status, manages: manager === null || name === 'essai dev', seq: ++seq, formerNames: [] })
  texts.set(`card/${key(name)}`, { kind: 'card', role: name, version: 1, body: `# ${name}\nRôle : tu tiens ${name}.`, author: { machine: MACHINE, role: 'essai dev' }, at: 1, seq: ++seq })
}
const demand = (role: string, author = 'chief alpha') => {
  const id = ++seq
  threads.set(id, { id, seq: id, version: 1, kind: 'demande', subject: `demande ${id}`, author, channel: 'session', to: { actor: role }, assignee: role, status: 'ouverte', queue: 'now', rank: id,
    priority: 'P2', blocking: false, due: null, reminders: [], returnsOn: null, urgency: null, ref: null, owner: null, options: null, about: null, task: null, at: Date.now(), changedAt: Date.now(), closedAt: null,
    last: { id, kind: 'message', author, channel: 'session', at: Date.now() }, readers: [{ actor: author, upTo: id, unread: 0 }, { actor: role, upTo: 0, unread: 1 }] })
  return id
}
// late : ce que yah n'a pas encore renuméroté quand la relève passe (elle lit chaque route à son tour).
function rename(from: string, to: string, late: { texts?: boolean; threads?: boolean } = {}) {
  const row = actors.get(key(from))!
  actors.delete(key(from))
  actors.set(key(to), { ...row, name: to, formerNames: [...row.formerNames.filter((one: string) => one !== to), from], seq: ++seq })
  // Les subordonnés changent de manager sans nouveau repère.
  for (const one of actors.values()) if (one.manager && key(one.manager) === key(from)) one.manager = to
  const card = texts.get(`card/${key(from)}`)
  if (!late.texts) { texts.delete(`card/${key(from)}`); texts.set(`card/${key(to)}`, { ...card, role: to, seq: ++seq }) }
  if (late.threads) return
  const swap = (name: string | null) => (name && key(name) === key(from) ? to : name)
  for (const one of threads.values()) {
    if (![one.author, one.assignee].some(name => name && key(name) === key(from))) continue
    Object.assign(one, { seq: ++seq, author: swap(one.author), assignee: swap(one.assignee), to: { actor: swap(one.to.actor) }, last: { ...one.last, author: swap(one.last.author) },
      readers: one.readers.map((reader: any) => ({ ...reader, actor: swap(reader.actor) })) })
  }
}
function serve(method: string, path: string): { status: number; body?: unknown } {
  const asked = new URL(path, 'http://yah'), since = Number(asked.searchParams.get('since') ?? 0)
  const feed = (part: string, list: any[]) => ({ status: 200, body: { seq, more: false, [part]: list.filter(one => one.seq > since).sort((a, b) => a.seq - b.seq) } })
  if (method === 'PUT') return { status: 200, body: {} }
  switch (asked.pathname) {
    case '/actors': return feed('actors', [...actors.values()].map(one => { const { formerNames, ...rest } = one; return knowsRenames ? { ...rest, formerNames } : rest }))
    case '/texts': return feed('texts', [...texts.values()])
    case '/projects': return feed('projects', [{ name: 'essai', status: 'active', folder: null, seq: 1 }])
    case '/threads': return feed('threads', [...threads.values()])
    case '/sessions': return { status: 200, body: { seq, machines } }
    case '/delivery': return { status: 200, body: { version: 1, paused: null } }
    case '/reservations': return { status: 200, body: { reservations: [] } }
  }
  return { status: 404, body: { detail: 'inconnu' } }
}

const { B, base, seen, signed, toasts, asked, session, pull, opened, errors, closed, wake } = poste(process.env.BENCH_HOME!, MACHINE, serve)
const beat = async (one: Session) => { await one.roles.refreshFiche(one.$); await one.directory.refreshDirectory(one.$); await one.registry.writeEntry(one.$) }
const views = async (one: Session) => one.threads.viewsOf(one.S.role, await one.yah.threadHeaders(one.$))
const releve = () => readJson(base + '/yah/releve.json')

await run(async () => {
  addRole('chief alpha', null); addRole('essai dev', 'chief alpha'); addRole('essai ops', 'essai dev'); addRole('essai doc', 'chief alpha'); addRole('essai vieux', 'chief alpha', 'archived')
  texts.set('brief/essai', { kind: 'brief', group: 'essai', version: 1, body: '# Groupe\nLe but.\n\n## essai dev\nUne règle à lui.', author: {}, at: 1, seq: ++seq })
  const first = demand('essai dev')
  fs.writeFileSync(base + '/tasks/role-essai%20dev.json', JSON.stringify({ next: 5, now: [4], later: [], tasks: [{ id: 4, subject: 'tapée par la personne', status: 'pending', isRequest: true, createdAt: Date.now() }] }))

  // ---------- Un yah qui ne sait pas renommer ----------
  const one = await session(randomUUID(), { role: 'essai dev', name: 'essai dev' })
  await pull(one)
  await beat(one)
  check('sans formerNames : le rôle, sa fiche et sa file, comme avant', one.S.role === 'essai dev' && one.S.fiche?.name === 'essai dev' && (await views(one)).now.some((x: any) => x.id === first), one.S.fiche)
  check('sans formerNames : rien ne parle de renommage', !/renommé/.test(one.roles.ficheText()) && !toasts.length, toasts)

  // ---------- La session ouverte ----------
  knowsRenames = true
  const { sid } = one.S
  seen.contexts = 0
  rename('essai dev', 'essai api', { texts: true, threads: true })
  await pull(one)
  await beat(one)
  check('ouverte : elle prend le nouveau nom, sous le même identifiant', one.S.role === 'essai api' && one.S.sid === sid, one.S.role)
  check('ouverte : sa fiche suit, même si yah ne l\'a pas encore redonnée', one.S.fiche?.name === 'essai api' && /tu tiens essai dev/.test(one.S.fiche.text), one.S.fiche)
  check('ouverte : sa file suit, même avec des en-têtes d\'avant', (await views(one)).now.some((x: any) => x.id === first), await views(one))
  check('ouverte : la ligne dit l\'ancien nom et le nouveau', /s'appelait « essai dev » .* tu signes désormais « essai api »/.test(one.roles.ficheText()), one.roles.ficheText())
  check('ouverte : le contexte est redemandé, la personne prévenue une fois, aucun tour lancé', seen.contexts > 0 && toasts.filter(t => /« essai dev » s'appelle maintenant « essai api »/.test(t)).length === 1 && !asked.length, { contexts: seen.contexts, toasts, asked })
  check('ouverte : son inscription porte le nouveau nom', readJson(`${base}/sessions/${sid}.json`).role === 'essai api')
  check('ouverte : le nom de la session, qui était celui du rôle, suit', one.S.pendingName === 'essai api', one.S.pendingName)
  check('ouverte : la section du brief sous l\'ancien nom reste la sienne', /Une règle à lui/.test(one.S.fiche?.extra), one.S.fiche?.extra)
  check('liste du poste : passée sous le nouveau nom, rien sous l\'ancien', !fs.existsSync(base + '/tasks/role-essai%20dev.json') && readJson(base + '/tasks/role-essai%20api.json').tasks.length === 1, fs.readdirSync(base + '/tasks'))
  let kept = releve()
  check('relève : ni rôle ni fiche sous l\'ancien nom', !kept.actors.items['essai dev'] && !kept.texts.items['card/essai dev'] && !!kept.texts.items['card/essai api'], Object.keys(kept.texts.items))
  check('relève : le manager et l\'auteur renommés, sans nouveau repère', kept.actors.items['essai ops'].manager === 'essai api' && kept.texts.items['card/essai doc'].role === 'essai api', kept.actors.items['essai ops'])
  const tree = (await one.groups.loadGroups(one.$))[0]
  check('organigramme : le rôle une fois, son subordonné sous lui', tree?.members.filter((x: string) => /api|dev/.test(x)).join() === 'essai api' && tree.parent.get('essai ops') === 'essai api', tree?.members)
  await one.yah.yahThreads(one.$, [first]).catch(() => undefined)
  check('elle signe du nouveau nom', signed.at(-1) === 'essai api', signed.at(-1))

  // yah redonne la fiche et les en-têtes.
  const card = texts.get('card/essai dev')
  texts.delete('card/essai dev')
  texts.set('card/essai api', { ...card, role: 'essai api', version: 2, body: '# essai api\nRôle : tu tiens l\'API.', seq: ++seq })
  await pull(one)
  await beat(one)
  const quiet = seen.contexts
  await beat(one); await beat(one)
  check('yah redonne la fiche : la neuve', one.S.fiche?.version === 2 && /l'API/.test(one.S.fiche.text), one.S.fiche)
  check('ensuite, plus rien ne bouge', seen.contexts === quiet && toasts.length === 1, { contexts: seen.contexts, quiet, toasts })

  // ---------- Un nom libre reste ----------
  const free = await session(randomUUID(), { role: 'essai doc', name: 'ma session du soir' })
  await beat(free)
  rename('essai doc', 'essai textes')
  await pull(one)
  await beat(free)
  check('un nom de session donné par la personne reste', free.S.role === 'essai textes' && !free.S.pendingName, { role: free.S.role, pendingName: free.S.pendingName })
  check('l\'annuaire des autres : le nouveau nom, pas l\'ancien', await (async () => { await beat(one); return /essai textes/.test(one.G.directory.text) && !/essai doc \(/.test(one.G.directory.text) })(), one.G.directory?.text)

  // ---------- Deux renommages de suite, session ouverte ----------
  rename('essai textes', 'essai pages'); rename('essai pages', 'essai notes')
  await pull(one)
  await beat(free)
  check('deux de suite, ouverte : le dernier nom', free.S.role === 'essai notes' && free.S.fiche?.name === 'essai notes', free.S.role)
  check('deux de suite : la ligne dit les deux anciens', /« essai doc », puis « essai textes », puis « essai pages »/.test(free.roles.ficheText()), free.roles.ficheText().slice(0, 700))
  kept = releve()
  check('deux de suite : un seul rôle, une seule fiche', Object.keys(kept.actors.items).filter(k => /doc|textes|pages|notes/.test(k)).join() === 'essai notes' && Object.keys(kept.texts.items).filter(k => /doc|textes|pages|notes/.test(k)).join() === 'card/essai notes', Object.keys(kept.actors.items))

  // ---------- /role avec un ancien nom ----------
  const taker = await session(randomUUID())
  const said = await taker.roles.chooseRole(taker.$, 'Essai Vieux').catch((err: any) => String(err))
  check('/role : un rôle archivé reste refusé', /est archivé/.test(said), said)
  rename('essai vieux', 'essai ancien')
  await pull(one)
  const saidAgain = await taker.roles.chooseRole(taker.$, 'essai vieux').catch((err: any) => String(err))
  check('/role : archivé puis renommé, l\'ancien nom est refusé aussi', /est archivé/.test(saidAgain), saidAgain)
  addRole('essai web', 'chief alpha')
  rename('essai web', 'essai site')
  await pull(one)
  const taken = await taker.roles.chooseRole(taker.$, 'essai web').catch((err: any) => String(err))
  check('/role : l\'ancien nom prend le rôle actuel, sans créer de fiche', /« essai site » pris/.test(taken) && taker.S.role === 'essai site' && !taker.S.creating && !asked.length, { taken, asked })
  check('outil role : l\'ancien nom d\'un rôle déjà tenu', /déjà en place/.test(await taker.roles.takeRole(taker.$, 'essai web')))

  // ---------- Fermée pendant le renommage, puis réveillée ----------
  addRole('essai nuit', 'chief alpha'); addRole('essai neuf', 'chief alpha'); addRole('essai deja', 'chief alpha')
  const night = closed('essai nuit', 3), gone = closed('essai neuf', 40, false), already = closed('essai deja', 3)
  demand('essai nuit'); demand('essai neuf')
  const old = demand('essai deja')
  fs.writeFileSync(base + '/yah/reveils-fils.json', JSON.stringify({ 'essai deja': `${old}:${old}` }))
  rename('essai nuit', 'essai soir'); rename('essai soir', 'essai aube')
  rename('essai neuf', 'essai jeune'); rename('essai deja', 'essai vu')
  await pull(one)
  await wake(one, 4)
  const tabs = opened()
  check('fermée, deux renommages : sa dernière conversation est rouverte', tabs.filter(line => line.includes(night)).length === 1, tabs)
  check('fermée, conversation effacée : une session neuve sous le nom actuel', tabs.some(line => /--session-id/.test(line) && /essai jeune/.test(line)) && !tabs.some(line => line.includes(gone)), tabs)
  check('déjà réveillé pour cette demande sous l\'ancien nom : pas une seconde fois', !tabs.some(line => line.includes(already)), tabs)
  const woken = await session(night, { isStarted: false })
  await woken.identity.loadIdentity(woken.$, night, `${B}/transcripts/${night}.jsonl`)
  check('réveillée : le rôle actuel dès le démarrage', woken.S.role === 'essai aube', woken.S.role)
  woken.S.isStarted = true
  await beat(woken)
  check('réveillée : sa fiche dit ses anciens noms, et son nom suit', /« essai nuit », puis « essai soir »/.test(woken.roles.ficheText()) && woken.S.pendingName === 'essai aube', woken.S.pendingName)
  check('réveillée : sa demande est dans Maintenant', (await views(woken)).now.length === 1, await views(woken))

  // ---------- L'autre machine, encore sous l'ancien nom dans le cache ----------
  machines = [{ machine: 'ailleurs', seq: ++seq, published_at: Date.now() + clock.late, stale: false, sessions: [{ sid: randomUUID(), role: 'essai web', name: null, group: 'essai', state: 'idle', at: Date.now(), closedAt: null, open: true }] }]
  await pull(one)
  check('une session d\'ailleurs, sous l\'ancien nom, tient bien le rôle actuel', !!(await one.twins.twinOf(one.$, 'essai site', true)), await one.yah.yahRemoteEntries(one.$))

  // ---------- Revenu à son premier nom ; changé d'une majuscule ----------
  rename('essai api', 'essai dev')
  await pull(one)
  await beat(one)
  kept = releve()
  check('revenu à son premier nom : le rôle une fois, la session le suit', one.S.role === 'essai dev' && !kept.actors.items['essai api'] && !kept.texts.items['card/essai api'] && kept.actors.items['essai ops'].manager === 'essai dev', { role: one.S.role, actors: Object.keys(kept.actors.items) })
  check('revenu à son premier nom : la liste du poste aussi', readJson(base + '/tasks/role-essai%20dev.json').tasks.length === 1 && !fs.existsSync(base + '/tasks/role-essai%20api.json'), fs.readdirSync(base + '/tasks'))
  rename('essai dev', 'Essai Dev')
  await pull(one)
  await beat(one)
  check('une majuscule : le rôle garde sa fiche et sa liste', one.S.role === 'Essai Dev' && one.S.fiche?.name === 'Essai Dev' && readJson(base + '/tasks/role-essai%20dev.json').tasks.length === 1, { role: one.S.role, fiche: one.S.fiche?.name })
  const steady = seen.contexts
  await beat(one); await beat(one)
  check('puis plus rien ne bouge', seen.contexts === steady, { contexts: seen.contexts, steady })
  check('journal des erreurs vide', !errors(), errors())
})
