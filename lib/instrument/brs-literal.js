'use strict'
// One place that turns a JS value into BrightScript string-literal source text.
//
// Rules (the inverse of the unquote rule in the feature graph: strip the outer quotes, unescape "" to "):
//   - the literal is wrapped in double quotes; a " inside the value is written as ""
//   - BrightScript has no backslash escapes, so a backslash is written as is
//   - a line feed or carriage return cannot sit raw inside a literal, so the value is split there and the
//     pieces are joined as `"a" + chr(10) + "b"` (chr(13) for a carriage return); the result is an
//     expression, safe wherever a string value is allowed (assignment, argument, AA or array element)
//   - any other control character (except tab) is replaced with ? so the generated file stays printable
// A value with no quote, newline or control character comes out as plain "value".
function brsLiteral(value) {
  const s = String(value === undefined || value === null ? '' : value)
  const parts = []
  let run = ''
  const flush = () => {
    if (run) {
      parts.push('"' + run.replace(/"/g, '""') + '"')
      run = ''
    }
  }
  for (const ch of s) {
    if (ch === '\n') {
      flush()
      parts.push('chr(10)')
    } else if (ch === '\r') {
      flush()
      parts.push('chr(13)')
    } else if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(ch)) run += '?'
    else run += ch
  }
  flush()
  return parts.length ? parts.join(' + ') : '""'
}

module.exports = { brsLiteral }
