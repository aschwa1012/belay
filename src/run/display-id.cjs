'use strict';
// display-id.cjs — a task id as a line a human reads writes it. Only the part of an id that is a UUID is cut (to its first 8 characters): a readable id
// belay derived from its work (<work>-followup-1, <work>-fix-2, <work>-review) is kept whole, because cutting it to 8 characters makes a work and its
// follow-up, fix and review read as one name ("session-refresh-followup-1" -> "session-"). An id that starts with a UUID and goes on
// (<uuid>-fix-1) keeps what follows: "0b6f4a9e-fix-1". The JSON the tools return always carries the whole id.

const UUID = /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function displayId(id) {
  const s = String(id == null ? '-' : id);
  const m = UUID.exec(s);
  return m ? m[1] + s.slice(36) : s;
}

// An id too long for its place in a line is cut from the MIDDLE: the end says what the task is (-followup-1, -fix-2, -review), the start is enough to
// recognise the work, and four hex characters of the whole id keep two different long ids from collapsing to one text. The result is exactly `n`
// characters (n >= 16); an id of `n` or fewer characters is returned whole.
function midCut(id, n) {
  const s = String(id);
  if (s.length <= n) return s;
  const hash = require('node:crypto').createHash('sha1').update(s).digest('hex').slice(0, 4);
  const tail = Math.ceil(n * 0.48), head = n - tail - hash.length - 2;
  return `${s.slice(0, head)}~${hash}~${s.slice(s.length - tail)}`;
}

// Every run of id characters in a text longer than `n` is cut with midCut; the rest of the text is unchanged.
const fitIds = (text, n) => String(text == null ? '' : text).replace(/[A-Za-z0-9._-]+/g, (t) => (t.length > n ? midCut(t, n) : t));

module.exports = { displayId, midCut, fitIds, UUID };
