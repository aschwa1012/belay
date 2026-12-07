'use strict';
// reserved-ids.cjs — pure. The worker ids a model cannot choose: belay's own read-only jobs (job-ids.cjs). The MCP boundary
// (worker_spawn) and a task's plan (policy.review.spawn.worker_id) read this one list.
const { isJobId } = require('./job-ids.cjs');

const isReservedWorkerId = (id) => typeof id === 'string' && isJobId(id);

module.exports = { isReservedWorkerId };
