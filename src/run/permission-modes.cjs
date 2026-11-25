'use strict';
// The permission modes a Claude Code launch may ask for, and the ones a session may report at ready. The caller of a spawn is a
// model, so the mode it names is checked here against a fixed list before it reaches `--permission-mode`. The mode that turns
// permission checks off (`bypassPermissions`) is not in the list, and no setting adds it.

const { fail } = require('./errors.cjs');

const PERMISSION_MODES = Object.freeze(['auto', 'default', 'acceptEdits', 'plan', 'dontAsk']);
const REMEDY = `use one of ${PERMISSION_MODES.join(', ')}, or leave permission_mode out for auto`;

// A requested mode: null or undefined is the default. Anything else outside the list is refused before any file or row.
function checkRequested(mode, detail = {}) {
  if (mode == null) return;
  if (typeof mode !== 'string' || !PERMISSION_MODES.includes(mode)) {
    const why = mode === 'bypassPermissions' ? 'bypassPermissions turns permission checks off, and belay starts no worker in it' : 'it is not a permission mode belay launches';
    fail('E_ARGS', `permission_mode ${JSON.stringify(mode)} is refused: ${why}; ${REMEDY}`, { ...detail, permission_mode: mode, allowed: PERMISSION_MODES });
  }
}

// The mode a session reported in its system/init beside the one asked for. Returns the refusal's reason, or null when the launch
// may go on. `auto` answered by `default` is the known fallback of a model without auto mode, and is stricter. Any other difference
// means something outside the launch (a settings file, a managed setting) chose the mode.
function effectiveRefusal(requested, effective) {
  if (!effective) return null; // an init that carries no mode claims nothing (Codex, or a build that omits it)
  if (!PERMISSION_MODES.includes(effective)) {
    return `the session reported permission mode ${JSON.stringify(effective)} in its system/init, which belay does not run a session in (allowed: ${PERMISSION_MODES.join(', ')}); remove the setting that selects it (a settings file or managed setting naming defaultMode) and launch again`;
  }
  if (requested && effective !== requested && !(requested === 'auto' && effective === 'default')) {
    return `the session reported permission mode ${JSON.stringify(effective)} in its system/init and the launch asked for ${JSON.stringify(requested)}; only auto falling back to default is expected, so remove the setting that overrides the mode (a settings file or managed setting naming defaultMode) and launch again`;
  }
  return null;
}

module.exports = { PERMISSION_MODES, checkRequested, effectiveRefusal };
