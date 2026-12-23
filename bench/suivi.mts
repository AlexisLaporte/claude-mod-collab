// Banc du rôle renommé et du rôle quitté contre un vrai yah, sur deux machines : ce que renommage.mts et depart.mts
// essaient sur un yah simulé, avec ses vrais échanges.
// Lancé par test_bench.py, qui a créé les rôles : YAH_URL, MACHINE_HERE et TOKEN_HERE, MACHINE_OTHER et TOKEN_OTHER,
// BENCH_HOME (un dossier vide), BENCH_MOD (la copie du mod).
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { check, clock, poste, readJson, run } from './poste.mts'
import type { Poste, Session } from './poste.mts'

clock.isReal = true
const env = process.env, HERE = env.MACHINE_HERE!, OTHER = env.MACHINE_OTHER!
const TOKENS: Record<string, string> = { [HERE]: env.TOKEN_HERE!, [OTHER]: env.TOKEN_OTHER! }
const send = (machine: string) => async (method: string, path: string, body: any, headers: Record<string, string> = {}) => {
  const answer = await fetch(env.YAH_URL + path, { method, headers: { ...headers, 'Content-Type': 'application/json', Authorization: `Bearer ${TOKENS[machine]}` }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await answer.text()
  return { status: answer.status, body: text ? JSON.parse(text) : undefined }
}
const here = poste(env.BENCH_HOME! + '/ici', HERE, send(HERE)), there = poste(env.BENCH_HOME! + '/ailleurs', OTHER, send(OTHER))

// chief alpha, comme le ferait sa session.
const chief = { 'Yah-Session': randomUUID(), 'Yah-Role': 'chief%20alpha' }
async function rename(from: string, name: string) {
  const path = `/actors/${encodeURIComponent(from)}`, row = (await send(HERE)('GET', path, undefined)).body
  const answer = await send(HERE)('PUT', path, { group: row.group, manager: row.manager, status: row.status, name }, { ...chief, 'If-Match': `"${row.version}"` })
  if (answer.status !== 200) throw new Error(`renommer « ${from} » : ${answer.status} ${JSON.stringify(answer.body)}`)
}
async function demand(role: string): Promise<number> {
  const answer = await send(HERE)('POST', '/threads', { kind: 'demande', to: { actor: role }, subject: `Essai pour ${role}`, text: 'Un essai.', priority: 'P2' }, { ...chief, 'Idempotency-Key': randomUUID() })
  if (!answer.body?.id) throw new Error(`demande à « ${role} » : ${answer.status} ${JSON.stringify(answer.body)}`)
  return answer.body.id
}
const start = async (at: Poste, role: string) => {
  const sid = randomUUID(), transcript = `${at.B}/transcripts/${sid}.jsonl`
  fs.writeFileSync(transcript, '{}\n')
  const one = await at.session(sid, { role, name: role, transcript })
  await beat(one)
  return one
}
const beat = async (one: Session) => { await one.roles.refreshFiche(one.$); await one.directory.refreshDirectory(one.$); await one.registry.writeEntry(one.$) }
const now = async (one: Session): Promise<number[]> => one.threads.viewsOf(one.S.role, await one.yah.threadHeaders(one.$)).now.map((x: any) => x.id)
const has = (at: Poste, sid: string) => at.opened().filter(line => line.includes(sid)).length
const said = (at: Poste, role: string) => at.errors().split('\n').filter(line => line.includes(`« ${role} » n'est pas rouvert`)).length
const known = (at: Poste, wanted: RegExp) => {
  const { actors, texts } = readJson(at.base + '/yah/releve.json')
  return [...Object.keys(actors.items), ...Object.keys(texts.items)].filter(one => wanted.test(one)).join()
}

await run(async () => {
  const boss = await start(here, 'chief alpha'), far = await start(there, 'chief alpha')
  await here.pull(boss); await there.pull(far)
  await beat(boss); await beat(far)

  // ---------- Renommé, session ouverte ----------
  const dev = await start(here, 'essai dev'), first = await demand('essai dev')
  await here.pull(boss)
  await beat(dev)
  check('avant : la fiche et la demande', dev.S.fiche?.name === 'essai dev' && (await now(dev)).includes(first), dev.S.fiche)
  await rename('essai dev', 'essai api')
  await here.pull(boss); await there.pull(far)
  await beat(dev); await beat(boss); await beat(far)
  check('ouverte : le nouveau nom, la même fiche, la même demande', dev.S.role === 'essai api' && dev.S.fiche?.name === 'essai api' && (await now(dev)).includes(first), { role: dev.S.role, fiche: dev.S.fiche?.name, now: await now(dev) })
  check('ouverte : sa fiche dit l\'ancien nom, sans tour lancé', /s'appelait « essai dev »/.test(dev.roles.ficheText()) && !here.asked.length, dev.roles.ficheText().slice(0, 500))
  check('sur les deux postes : rien sous l\'ancien nom, pas de doublon', [here, there].every(at => known(at, /essai (dev|api)$/) === 'essai api,card/essai api'), [known(here, /essai (dev|api)$/), known(there, /essai (dev|api)$/)])
  const tree = (await far.groups.loadGroups(far.$))[0]
  check('organigramme de l\'autre poste : le subordonné sous le nouveau nom', tree?.parent.get('essai ops') === 'essai api', [...(tree?.parent ?? [])])
  check('annuaire : le nouveau nom seulement', /- essai api \(/.test(boss.G.directory?.text) && !/- essai dev \(/.test(boss.G.directory?.text), boss.G.directory?.text)
  check('signer encore de l\'ancien nom : yah l\'accepte et rend la demande', (await send(HERE)('GET', `/threads?ids=${first}`, undefined, { 'Yah-Session': dev.S.sid, 'Yah-Role': 'essai%20dev' })).body?.threads?.[0]?.assignee === 'essai api')
  await rename('essai api', 'essai web'); await rename('essai web', 'essai site')
  await here.pull(boss)
  await beat(dev)
  check('deux renommages de suite : le dernier nom, les anciens dans l\'ordre', dev.S.role === 'essai site' && /« essai dev », puis « essai api », puis « essai web »/.test(dev.roles.ficheText()) && known(here, /essai (dev|api|web|site)$/) === 'essai site,card/essai site', known(here, /essai (dev|api|web|site)$/))
  check('l\'outil role, avec le premier nom : déjà en place', /déjà en place/.test(await dev.roles.takeRole(dev.$, 'essai dev')))

  // ---------- Renommé deux fois, session fermée, puis réveillée ----------
  const night = there.closed('essai nuit', 3), asked = await demand('essai nuit')
  await rename('essai nuit', 'essai soir'); await rename('essai soir', 'essai aube')
  await there.pull(far)
  await there.wake(far, 2)
  check('fermée, deux renommages : sa conversation est rouverte, une fois', has(there, night) === 1, there.opened())
  const woken = await there.session(night, { isStarted: false })
  await woken.identity.loadIdentity(woken.$, night, `${there.B}/transcripts/${night}.jsonl`)
  woken.S.isStarted = true
  await beat(woken)
  check('réveillée : le nom actuel, sa demande', woken.S.role === 'essai aube' && (await now(woken)).includes(asked), woken.S.role)
  await there.pull(far); await here.pull(boss)
  check('un renommage n\'est pas un départ', !(await boss.yah.yahDepartures(boss.$)).length, await boss.yah.yahDepartures(boss.$))

  // ---------- Quitté pour un autre rôle ----------
  const calc = await start(here, 'essai calculs'), old = there.closed('essai calculs', 5)
  await here.pull(boss); await there.pull(far)
  await calc.roles.chooseRole(calc.$, 'essai règles')
  await demand('essai calculs')
  await here.pull(boss); await there.pull(far)
  const [left] = await far.yah.yahDepartures(far.$)
  check('yah rend le départ à l\'autre poste', left?.role === 'essai calculs' && left.sid === calc.S.sid && left.machine === HERE, left)
  await there.wake(far, 2)
  check('l\'autre poste ne rouvre pas la vieille conversation, et le dit une fois', !has(there, old) && said(there, 'essai calculs') === 1, [there.opened(), there.errors()])
  await rename('essai calculs', 'essai chiffres')
  await there.pull(far)
  await there.wake(far, 2)
  check('renommé après le départ : toujours fermée', !has(there, old), there.opened())
  // ---------- Le même poste ----------
  const doc = await start(here, 'essai doc'), oldDoc = here.closed('essai doc', 1)
  await here.pull(boss)
  await doc.roles.chooseRole(doc.$, 'essai pages')
  await demand('essai doc')
  await here.wake(boss, 2, [dev, calc, doc])
  await here.pull(boss)
  await here.wake(boss, 2, [dev, calc, doc])
  check('même poste, avant et après la réponse de yah : rien ne se rouvre', !has(here, oldDoc) && said(here, 'essai doc') === 1, [here.opened(), here.errors()])

  // ---------- Repris ----------
  const again = await start(there, 'essai chiffres')
  await there.pull(far)
  clock.late += 5_000
  await again.registry.writeEntry(again.$, Date.now() + clock.late)
  clock.late += 125_000
  for (const one of [far, woken]) await one.registry.writeEntry(one.$)
  for (const one of [boss, dev, calc, doc]) await one.registry.writeEntry(one.$)
  await there.wake(far, 2)
  check('repris puis fermé : la nouvelle conversation se rouvre, la vieille non', has(there, again.S.sid) === 1 && !has(there, old), there.opened())

  check('aucune autre erreur au journal', [here, there].every(at => at.errors().split('\n').filter(Boolean).every(line => /n'est pas rouvert|sans effet/.test(line))), [here.errors(), there.errors()])
})
