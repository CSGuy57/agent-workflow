// UTF-8 text read as Windows-1252 and saved again: a dispatched agy run did this to whole files by editing through
// PowerShell, and every other test still passed (2026-12-04). A lead byte C2-C5 or E2 then shows as an accented capital
// or a circumflexed a, followed by what Windows-1252 makes of the continuation bytes 80-BF.
const TAIL = '[\u0080-\u00bf\u20ac\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u017d\u2018\u2019\u201c\u201d' +
  '\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u017e\u0178]';
const MOJIBAKE = new RegExp(`[\u00c2-\u00c5]${TAIL}|\u00e2${TAIL}{2}|\ufffd`);
module.exports = { MOJIBAKE };
