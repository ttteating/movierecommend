'use strict';
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const assert = require('assert');
const cards = [{ dataset: { id: '42' }, style: {} }, { dataset: { id: '42' }, style: {} }];
const handlers = [];
const buttons = cards.map(() => ({ dataset: { id: '42' }, addEventListener: (event, fn) => handlers.push(fn) }));
const element = { addEventListener() {}, querySelectorAll() { return []; } };
const body = { querySelectorAll(selector) {
  if (selector === '[data-act="not"]') return buttons;
  if (selector === '.rec-card, .feat-slide') return cards;
  return [];
} };
const messages = [];
const context = {
  console, document: { addEventListener() {}, getElementById() { return element; } },
  UI: { esc: x => x, posterImg: () => '', toast: (...args) => messages.push(args) },
  Net: { mode: 'mock' }, APP_CONFIG: { API_BASE_URL: '' },
};
context.window = context;
vm.createContext(context);
for (const file of ['api.js', 'app.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../js', file), 'utf8'), context);
}
(async () => {
  const app = context.App;
  let calls = 0;
  context.Net.post = async (url, payload) => { calls++; return { code: 200 }; };
  context.Net.mode = 'real';
  await assert.rejects(context.Api.recommendEvent('batch', NaN, 'not_interested'));
  await assert.rejects(context.Api.recommendEvent(null, 42, 'not_interested'));
  assert.strictEqual(calls, 0, 'Invalid IDs must never reach the server');
  context.Net.mode = 'mock';
  app.recRequestId = 'rendered-batch';
  let saved;
  app.saveRecCache = (request, items) => { saved = { request, items }; };
  app.resolveRecMovie = () => null;
  const requests = [];
  context.Api.recommendEvent = async (...args) => { requests.push(args); return { code: 200 }; };
  app.renderRecommendResult(body, [{ movieid: 42, position: 1, moviename: 'Test' }]);
  assert.strictEqual((body.innerHTML.match(/data-act="not" data-id="42"/g) || []).length, 2);
  app.recRequestId = 'new-background-batch';
  await handlers[0]({ stopPropagation() {} });
  assert.deepStrictEqual(requests[0], ['rendered-batch', 42, 'not_interested']);
  assert(cards.every(card => card.style.display === 'none'), 'Both copies must disappear');
  assert.strictEqual(saved.items.length, 0);
  cards.forEach(card => { card.style.display = ''; });
  context.Api.recommendEvent = async () => { throw new Error('save failed'); };
  await handlers[1]({ stopPropagation() {} });
  assert(cards.every(card => card.style.display === ''), 'Failed saves must keep cards visible');
  assert.strictEqual(messages[messages.length - 1][1], 'error');
  console.log('Recommendation feedback interaction checks passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
