'use strict';
/*
 * Anthropic's API list prices, in US dollars per million tokens.
 * Copied from the official page on the date below. When prices change, edit this file and restart:
 * history keeps the tokens, not the dollars, so every report is recalculated.
 *
 * The costs shown are an ESTIMATE of what the same work would cost on the API. They are not your bill.
 */
const CHECKED = '2026-12-24';
const SOURCE = 'https://platform.claude.com/docs/en/about-claude/pricing';

//                       input  5-min cache write  1-hour cache write  cache read  output
const PRICES = {
  'claude-fable-5-2':  [8, 10, 16, 0.20, 40],
  'claude-mythos-5-2': [8, 10, 16, 0.20, 40],
  'claude-fable-5-1':  [10, 12.5, 20, 0.25, 50],
  'claude-mythos-5-1': [10, 12.5, 20, 0.25, 50],
  'claude-fable-5':    [10, 12.5, 20, 1, 50],
  'claude-mythos-5':   [10, 12.5, 20, 1, 50],
  'claude-opus-5-6':   [4, 5, 8, 0.20, 20],
  'claude-opus-5-5':   [4, 5, 8, 0.20, 20],
  'claude-opus-5':     [5, 6.25, 10, 0.50, 25],
  'claude-opus-4-8':   [5, 6.25, 10, 0.50, 25],
  'claude-opus-4-7':   [5, 6.25, 10, 0.50, 25],
  'claude-opus-4-6':   [5, 6.25, 10, 0.50, 25],
  'claude-opus-4-5':   [5, 6.25, 10, 0.50, 25],
  'claude-opus-4-1':   [15, 18.75, 30, 1.50, 75],
  'claude-opus-4':     [15, 18.75, 30, 1.50, 75],
  'claude-sonnet-5-6': [2, 2.5, 4, 0.10, 10],
  'claude-sonnet-5-5': [2, 2.5, 4, 0.10, 10],
  'claude-sonnet-5':   [2, 2.5, 4, 0.20, 10],
  'claude-sonnet-4-6': [3, 3.75, 6, 0.30, 15],
  'claude-sonnet-4-5': [3, 3.75, 6, 0.30, 15],
  'claude-sonnet-4':   [3, 3.75, 6, 0.30, 15],
  'claude-haiku-5-5':  [0.10, 0.125, 0.20, 0.01, 0.50],
  'claude-haiku-4-5':  [1, 1.25, 2, 0.10, 5],
};
// Haiku 5.5 costs more when the whole prompt, cache included, is over 100,000 tokens.
const LONG_PROMPT = 100_000;
const LONG = { 'claude-haiku-5-5': [0.50, 0.625, 1, 0.05, 2.50] };
// Fast mode doubles the input and output price on the models that have it, and the cache prices follow the input price.
const FAST = new Set(['claude-fable-5-2', 'claude-mythos-5-2', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5']);
const US_ONLY = 1.1;
const WEB_SEARCH = 10 / 1000;

/** "us.anthropic.claude-opus-4-5-20251101-v1:0" and "claude-opus-4-5[1m]" are both "claude-opus-4-5". */
function modelName(id) {
  const m = /claude-(?:[a-z]+)-\d+(?:-\d{1,2})?(?!\d)/.exec(String(id).toLowerCase());
  return m ? m[0] : String(id);
}

/** What history stores as the model of a message: its name plus anything that changes its price. */
function priceKey(id, usage) {
  const name = modelName(id);
  let key = name;
  const prompt = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
  if (LONG[name] && prompt > LONG_PROMPT) key += '|long';
  if (usage.speed === 'fast') key += '|fast';
  if (usage.inference_geo === 'us') key += '|us';
  return key;
}

/** Estimated dollars, or null if the price of this model is not known. t = { tin, w5, w1, read, out, web } */
function cost(key, t) {
  const [name, ...flags] = key.split('|');
  const p = flags.includes('long') ? LONG[name] : PRICES[name];
  if (!p) return null;
  const times = (flags.includes('fast') && FAST.has(name) ? 2 : 1) * (flags.includes('us') ? US_ONLY : 1);
  return times * (t.tin * p[0] + t.w5 * p[1] + t.w1 * p[2] + t.read * p[3] + t.out * p[4]) / 1e6 + (t.web || 0) * WEB_SEARCH;
}

module.exports = { CHECKED, SOURCE, PRICES, modelName, priceKey, cost };
