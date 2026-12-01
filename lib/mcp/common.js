// @ts-check
'use strict';

// Small helpers shared by the MCP server, the session and the tool files.

const CONTRACT = 'brighttest-mcp/v1';
const MAX_MSG_CHARS = 300;
const cap = (v, n = MAX_MSG_CHARS) => { const t = String(v); return t.length > n ? t.slice(0, n) + '...' : t; };

function fail(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

module.exports = { CONTRACT, cap, fail };
