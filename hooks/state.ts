import type { Urgency } from './urgency'

// ---------- État partagé ----------
// Les types du mod, les noms de ses outils et tout ce que ses modules lisent
// ou changent en commun. Une variable qu'un module réaffecte vit dans un objet
// d'ici (S, G, T, L) : un import ne se réaffecte pas. Les atomes, eux, vivent
// dans register.tsx : le contrôle du mod veut qu'un fichier qui lit ou écrit
// un atome le déclare lui-même, et seul register.tsx (hooks et panneaux) le fait.

// Où tourne une session, selon l'adaptateur : « place » lui est opaque et lui
// revient tel quel ; « window » nomme la fenêtre ; « order » range les onglets.
// visible : la session est sous les yeux de la personne (tmux : un client attaché à sa session ;
// kitty : sa fenêtre existe) ; absent, l'adaptateur ne le sait pas.
// join : comment rejoindre la session sur sa machine, publié dans yah (terminal).
// renders : les machines de rendu des clients tmux attachés (leur YAH_RENDU, « ? » sans elle) ; absent hors tmux.
export type Join = { kind: 'tmux'; session: string } | { kind: 'kitty'; listen: string; window: number }
export type Place = { place: unknown; window: string; order: number; visible?: boolean; join?: Join; renders?: string[] }
// Le nom du plugin, celui de ses outils (mcp__yah__*) et de son état.
export const PLUGIN = 'yah'

export type Entry = {
  sid: string; name?: string; role?: string; group?: string; cwd: string
  profile: string; transcript: string; term?: Place; at: number; busy: boolean; closedAt?: number
  waiting?: 'question' | 'reply'; waitingSince?: number
  // Le dernier passage de busy (début ou fin du dernier tour), gardé d'un rechargement du mod à l'autre.
  busyAt?: number
  // Le début de son dernier tour. Le profil inscrit est celui de ce tour : une session rouverte sous un autre
  // compte, et qui n'y a rien lancé, garde le sien.
  turnAt?: number
  // Lancée en arrière-plan (claude --bg) : pas d'onglet, « claude attach » pour la voir.
  isBackground?: boolean
  // Le processus Claude Code qui la tient : une conversation peut garder son identifiant
  // en changeant de processus, ou être tenue sous un autre que celui de son lancement.
  pid?: number
  // La dernière fois que la personne y a tapé : vers elle va le courrier d'un rôle ouvert sur deux machines.
  typedAt?: number
  // L'autre machine qui la porte (sa liste publiée dans yah) ; absent : cette machine.
  machine?: string
  // La version du mod qu'elle a chargée.
  mod?: string
  // Le nom du plugin qui l'a inscrite (PLUGIN) ; absent : « collab », le nom d'avant : les sessions
  // restées sous l'ancien nom se comptent ainsi.
  plugin?: string
  // Son adresse dans Claude pour le pilotage à distance (https://claude.ai/code/session_…), à ce moment.
  link?: string
}
// Les tâches d'une session, comptées : celles qu'elle a en cours, à faire, et ce qui attend la personne.
// group : le groupe où yah tient la fiche ; '' pour un rôle transverse (groupe « _ » de yah).
// path : son adresse (yah://<groupe>/roles/<rôle>), pas un fichier. isManager : le rôle est marqué
// « (manager) » dans l'arbre de son groupe ; isOutOfTree : absent de cet arbre, et ne se prend donc pas.
export type Role = { name: string; group: string; path: string; formerNames: string[]; isManager?: boolean; isOutOfTree?: boolean }
// version : celle de yah ; extra : ce que la description du groupe ajoute à la fiche ; origin : sa provenance.
export type Fiche = Role & { text: string; version: number; extra: string; origin: string }
// La description d'un groupe lue (son format : groups.ts). managers : les clés (key) des rôles marqués « (manager) » dans l'arbre.
export type Group = { name: string; path: string; about: string; members: string[]; parent: Map<string, string>; extra: Map<string, string>; managers: Set<string> }
// Le chantier du groupe injecté (chantier.ts). signature : sa version et les managers ; text vide
// sans chantier (rien n'est injecté).
export type Chantier = { path: string; text: string; signature: string }
// L'annuaire injecté : les rôles du groupe de la session (sans état, qui change
// sans cesse et ferait renvoyer le texte). '' sans groupe de fiches.
export type Directory = { path: string; text: string; signature: string }
// La tâche en cours n'a pas de statut à elle : c'est la première de la file now.
export type TaskStatus = 'pending' | 'to_read' | 'to_you' | 'completed' | 'dropped'
export type Task = {
  id: number; subject: string; description?: string; status: TaskStatus; by: string; isRequest?: boolean
  createdAt: number; updatedAt: number; result?: string; answer?: string; notes?: { at: number; text: string }[]
  // Les réponses que la session propose à sa question (to_you), la recommandée d'abord.
  options?: string[]
  // Une question (to_you) : le texte final du tour où la session l'a posée, auquel elle renvoie
  // souvent (« dans ma réponse »). Pour l'affichage seul, dans la vue d'ensemble : jamais renvoyé à la session.
  context?: string
  // Une demande : le tour auquel elle est rattachée (le début du tour de la personne, T.personTurnAt),
  // celui pour lequel elle a été tapée, ou qui l'a reprise de la file (turnTakes). Seule la fin de
  // ce tour-là la ferme avec sa réponse ; restée ouverte après lui, elle garde son statut.
  turnAt?: number
  // Une question ou une information pour la personne (to_you, to_read) : le numéro de son message dans
  // yah. Il suit la liste du rôle d'une machine à l'autre ; yah n'admet qu'un message de ce rôle.
  mail?: number
  // Une demande tapée par la personne, dans une session qui tient un rôle : le numéro de son fil dans yah
  // (canal invite), clos par la fin du tour qui y répond (invite.ts).
  thread?: number
  // Décisions du 21/12 : la priorité, l'échéance (AAAA-MM-JJ) et le renvoi vers la source
  // (https://, une issue GitHub, une page de documentation), lus sans recopier la source ; owner, une personne
  // qui porte la tâche, suivie par ce rôle (hors des files) ; closedAt, la fin ou l'abandon.
  priority?: TaskPriority; due?: string; ref?: string; owner?: string; closedAt?: number
  // Une demande qui bloque son auteur (blocking) ; une priorité de la personne (starred, l'étoile ★).
  blocking?: boolean; starred?: boolean
  // Une demande que la session n'a jamais lue (threads.ts, isToRead) : « à lire », jamais « en cours ».
  isToRead?: boolean
  // Ce que yah en dit (threads.ts, Header) : ce qui presse, le jour où elle revient seule, ses rappels.
  urgency?: Urgency; returnsOn?: string; reminders?: string[]
  // Une question ou une information du bandeau à laquelle la personne ne peut pas répondre d'ici (sa
  // réponse attend yah, le texte n'est pas relevé, ou le fil vaut sur une autre machine) : la raison,
  // dite à la place des boutons de réponse.
  held?: string
  // Une demande de « J'attends » : le rôle qui la porte.
  carrier?: string
}
export const PRIORITIES = ['P1', 'P2', 'P3'] as const
export type TaskPriority = (typeof PRIORITIES)[number]
// unseen : les demandes closes à la fin du tour qui y répondait, réponse à
// l'écran ; recouvertes par un autre tour avant que la personne revienne, elles
// repassent « à lire ».
// now, later : les files ordonnées des tâches à faire sans porteur, chacune dans une seule ; now se
// fait dans l'ordre, sa première est en cours ; later attend un geste qui la passe en now.
export type TaskList = { next: number; tasks: Task[]; unseen?: number[]; now: number[]; later: number[] }
// La ligne sous l'invite (status.tsx).
export type Status = { role?: string; group?: string; watched?: string; warn?: string; memory?: string; mail?: string; mod?: string }

// Les outils du mod.
export const WRITE_TOOL = 'send'
export const ROLE_TOOL = 'role'
export const ASK_TOOL = 'ask'
// Les tâches propres de la session (la liste native de Claude Code reste coupée).
export const TASK_TOOL = 'task'

// pendingName : le nom à donner par /rename, lancé par la minuterie (d'un
// hook de commande, /rename attendrait la fin du tour qui le lance).
// creating : le rôle dont la session rédige la fiche ; pris dès qu'elle est dans yah.
export const S: {
  sid: string; home: string; base: string; cwd: string; profile: string; transcript: string
  // Le nom de cette machine : celui de yah quand le client tourne, sinon son hostname.
  machine: string
  name?: string; role?: string; group?: string; dirGroup?: string; fiche: Fiche | null
  // heldBy : un autre processus vivant tient déjà l'inscription de cet identifiant (une session d'arrière-plan
  // préparée par Claude Code sur la conversation, avant d'en changer) : celui-ci ne l'écrase pas.
  heldBy?: number
  // contextWanted : la dernière demande de prompt.context (context.ts) ; contextAt : son dernier appel ;
  // contextCut : une demande antérieure au tour restée sans appel jusqu'à sa fin (un plugin placé
  // avant le mod l'a sauté, comme cc-plugin-sec-default sur certains comptes) ; claudeProfile : CLAUDE_PROFILE.
  contextWanted?: number; contextAt?: number; contextCut?: boolean; claudeProfile?: string
  term?: Place; termAt: number; busy: boolean; pendingName?: string; creating?: string; isOneShot?: boolean
  askingSince?: number; doneAt?: number; renameAt?: number; isMailTurn?: boolean; wokenAt?: number; lastTurnAt?: number; wakeScanAt?: number; mailText?: string
  isBackground?: boolean; pid?: number
  // Le dossier de configuration réel de Claude Code pour cette session (CLAUDE_CONFIG_DIR, sinon ~/.claude),
  // et son adresse de pilotage à distance du moment (link.ts).
  configDir?: string; link?: string
  // L'étape du battement en cours, dite si le battement reste suspendu.
  tickStep?: string
  // Le numéro du battement en cours, et s'il tourne : le registre n'y est lu qu'une fois.
  beat?: number
  isInBeat?: boolean
  // La mémoire trop lourde, telle que la ligne sous l'invite la signale (memory.ts).
  memoryWarn?: string
  // Le dossier de la mémoire automatique de la session (memory.ts).
  memoryDir?: string
  // forkLeft : la conversation n'a pas encore dit si elle est une branche ; l'identifiant quitté ('' si aucun).
  forkLeft?: string
  // L'identité relue au démarrage (ou après un rechargement du mod).
  isStarted?: boolean
} = { sid: '', home: '', base: '', cwd: '', profile: '', transcript: '', machine: '', fiche: null, termAt: 0, busy: false }

// Les groupes adoptés ici et ce qui en est tiré pour la session.
// groupCache : leurs descriptions lues, à la signature du cache (store.ts). directory : l'annuaire
// injecté ; team : les règles du travail entre sessions, injectées sous la fiche (teamRules) ;
// chantier : le chantier du groupe de la session (chantier.ts).
export const G: { groupCache: { signature: string; groups: Group[] }; directory: Directory | null; team: string; chantier: Chantier | null } = {
  groupCache: { signature: '', groups: [] }, directory: null, team: '', chantier: null,
}

// Les tâches et le tour en cours.
// isPersonTurn : la personne au clavier (ou depuis son téléphone), et non une
// autre session, une tâche planifiée ou un mod.
// personTurnAt : le début du tour que la personne a tapé : une demande qui
// l'attendait avant peut être close par la session si la personne vient d'y répondre en direct.
// turnRequest : la dernière demande que la session a en main.
// tasksText : les tâches ouvertes, envoyées à la session.
// liveTurnAt : le début du tour de la personne en cours (0 hors de son tour) : ses demandes de ce tour,
// que la session a sous les yeux, ne sont pas renvoyées dans la liste (moins de renvois du texte injecté).
// turnStartAt : le début du tour en cours de la session, quel qu'il soit (0 hors d'un tour, ou le mod
// rechargé pendant le tour) : une question posée par ask garde ce que la session a écrit depuis, juste
// avant l'appel (context).
// waiting : ce qui attend la personne, pour la ligne au-dessus de l'invite.
// mine : la file now de la session (sans les demandes de la personne), la tâche en cours d'abord : la
// liste au-dessus de l'invite, et la partie « Ce que la session fait » de la vue d'ensemble ; news,
// later, awaited : ses Nouvelles, son « plus tard » et son « J'attends », pour la liste dépliée.
// band, bandAt : le bandeau, les questions (to_you) et les informations (tell) qui attendent la
// personne, et celle qu'il montre.
// reread : les demandes de la personne dont la réponse a été recouverte par un autre tour (to_read) :
// une ligne sous les tâches dans le bandeau, une section « Réponses à relire » dans la vue d'ensemble.
export const T: {
  isPersonTurn: boolean; personTurnAt: number; liveTurnAt: number; turnStartAt: number; turnRequest: number | undefined; tasksText: string
  waiting: { toRead: number; toYou: number }; mine: Task[]; news: Task[]; later: Task[]; awaited: Task[]; band: Task[]; bandAt: number; reread: Task[]
  // bandRequest : l'identifiant de rendu du bandeau, pour y placer le curseur (celui de la vue d'ensemble est son id) ;
  // isBandHidden : le cadre du bandeau masqué par « C. Annuler », jusqu'à la prochaine question ou
  // information (refreshTasks) ou l'ouverture de la vue d'ensemble.
  bandRequest?: string
  isBandHidden: boolean
  // La liste au-dessus de l'invite dépliée (Maj+T, ctrl+x t) : les quatre files, titres seuls.
  isUnfolded: boolean
  // Le dernier changement du texte des tâches envoyé à la session (rappel des tâches) ; 0 : pas depuis le chargement du mod.
  tasksTextAt: number
  // Les minutes depuis lesquelles la session est à l'arrêt (urgency.ts), undefined sinon.
  stalled?: number
} = { isPersonTurn: false, personTurnAt: 0, liveTurnAt: 0, turnStartAt: 0, turnRequest: undefined, tasksText: '', waiting: { toRead: 0, toYou: 0 }, mine: [], news: [], later: [], awaited: [], band: [], bandAt: 0, reread: [], isBandHidden: false, isUnfolded: false,
  tasksTextAt: 0 }

// La ligne sous l'invite, telle qu'elle est montrée.
export const L: { status: Status } = { status: {} }
