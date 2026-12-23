// Substitut de claude-code pour l'essai : les atomes vivent dans $.state (une Map).
const keyOf = a => `${a.ref.plugin}/${a.ref.key}`
module.exports = {
  atom: (ref, initial) => ({ ref, initial }),
  read: async ($, a) => ($.state.has(keyOf(a)) ? $.state.get(keyOf(a)) : a.initial),
  update: async ($, a, fn) => { const cur = $.state.has(keyOf(a)) ? $.state.get(keyOf(a)) : a.initial; $.state.set(keyOf(a), fn(cur)) },
}
