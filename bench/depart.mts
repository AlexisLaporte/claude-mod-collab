// Banc d'un rôle quitté, sur deux machines : une session en prend un autre, et aucune conversation plus ancienne
// ne se rouvre pour l'ancien, ni ici ni ailleurs. Le yah d'ici est simulé : il constate les départs à chaque
// publication, comme le vrai, et les rend avec GET /sessions.
// Lancé par test_bench.py : BENCH_HOME (un dossier vide), BENCH_MOD (la copie du mod).
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { check, clock, key, poste, readJson, run } from './poste.mts'
import type { Poste, Session } from './poste.mts'

// ---------- Le yah simulé ----------
let seq = 100, tellsDepartures = true
const actors: any[] = [], texts: any[] = [], threads: any[] = []
const machines = new Map<string, any>(), departures = new Map<string, any>()
const now = () => Date.now() + clock.late
const addRole = (name: string, manager: string | null) => {
  actors.push({ kind: 'role', name, group: 'essai', manager, status: 'active', manages: manager === null, formerNames: [], seq: ++seq })
  texts.push({ kind: 'card', role: name, version: 1, body: `# ${name}\nRôle : tu tiens ${name}.`, author: {}, at: 1, seq: ++seq })
}
const demand = (role: string) => {
  const id = ++seq, author = 'chief alpha'
  threads.push({ id, seq: id, version: 1, kind: 'demande', subject: `demande ${id}`, author, channel: 'session', to: { actor: role }, assignee: role, status: 'ouverte', queue: 'now', rank: id,
    priority: 'P2', blocking: false, due: null, reminders: [], returnsOn: null, urgency: null, ref: null, owner: null, options: null, about: null, task: null, at: now(), changedAt: now(), closedAt: null,
    last: { id, kind: 'message', author, channel: 'session', at: now() }, readers: [{ actor: author, upTo: id, unread: 0 }, { actor: role, upTo: 0, unread: 1 }] })
}
function serve(method: string, path: string, body: any): { status: number; body?: unknown } {
  const asked = new URL(path, 'http://yah'), since = Number(asked.searchParams.get('since') ?? 0)
  const feed = (part: string, list: any[]) => ({ status: 200, body: { seq, more: false, [part]: list.filter(one => one.seq > since) } })
  if (method === 'PUT') {
    const machine = asked.pathname.split('/')[2]!
    const before = new Map<string, any>((machines.get(machine)?.sessions ?? []).map((one: any) => [one.sid, one.role]))
    for (const one of body.sessions) {
      const was = before.get(one.sid)
      if (was && key(was) !== key(one.role ?? '')) departures.set(key(was), { role: was, at: now(), machine, sid: one.sid })
    }
    machines.set(machine, { machine, seq: ++seq, published_at: now(), stale: false, mod: body.mod, sessions: body.sessions.map((one: any) => ({ ...one, open: one.closedAt === null })) })
    return { status: 200, body: { seq } }
  }
  switch (asked.pathname) {
    case '/actors': return feed('actors', actors)
    case '/texts': return feed('texts', texts)
    case '/projects': return feed('projects', [{ name: 'essai', status: 'active', folder: null, seq: 1 }])
    case '/threads': return feed('threads', threads)
    case '/sessions': return { status: 200, body: { seq, machines: [...machines.values()], ...(tellsDepartures ? { departures: [...departures.values()] } : {}) } }
    case '/delivery': return { status: 200, body: { version: 1, paused: null } }
    case '/reservations': return { status: 200, body: { reservations: [] } }
  }
  return { status: 404, body: { detail: 'inconnu' } }
}

const here = poste(process.env.BENCH_HOME! + '/ici', 'ici', serve), there = poste(process.env.BENCH_HOME! + '/ailleurs', 'ailleurs', serve)
const has = (at: Poste, sid: string) => at.opened().some(line => line.includes(sid))
const said = (at: Poste, role: string) => at.errors().split('\n').filter(line => line.includes(`« ${role} » n'est pas rouvert`)).length
const close = async (one: Session) => one.registry.writeEntry(one.$, now())
const start = async (at: Poste, role: string) => {
  const sid = randomUUID(), transcript = `${at.B}/transcripts/${sid}.jsonl`
  fs.writeFileSync(transcript, '{}\n')
  const one = await at.session(sid, { role, name: role, transcript })
  await one.roles.refreshFiche(one.$)
  await one.registry.writeEntry(one.$)
  return one
}

await run(async () => {
  addRole('chief alpha', null)
  for (const name of ['essai dev', 'essai règles', 'essai neuf', 'essai calculs', 'essai doc', 'essai pages', 'essai tard', 'essai soir', 'essai libre']) addRole(name, 'chief alpha')
  // Les deux postes, chacun avec une session qui réveille ; la vieille conversation du rôle est ailleurs.
  const boss = await start(here, 'chief alpha'), far = await start(there, 'chief alpha')
  const dev = await start(here, 'essai dev')
  const oldThere = there.closed('essai dev', 5)
  await here.pull(boss); await there.pull(far)
  demand('essai dev')
  await here.pull(boss); await there.pull(far)
  await here.wake(boss, 1, [dev]); await there.wake(far, 1)
  check('rôle tenu : rien ne se rouvre', !here.opened().length && !there.opened().length, [here.opened(), there.opened()])

  // ---------- Le départ ----------
  const taken = await dev.roles.chooseRole(dev.$, 'essai règles')
  check('la session prend un autre rôle', dev.S.role === 'essai règles', taken)
  await there.wake(far, 1)
  check('ailleurs, avant la relève : rien non plus', !there.opened().length, there.opened())
  await here.pull(boss); await there.pull(far)
  check('yah a constaté le départ', departures.get('essai dev')?.sid === dev.S.sid, [...departures.values()])
  await here.wake(boss, 2, [dev]); await there.wake(far, 2)
  check('ensuite, sur les deux machines : toujours fermée', !here.opened().length && !there.opened().length, [here.opened(), there.opened()])
  const other = await start(there, 'essai libre')
  await there.wake(other, 2, [far])
  check('le journal dit pourquoi, une fois, quelle que soit la session qui réveille', said(there, 'essai dev') === 1, there.errors())

  // ---------- Repris ----------
  const again = await start(there, 'essai dev')
  await there.pull(far); await here.pull(boss)
  await close(again)
  clock.late += 3 * 60_000
  for (const one of [boss, dev]) await one.registry.writeEntry(one.$)
  for (const one of [far, other]) await one.registry.writeEntry(one.$)
  await there.pull(far); await here.pull(boss)
  await there.wake(far, 2, [other]); await here.wake(boss, 2, [dev])
  check('repris puis fermé : sa nouvelle conversation se rouvre, la vieille non', has(there, again.S.sid) && !has(there, oldThere) && !here.opened().length, there.opened())

  // ---------- Conversation effacée : pas de session neuve non plus ----------
  const fresh = await start(here, 'essai neuf')
  there.closed('essai neuf', 40, false)
  await here.pull(boss); await there.pull(far)
  await fresh.roles.chooseRole(fresh.$, 'essai calculs')
  demand('essai neuf')
  await here.pull(boss); await there.pull(far)
  await there.wake(far, 2, [other])
  check('rôle quitté, conversation effacée : aucune session neuve', !there.opened().some(line => line.includes('--session-id')) && said(there, 'essai neuf') === 1, there.opened())

  // ---------- La vieille conversation sur le même poste, avant que yah ne sache ; puis le rôle renommé ----------
  const doc = await start(here, 'essai doc'), oldDoc = here.closed('essai doc', 1)
  demand('essai doc')
  await here.pull(boss)
  await doc.roles.chooseRole(doc.$, 'essai pages')
  await here.wake(boss, 2, [dev, doc, fresh])
  check('même poste, avant que yah ne le sache : la vieille conversation reste fermée', !has(here, oldDoc) && !departures.has('essai doc') && said(here, 'essai doc') === 1, [here.opened(), here.errors()])
  const row = actors.find(one => one.name === 'essai doc'), card = texts.find(one => one.role === 'essai doc')
  Object.assign(row, { name: 'essai notes', formerNames: ['essai doc'], seq: ++seq }); Object.assign(card, { role: 'essai notes', seq: ++seq })
  Object.assign(threads.at(-1), { assignee: 'essai notes', to: { actor: 'essai notes' }, seq: ++seq })
  demand('essai notes')
  tellsDepartures = false
  await here.pull(boss)
  await here.wake(boss, 2, [dev, doc, fresh])
  check('renommé après le départ : le départ noté ici vaut sous le nouveau nom', !has(here, oldDoc) && said(here, 'essai notes') === 1, here.opened())
  tellsDepartures = true

  // ---------- yah l'apprend bien plus tard ----------
  const late = await start(here, 'essai tard')
  await here.pull(boss)
  await late.roles.chooseRole(late.$, 'essai soir')
  const next = await start(here, 'essai tard')
  clock.late += 5_000
  await close(next)
  clock.late += 3 * 60_000
  demand('essai tard')
  for (const one of [boss, dev, doc, fresh, late]) await one.registry.writeEntry(one.$)
  await here.pull(boss)
  check('publié après la reprise : yah date le départ trop tard', departures.get('essai tard')?.at > readJson(`${here.base}/sessions/${next.S.sid}.json`).closedAt, departures.get('essai tard'))
  await here.wake(boss, 2, [dev, doc, fresh, late])
  check('l\'heure notée ici l\'emporte : la reprise se rouvre', has(here, next.S.sid), here.opened())

  // ---------- Un yah qui ne rend pas les départs ----------
  tellsDepartures = false
  await there.pull(far)
  const oldRules = there.closed('essai pages', 3)
  await close(doc)
  demand('essai pages')
  await here.pull(boss); await there.pull(far)
  await there.wake(far, 2, [other])
  check('sans departures : une session fermée ici, plus récente, garde la main', !has(there, oldRules), there.opened())
  const alone = there.closed('essai libre2', 3)
  addRole('essai libre2', 'chief alpha'); demand('essai libre2')
  await there.pull(far); await there.wake(far, 2, [other])
  check('sans départ connu : le réveil marche comme avant', has(there, alone), there.opened())
  check('aucune autre erreur au journal', [here, there].every(at => at.errors().split('\n').filter(Boolean).every(line => /n'est pas rouvert|sans effet/.test(line))), [here.errors(), there.errors()])
})
