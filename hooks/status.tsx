import { archivedNamed, titleOf } from './cards'
import { readTexts } from './store'
import { twinLabel, twinOf } from './twins'
import { L, S } from './state'
import type { Status } from './state'
import { hhmm, key } from './util'
import { keptCounts, mailPause, publishedMod, yahMoved, yahQueued } from './yah'
import { modStatus } from './version'

// ---------- Ligne sous l'invite ----------

// La ligne sous l'invite : le rôle et le groupe de la session, et une alerte
// (rôle archivé, fiche introuvable, rôle tenu par une autre session). Les sessions qui
// attendent la personne sont signalées par les titres d'onglets du terminal.
export async function showStatus($: any) {
  const next: Status = { group: S.group }
  if (S.fiche) {
    const title = titleOf(S.fiche)
    next.role = `${key(title) === key(S.fiche.name) ? title : `${title} (${S.fiche.name})`}${S.fiche.isManager ? ' · manager' : ''}`
    const twin = await twinOf($, S.fiche.name)
    if (S.heldBy) next.warn = `conversation déjà ouverte par le processus ${S.heldBy} : celle-ci ne s'inscrit pas`
    else if (twin) next.warn = `aussi tenu par ${twinLabel(twin)}`
  } else if (S.role) {
    next.warn = (await archivedNamed($, S.role)) ? `rôle « ${S.role} » archivé`
      : (await readTexts($)) ? `rôle « ${S.role} » : fiche introuvable` : 'fiches pas encore relevées de yah sur cette machine'
  }
  // Prime sur toute autre alerte : sans prompt.context, la session ne sait rien de son rôle.
  if (S.contextCut) next.warn = `cette session ne reçoit ni sa fiche, ni ses tâches, ni l'annuaire : sur le profil ${S.claudeProfile ?? S.profile}, cc-plugin-sec-default bloque les consignes du mod`
  if (S.memoryWarn) next.memory = S.memoryWarn
  // Le courrier : la pause que la personne a posée, et ce qui attend yah dans la file de la machine.
  const pause = await mailPause($)
  const queued = await yahQueued($)
  const moved = await movedLine($)
  const mail = [pause ? `courrier en pause depuis ${hhmm(pause.since)}` : '', moved ?? (queued ? `${queued} message(s) en attente de yah` : '')].filter(Boolean)
  if (mail.length) next.mail = mail.join(' · ')
  const mod = await modStatus($, () => publishedMod($)).catch((err: any) => `mod collab : ${err?.message ?? err}`)
  if (mod) next.mod = mod
  if (JSON.stringify(next) === JSON.stringify(L.status)) return
  L.status = next
  $.ui.invalidate('ui.render')
}

// yah est passé aux fils : ce que cette session garde pour la mise à jour du mod. Après un rechargement
// du mod (qui retentera une écriture), ce qui est gardé suffit à le dire.
async function movedLine($: any): Promise<string | undefined> {
  const { letters, answers, gestures } = await keptCounts($)
  if (!yahMoved() && !answers && !gestures) return undefined
  const parts = [letters ? `${letters} lettre(s)` : '', answers ? `${answers} réponse(s) de toi` : '', gestures ? `${gestures} geste(s)` : ''].filter(Boolean)
  return `yah est passé aux fils, ce mod attend sa mise à jour${parts.length ? ` ; gardés ici jusque-là : ${parts.join(', ')}` : ''}`
}

export function statusRow($: any, e: any) {
  const { Box, Text } = $.ui.resolve(e)
  const items: any[] = []
  if (L.status.role) items.push(<Text key="role"><Text dimColor>rôle </Text><Text bold>{L.status.role}</Text></Text>)
  if (L.status.group) items.push(<Text key="group"><Text dimColor>groupe </Text>{L.status.group}</Text>)
  if (L.status.warn) items.push(<Text key="warn" color="warning">⚠ {L.status.warn}</Text>)
  if (L.status.mail) items.push(<Text key="mail" color="warning">✉ {L.status.mail}</Text>)
  if (L.status.memory) items.push(<Text key="memory" color="warning">⚠ {L.status.memory}</Text>)
  if (L.status.mod) items.push(<Text key="mod" color="warning">⬆ {L.status.mod}</Text>)
  if (!items.length) return null
  return (
    <Box key="session" flexDirection="row" gap={2}>
      {items}
    </Box>
  )
}
