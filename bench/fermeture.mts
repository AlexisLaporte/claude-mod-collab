// Banc de la fermeture d'une session : elle reste notée fermée, qu'un battement soit en cours ou que la machine
// soit lente. Le crochet est celui que register pose ; le moteur coupe toute la fin de session à 1,5 s.
// Lancé par test_bench.py : BENCH_HOME (un dossier vide), BENCH_MOD (la copie du mod).
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { check, poste, readJson, run } from './poste.mts'
import { addRole, serve } from './yah-simule.mts'

const BOUND_MS = 1500
const at = poste(process.env.BENCH_HOME!, 'ici', serve)
const pause = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
const entry = (sid: string) => readJson(`${at.base}/sessions/${sid}.json`)
let count = 0
// Une session dont chaque appel au système prend ms ; un signal levé coupe l'appel en vol, et le processus qu'il attend.
async function start(ms: number) {
  const sid = randomUUID(), one = await at.session(sid, { role: 'essai dev', name: 'essai dev' })
  const M = `${at.B}/processus-${++count}/hooks`, hooks = new Map<string, any>()
  ;(await import(M + '/register')).register(((event: string, ...rest: any[]) => { if (!hooks.has(event)) hooks.set(event, rest.at(-1)) }) as any, {} as any)
  const slow = (signal?: AbortSignal) => {
    const cut = <T,>(work: () => Promise<T>) => new Promise<T>((done, fail) => {
      if (signal?.aborted) return fail(new Error('coupé'))
      signal?.addEventListener('abort', () => fail(new Error('coupé')), { once: true })
      pause(ms).then(() => (signal?.aborted ? undefined : work().then(done, fail)))
    })
    const launch = (argv: string[], o: any = {}) => new Promise<any>((done, fail) => {
      if (signal?.aborted) return fail(new Error('coupé'))
      const child = spawn(argv[0]!, argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] })
      signal?.addEventListener('abort', () => { child.kill('SIGKILL'); fail(new Error('coupé')) }, { once: true })
      let stdout = '', stderr = ''
      child.stdout.on('data', d => { stdout += d }); child.stderr.on('data', d => { stderr += d })
      child.on('error', fail)
      child.on('exit', code => setTimeout(() => done({ exitCode: code, stdout, stderr }), ms))
      child.stdin.on('error', () => undefined); child.stdin.end(o.stdin ?? '')
    })
    const files = Object.fromEntries(Object.entries(one.$.fs).map(([name, fn]: any) => [name, (...a: any[]) => cut(() => fn(...a))]))
    return { ...one.$, fs: files, process: { ...one.$.process, run: launch } }
  }
  const live = slow()
  await one.registry.writeEntry(live)
  const end = async (reason = 'prompt_input_exit') => {
    const stop = new AbortController(), timer = setTimeout(() => stop.abort(), BOUND_MS)
    const $ = slow(stop.signal)
    await Promise.race([hooks.get('session.end')($, { reason, sessionId: sid, resume: { id: sid } }, async (e: any) => e), pause(BOUND_MS)]).catch(() => undefined)
    clearTimeout(timer); stop.abort()
  }
  return { ...one, sid, live, end }
}

await run(async () => {
  addRole('essai dev', null)

  // ---------- Un battement en cours, ou qui part juste après ----------
  const lost: number[] = []
  for (const lead of [-120, -90, -60, -45, -30, -15, 0, 15, 30, 60, 90, 120]) {
    const one = await start(15)
    // Quelque chose à écrire : la session vient de finir un tour.
    one.S.busy = true
    const beat = pause(Math.max(0, lead)).then(() => one.registry.writeEntry(one.live))
    await pause(Math.max(0, -lead))
    await one.end()
    await beat.catch(() => undefined)
    await pause(150)
    if (!entry(one.sid).closedAt) lost.push(lead)
  }
  check('un battement autour de la fermeture ne l\'efface pas', !lost.length, `effacée quand le battement part à ${lost.join(', ')} ms`)

  const later = await start(5)
  await later.end()
  for (let i = 0; i < 50 && !entry(later.sid).closedAt; i++) await pause(20)
  later.S.busy = true
  await later.registry.writeEntry(later.live)
  check('un battement après la fermeture ne l\'efface pas', !!entry(later.sid).closedAt)

  // ---------- Une machine lente ----------
  const cut: number[] = []
  for (const ms of [50, 100, 200, 300, 400, 600, 1000]) {
    const one = await start(ms)
    await one.end()
    await pause(300)
    if (!entry(one.sid).closedAt) cut.push(ms)
  }
  check('une machine lente : la fermeture est notée quand même', !cut.length, `perdue à ${cut.join(', ')} ms par appel`)
  const left = fs.readdirSync(at.base + '/sessions').filter(name => name.includes('.tmp-'))
  check('aucun fichier provisoire ne reste', !left.length, left)

  // ---------- Ce qui ne doit pas changer ----------
  const taken = await start(5), other = spawn('bash', ['-c', 'exec -a claude sleep 30'], { stdio: 'ignore' })
  await pause(100)
  fs.writeFileSync(`${at.base}/sessions/${taken.sid}.json`, JSON.stringify({ ...entry(taken.sid), pid: other.pid, at: Date.now() }))
  await taken.end()
  await pause(200)
  check('rouverte par un autre processus : son inscription reste la sienne', entry(taken.sid).pid === other.pid && !entry(taken.sid).closedAt, entry(taken.sid))
  other.kill()
  const tools = at.B + '/outils', path = process.env.PATH
  fs.mkdirSync(tools)
  process.env.PATH = `${tools}:${path}`
  for (const [state, isNoted] of [['stopping', false], ['running', true], ['', false]] as const) {
    fs.writeFileSync(tools + '/systemctl', `#!/bin/sh\necho ${state}\n`, { mode: 0o755 })
    const one = await start(5)
    await one.end('other')
    await pause(200)
    check(`machine « ${state || 'sans réponse'} » : ${isNoted ? 'fermée' : 'perdue, à rouvrir'}`, !!entry(one.sid).closedAt === isNoted)
  }
  process.env.PATH = path
  const same = await start(5)
  await same.end('resume')
  same.$.clock.now = async () => Date.now() + 60_000
  same.live.clock.now = same.$.clock.now
  await same.registry.writeEntry(same.live)
  check('la même conversation reprise dans ce processus : de nouveau ouverte', !entry(same.sid).closedAt)
})
