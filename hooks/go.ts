// ---------- /go : la session reprend ses tâches ----------
// La personne tape /go (et, si elle veut, une précision) : la session reçoit un tour qui lui dit d'avancer
// sur ses tâches jusqu'à ce qu'il ne reste rien qu'elle puisse faire seule. Le tour est soumis par le mod,
// visible dans la conversation ; il n'ouvre aucune demande dans yah.

const GO_SAID = [
  'Avance sur tes tâches, sans attendre qu\'on te relance :',
  '1. Lis ta liste (outil task, action list) et ce qui est nouveau, puis reporte ce qui peut attendre.',
  '2. Prends « Maintenant » dans l\'ordre : fais chaque tâche jusqu\'au bout, clos-la avec son résultat (le commit ou le lien), puis passe à la suivante.',
  '3. Une décision qui revient à la personne : pose-la une fois dans le bandeau (outil ask), puis continue sur le reste.',
  '4. Bloqué par un autre rôle : écris-lui (outil send), puis continue sur le reste.',
  'Arrête-toi quand il ne reste rien que tu puisses faire seul, et dis en une phrase ce qui reste et qui l\'attend.',
].join('\n')

export function goPrompt(precision: string): string {
  return precision ? `${GO_SAID}\nPrécision de la personne : ${precision}` : GO_SAID
}
