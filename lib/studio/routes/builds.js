'use strict';
// The Studio Builds routes as table entries. The builds module owns its whole /api/builds/* surface (its own 404 and 405
// answers and error mapping), so the entries are registered ungated for every method and hand the request, with the
// dispatcher's `gate`, to builds.handle.

const { defineRoute } = require('./table');
const { LEASE_METHODS } = require('./lease-settings');

// deps: getBuilds() -> the builds routes made by builds-routes.create (assigned after the table is built).
function buildBuildsRoutes(deps) {
  const { getBuilds } = deps;
  const handler = async (req, res, url, gate) => { await getBuilds().handle({ p: url.pathname, req, res, url, ctx: { gate } }); };
  const anyMethod = (p, extra = {}) => LEASE_METHODS.map((method) => defineRoute({ method, path: p, gate: 'none', handler, ...extra }));
  return [
    ...anyMethod('/api/builds'),
    ...anyMethod('/api/builds/', { prefix: true }),
  ];
}

module.exports = { buildBuildsRoutes };
