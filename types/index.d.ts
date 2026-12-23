declare module 'claude-code' {
  interface PluginState {
    yah: { filter: Shaped<string>; view: Shaped<string>; everyRole: Shaped<boolean>; personTurn: Shaped<number>; stack: Shaped<{ path: string; kind: string; content: string; parent?: string }[]>; announced: Shaped<Record<string, number>>; toldUnread: Shaped<Record<string, { upTo: number; unread: number }>>; askedContexts: Shaped<Record<string, string>>; opened: Shaped<boolean>; turnOn: Shaped<number>; pendingBand: Shaped<{ id: number; key: string; at: number; subject: string; said: string; upTo: number; gesture: 'read' | 'choice' | 'close'; choice?: number; status?: 'faite' | 'abandonnee'; result?: string; version?: number }[]> }
  }
}
