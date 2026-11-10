'use strict';
// text-read.cjs — read a text file the user may have written with a byte-order mark. Stock Windows PowerShell 5.1 writes UTF-16LE
// with a BOM for `>`, and an editor may add a UTF-8 BOM; both decode to the text the user meant, instead of failing on it.

const fs = require('node:fs');

function decode(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = Buffer.from(buf.subarray(2));
    body.swap16();
    return body.toString('utf16le');
  }
  const text = buf.toString('utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function readText(file) {
  return decode(fs.readFileSync(file));
}

module.exports = { readText, decode };
