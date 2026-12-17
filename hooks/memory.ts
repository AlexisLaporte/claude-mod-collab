import { S } from './state'

// ---------- Mémoire ----------
// La mémoire automatique de Claude Code (projects/<dossier>/memory/) : son index,
// MEMORY.md, est relu à chaque session ; un fichier de mémoire se lit en entier
// à chaque ouverture. Trop lourds, ils coûtent à chaque tour : la ligne sous
// l'invite le signale, /role ▸ mémoire montre le détail.

// L'index : une ligne courte par mémoire ; au-delà, il est devenu un contenu.
const INDEX_MAX_CHARS = 8000
const INDEX_MAX_LINES = 120
// Un fichier de mémoire au-delà : un journal, à scinder ou dégraisser (skill session:memory).
const FILE_MAX_BYTES = 10 * 1024

export type MemoryFile = { name: string; path: string; size: number }
export type Finding = { level: 'error' | 'warn'; category: string; file: string; message: string }
export type MemoryReport = { dir: string; files: MemoryFile[]; findings: Finding[] }

// Le dossier de mémoire de la session, d'après les fichiers envoyés au dernier tour.
export function memoryDir(files: { path: string; kind: string }[]): string | undefined {
  return files.find(one => one.kind === 'memory' && one.path.endsWith('/MEMORY.md'))?.path.replace(/\/MEMORY\.md$/, '')
}

async function filesOf($: any, dir: string): Promise<MemoryFile[]> {
  const out: MemoryFile[] = []
  for (const one of await $.fs.list(dir)) {
    if (one.kind !== 'file' || !one.name.endsWith('.md')) continue
    const path = `${dir}/${one.name}`
    out.push({ name: one.name, path, size: (await $.fs.stat(path)).size })
  }
  return out.sort((a, b) => b.size - a.size)
}

// Ce qui est trop lourd dans la mémoire de la session ; la ligne sous l'invite le montre.
export async function checkMemory($: any, files: { path: string; kind: string; content: string }[]) {
  const problems: string[] = []
  const dir = memoryDir(files)
  if (dir) {
    const index = files.find(one => one.path === `${dir}/MEMORY.md`)!
    const lines = index.content.split('\n').length
    if (index.content.length > INDEX_MAX_CHARS || lines > INDEX_MAX_LINES) {
      problems.push(`index ${Math.round(index.content.length / 1000)} k car., ${lines} lignes`)
    }
    const heavy = (await filesOf($, dir)).filter(one => one.name !== 'MEMORY.md' && one.size > FILE_MAX_BYTES).length
    if (heavy) problems.push(`${heavy} fichier(s) de plus de 10 Ko`)
  }
  const next = problems.length ? `mémoire lourde : ${problems.join(', ')} (/role ▸ mémoire)` : undefined
  if (next === S.memoryWarn) return
  S.memoryWarn = next
  $.ui.invalidate('ui.render')
}

// Les fichiers de la mémoire et ce que drift-lint y relève (chemins morts, index, volume…).
export async function memoryReport($: any, dir: string): Promise<MemoryReport> {
  const out = await $.process.run(['drift-lint', 'memory', '--json', dir])
  // Code 1 : au moins une erreur relevée ; au-delà, drift-lint a échoué.
  if (out.exitCode > 1) throw new Error(`drift-lint : ${out.stderr.trim() || `code ${out.exitCode}`}`)
  const findings: Finding[] = Object.values(JSON.parse(out.stdout) as Record<string, Finding[]>).flat()
  return { dir, files: await filesOf($, dir), findings }
}
