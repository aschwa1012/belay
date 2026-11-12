'use strict';
// review-entries.cjs — a plan's `review` is one review step (an object) or a list of them (a panel): each entry is what a single step is, and each makes its own
// review of the work. Every reader of `plan.review` goes through here, so a single object reads exactly as it always did. Pure.

const MAX_ENTRIES = 4;

// The entries of a plan's review field: [] for none, [step] for one object, the list for a panel.
const entries = (review) => (Array.isArray(review) ? review : review && typeof review === 'object' ? [review] : []);

// The share labels of a plan's entries, in order.
const labelsOf = (plan) => entries(plan && plan.review).map((e) => (typeof e.share === 'string' ? e.share : null)).filter(Boolean);

module.exports = { MAX_ENTRIES, entries, labelsOf };
