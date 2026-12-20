declare module 'claude-code' {
  interface PluginState {
    collab: { filter: Shaped<string>; view: Shaped<string>; everyRole: Shaped<boolean>; personTurn: Shaped<number>; stack: Shaped<{ path: string; kind: string; content: string; parent?: string }[]>; outbox: Shaped<{ key: string; body: { kind: 'tache' | 'bloque' | 'fait' | 'info' | 'question' | 'reponse'; subject: string; to?: string; text?: string; options?: string[]; replyTo?: number; choice?: number; about?: string; fromName?: string }; at: number; sid: string; where: string; link?: { owner: string; task: number; createdAt?: number } }[]> }
  }
}
