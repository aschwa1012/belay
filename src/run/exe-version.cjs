'use strict';
// exe-version.cjs - the version a Windows executable carries in its version resource (what Explorer shows under
// Properties, Details), read from the file. It starts no process and never throws: anything it cannot read, a script
// included, is null. The layout is the documented PE one: headers, section table, resource tree (type, name,
// language), VS_VERSIONINFO.

const fs = require('node:fs');

const RT_VERSION = 16;
const FIXED_SIGNATURE = Buffer.from([0xbd, 0x04, 0xef, 0xfe]); // VS_FIXEDFILEINFO
const MAX_RESOURCE_BYTES = 65536;
const wide = (s) => Buffer.from(s, 'utf16le');

function versionResource(at) {
  const pe = at(0, 64).readUInt32LE(0x3c);
  const header = at(pe, 24);
  if (header.toString('latin1', 0, 4) !== 'PE\0\0') return null;
  const sections = header.readUInt16LE(6);
  const optionalSize = header.readUInt16LE(20);
  const optional = at(pe + 24, optionalSize);
  const directories = optional.readUInt16LE(0) === 0x20b ? 112 : 96; // PE32+ or PE32
  const rva = optional.readUInt32LE(directories + 16); // the resource directory is the third entry
  const table = at(pe + 24 + optionalSize, sections * 40);
  let base = null; // file offset minus address, for the section that holds the resources
  for (let s = 0; s < table.length; s += 40) {
    const address = table.readUInt32LE(s + 12);
    const size = Math.max(table.readUInt32LE(s + 8), table.readUInt32LE(s + 16));
    if (rva >= address && rva < address + size) base = table.readUInt32LE(s + 20) - address;
  }
  if (base === null) return null;
  const root = rva + base;
  const entries = (offset) => {
    const d = at(root + offset, 16);
    const n = d.readUInt16LE(12) + d.readUInt16LE(14);
    const e = at(root + offset + 16, n * 8);
    return Array.from({ length: n }, (_, i) => ({ id: e.readUInt32LE(i * 8), offset: e.readUInt32LE(i * 8 + 4) & 0x7fffffff }));
  };
  const type = entries(0).find((e) => e.id === RT_VERSION);
  if (!type) return null;
  const leaf = at(root + entries(entries(type.offset)[0].offset)[0].offset, 16);
  return at(leaf.readUInt32LE(0) + base, Math.min(leaf.readUInt32LE(4), MAX_RESOURCE_BYTES));
}

function productOf(data) {
  const key = wide('ProductName\0');
  let start = data.indexOf(key);
  if (start < 0) return null;
  start += key.length;
  while (start + 1 < data.length && data.readUInt16LE(start) === 0) start += 2; // padding
  let end = start;
  while (end + 1 < data.length && data.readUInt16LE(end) !== 0) end += 2;
  return data.toString('utf16le', start, end);
}

// 'a.b.c' or null. `product` is the ProductName the file must carry: a wrapper or a runtime (node.exe) has a version
// of its own, which says nothing about the tool belay asks for.
function exeVersion(file, product) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const at = (position, length) => {
      const b = Buffer.alloc(length);
      return b.subarray(0, fs.readSync(fd, b, 0, length, position));
    };
    const data = versionResource(at);
    if (!data || productOf(data) !== product) return null;
    const fixed = data.indexOf(FIXED_SIGNATURE);
    if (fixed < 0) return null;
    const high = data.readUInt32LE(fixed + 8);
    const low = data.readUInt32LE(fixed + 12);
    return high || low ? `${high >>> 16}.${high & 0xffff}.${low >>> 16}` : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* nothing was written */ } }
  }
}

const claudeVersion = (file) => exeVersion(file, 'Claude Code');

module.exports = { exeVersion, claudeVersion };
