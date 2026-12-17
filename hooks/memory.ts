import { S } from './state'

// ---------- Mémoire ----------
// La mémoire automatique de Claude Code (projects/<dossier>/memory/) : son index,
// MEMORY.md, est relu à chaque session ; un fichier de mémoire se lit en entier
// à chaque ouverture. Trop lourds, ils coûtent à chaque tour : la ligne sous
// l'invite le signale, /role ▸ consignes injectées montre l'index.

// L'index : une ligne courte par mémoire ; au-delà, il est devenu un contenu.
const INDEX_MAX_CHARS = 8000
const INDEX_MAX_LINES = 120
// Un fichier de mémoire au-delà : un journal, à scinder ou dégraisser (skill memory).
const FILE_MAX_BYTES = 10 * 1024

// Ce qui est trop lourd dans la mémoire de la session, d'après les fichiers envoyés au dernier tour.
export async function checkMemory($: any, files: { path: string; kind: string; content: string }[]) {
  const problems: string[] = []
  for (const index of files.filter(one => one.kind === 'memory' && one.path.endsWith('/MEMORY.md'))) {
    const lines = index.content.split('\n').length
    if (index.content.length > INDEX_MAX_CHARS || lines > INDEX_MAX_LINES) {
      problems.push(`index ${Math.round(index.content.length / 1000)} k car., ${lines} lignes`)
    }
    const dir = index.path.replace(/\/MEMORY\.md$/, '')
    let heavy = 0
    for (const one of await $.fs.list(dir)) {
      if (one.kind === 'file' && one.name.endsWith('.md') && one.name !== 'MEMORY.md' && (await $.fs.stat(`${dir}/${one.name}`)).size > FILE_MAX_BYTES) heavy++
    }
    if (heavy) problems.push(`${heavy} fichier(s) de plus de 10 Ko`)
  }
  const next = problems.length ? `mémoire lourde : ${problems.join(', ')} (skill memory)` : undefined
  if (next === S.memoryWarn) return
  S.memoryWarn = next
  $.ui.invalidate('ui.render')
}
