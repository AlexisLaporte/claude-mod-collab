declare module 'claude-code' {
  interface PluginState {
    session: { filter: Shaped<string>; view: Shaped<string>; everyRole: Shaped<boolean>; personTurn: Shaped<number> }
  }
}
