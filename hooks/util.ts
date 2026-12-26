import { S } from './state'

// ---------- Utilitaires ----------

export const CHUNK = 4 * 1024 * 1024
const TITLE = /"customTitle":("(?:[^"\\]|\\.)*")/g

// Un nom de profil de claude-helper (CLAUDE_PROFILE).
export const PROFILE = /^[A-Za-z0-9_-]{1,40}$/

// Un mot d'une ligne de commande passée à un shell : tel quel s'il n'a rien que le shell interprète, sinon entre
// apostrophes.
export function quoted(text: string) {
  return /^[A-Za-z0-9_./=:@%+-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`
}

export function key(name: string) {
  return name.normalize('NFC').toLowerCase()
}

// Lance un programme, toujours depuis « / » : sans dossier donné, il partirait de celui de la session, et plus
// aucun ne démarre quand ce dossier a été supprimé (un dossier temporaire où elle travaillait), pas même celui
// qui écrit au journal. Les chemins passés sont donc absolus.
export async function exec($: any, argv: string[], init?: { stdin?: string; timeoutMs?: number }) {
  return $.process.run(argv, { ...init, cwd: '/' })
}

// Un texte venu d'une autre machine (une lettre, un texte de groupe de yah), réduit à du texte brut :
// tout ce qui peut passer à la ligne devient \n, les autres caractères de contrôle ou de format sont
// ôtés, sauf la tabulation.
export function plainText(text: string) {
  return text
    .replace(/\r\n?|[\u0085\u2028\u2029\v\f]/g, '\n')
    .replace(/[\p{Cc}\p{Cf}]/gu, c => (c === '\n' || c === '\t' ? c : ''))
}

// Écrit un fichier d'un coup : un fichier temporaire, puis renommé. Une extinction
// en pleine écriture laisse l'ancien contenu, jamais un fichier vide ou tronqué
// (le registre et les lettres sont lus par toutes les sessions).
// mode : celui du fichier écrit (chmod), sinon celui que donne $.fs.write (600).
// isWanted : relu juste avant le renommage ; faux, rien ne change (rend false).
// Une écriture qui échoue retire son fichier temporaire : le registre lit tout son dossier à chaque battement.
export async function writeAtomic($: any, path: string, text: string, mode?: string, isWanted?: () => boolean): Promise<boolean> {
  // Propre à chaque écriture, dans le dossier de la cible (mv reste un renommage) : deux processus
  // peuvent tenir la même conversation (un réveil en double), et un même processus écrire deux fois à la fois.
  const temp = `${path}.tmp-${S.pid ?? 'x'}-${crypto.randomUUID().slice(0, 8)}`
  let isMoved = false
  try {
    await $.fs.write(temp, text)
    if (mode) {
      const changed = await exec($, ['chmod', mode, temp])
      if (changed.exitCode !== 0) throw new Error(`${path} : mode ${mode} refusé (${changed.stderr.trim()})`)
    }
    if (isWanted && !isWanted()) return false
    const moved = await exec($, ['mv', '-f', temp, path])
    if (moved.exitCode !== 0) throw new Error(`${path} : écriture refusée (${moved.stderr.trim()})`)
    isMoved = true
    return true
  } finally {
    // Jamais écrit, ou déjà parti : rien à retirer, et l'erreur d'origine reste celle qui est dite.
    if (!isMoved) await $.fs.remove(temp).catch(() => undefined)
  }
}

export async function readJson($: any, path: string): Promise<any> {
  try {
    return (await $.fs.exists(path)) ? JSON.parse(await $.fs.read(path)) : undefined
  } catch {
    return undefined
  }
}

// Le dernier « customTitle » du transcript, en remontant au plus `depth` octets.
export async function lastTitle($: any, path: string, depth: number): Promise<string | undefined> {
  if (!path || !(await $.fs.exists(path))) return undefined
  const size = (await $.fs.stat(path)).size
  let end = size
  while (end > 0 && size - end < depth) {
    const offset = Math.max(0, end - CHUNK)
    const text: string = await $.fs.read(path, { offset, length: end - offset })
    const found = [...text.matchAll(TITLE)].at(-1)
    if (found?.[1]) return JSON.parse(found[1])
    end = offset
  }
  return undefined
}

// Le texte du dernier message de la session (ni sous-agent, ni ligne méta) écrit depuis `since` (ms),
// lu à la fin du transcript : appelé pendant un outil, c'est ce qu'elle a écrit juste avant de l'appeler.
// '' si elle n'a rien écrit depuis.
export async function textBeforeTool($: any, path: string, since: number): Promise<string> {
  if (!path || !(await $.fs.exists(path))) return ''
  const size = (await $.fs.stat(path)).size
  const offset = Math.max(0, size - CHUNK)
  const lines = (await $.fs.read(path, { offset, length: size - offset }) as string).split('\n')
  if (offset > 0) lines.shift()
  const parts: string[] = []
  let message: string | undefined
  for (const line of lines.reverse()) {
    if (!line.includes('"assistant"')) continue
    let row: any
    try { row = JSON.parse(line) } catch { continue }
    if (row.type !== 'assistant' || row.isSidechain || row.isMeta) continue
    if (Date.parse(row.timestamp) < since) break
    const texts = (Array.isArray(row.message?.content) ? row.message.content : [])
      .filter((one: any) => one?.type === 'text' && typeof one.text === 'string' && one.text.trim()).map((one: any) => one.text.trim())
    if (!texts.length) continue
    // Claude Code écrit chaque bloc d'un message sur sa propre ligne, sous le même message.id.
    if (message !== undefined && row.message?.id !== message) break
    message = row.message?.id
    parts.unshift(...texts)
  }
  return parts.join('\n\n')
}

// Les arguments de lancement du processus Claude Code de la session (S.pid).
export async function launchArgs($: any): Promise<string[]> {
  if (!S.pid) throw new Error('processus de la session inconnu : arguments de lancement illisibles')
  const out = await exec($, ['cat', `/proc/${S.pid}/cmdline`])
  if (out.exitCode !== 0) throw new Error(`/proc/${S.pid}/cmdline : ${out.stderr.trim()}`)
  return out.stdout.split('\u0000')
}

export function argAfter(args: string[], flags: string[]) {
  const i = args.findIndex(one => flags.includes(one))
  return i >= 0 ? args[i + 1] : undefined
}

// Le premier « rel » en remontant depuis le dossier de la session ; '' sinon.
export async function findUp($: any, rel: string, from: string = S.cwd): Promise<string> {
  let dir: string = from
  while (dir) {
    const here = `${dir === '/' ? '' : dir}/${rel}`
    if (await $.fs.exists(here)) return here
    if (dir === '/') return ''
    dir = dir.replace(/\/[^/]*$/, '') || '/'
  }
  return ''
}

// Le type de ce qu'une entrée de dossier désigne : un lien symbolique (un groupe
// ou une fiche tenus dans un autre dépôt) est suivi ; un lien mort n'est rien.
export async function kindOf($: any, dir: string, one: any): Promise<string> {
  if (one.kind !== 'other') return one.kind
  return (await $.fs.stat(`${dir}/${one.name}`).catch(() => ({ kind: 'other' }))).kind
}

export function hhmm(ms: number) {
  return new Date(ms).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
}

export function clip(text: string, max: number) {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

// Un champ de yah tenu sur une ligne, à l'écran comme dans un tour : un sujet (SUBJECT_MAX), une réponse
// proposée ou un nom extérieur (NAME_MAX), les plafonds de yah. yah refuse désormais un séparateur de ligne
// (U+2028, U+2029) à l'écriture, mais des fils anciens peuvent en porter.
export const SUBJECT_MAX = 120
export const NAME_MAX = 80
export function oneLine(text: string, max: number) {
  return clip(plainText(text), max)
}

// Un texte sans sa mise en forme markdown, ses paragraphes gardés.
export function plain(text: string) {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/(\*\*|__|`)/g, '')
    .replace(/^[ \t]*#+[ \t]+/gm, '')
    .replace(/^[ \t]*[-*][ \t]+/gm, '• ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// Coupé en fin de phrase avant max, sinon au dernier mot avec « … » ; les retours à la ligne restent.
export function cut(text: string, max: number) {
  if (text.length <= max) return text
  const head = text.slice(0, max)
  const end = Math.max(...['. ', '! ', '? ', '.\n', '!\n', '?\n', ' : '].map(mark => head.lastIndexOf(mark)))
  if (end > max / 3) return `${head.slice(0, end + 1).trim()} …`
  return `${head.slice(0, head.lastIndexOf(' ')).trim()}…`
}

// Au plus maxLines lignes et max caractères, coupé comme cut() ; une ligne longue compte pour
// ce qu'elle occupe à l'écran, à raison de 140 colonnes environ.
export function cutLines(text: string, maxLines: number, max: number) {
  const lines = text.split('\n')
  let used = 0, kept: string[] = []
  for (const line of lines) {
    used += Math.max(1, Math.ceil(line.length / 140))
    if (used > maxLines) break
    kept.push(line)
  }
  const head = kept.join('\n').trimEnd()
  if (kept.length === lines.length) return cut(text, max)
  return head ? `${cut(head, max).replace(/ …$|…$/, '')} …` : cut(text, Math.min(max, maxLines * 140))
}

export function since(ms: number, now: number) {
  const minutes = Math.round((now - ms) / 60000)
  return minutes < 1 ? 'à l\'instant' : minutes < 60 ? `depuis ${minutes} min` : `depuis ${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')}`
}

// Une empreinte du texte (cyrb53 et longueur), pour savoir s'il a changé ; pas une garde.
export function hashOf(text: string) {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ code, 2654435761)
    h2 = Math.imul(h2 ^ code, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return `${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)}:${text.length}`
}

// Un uuid tiré d'un texte, toujours le même pour le même texte : la clé d'idempotence d'un geste
// rejoué (yah n'en prend qu'un uuid). Quatre empreintes de 32 bits, aux graines distinctes.
export function stableUuid(text: string) {
  const part = (seed: number) => {
    let h = seed >>> 0
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 2654435761) >>> 0
    h = Math.imul(h ^ (h >>> 16), 2246822507) >>> 0
    h = Math.imul(h ^ (h >>> 13), 3266489909) >>> 0
    return ((h ^ (h >>> 16)) >>> 0).toString(16).padStart(8, '0')
  }
  const hex = part(0x9e3779b9) + part(0x85ebca6b) + part(0xc2b2ae35) + part(0x27d4eb2f)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${(8 + (parseInt(hex[16]!, 16) & 3)).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}
