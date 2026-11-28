'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createFrontend, clone } = require('./helpers.cjs');

for (const [kind, settled] of [['receivable', '回収済'], ['payable', '支払済']]) {
  test(kind + ' search uses inclusive due dates, master partner and outstanding amounts', () => {
    const ui = createFrontend();
    const rows = [
      { id: 'start', partner: 'A', dueDate: '2026-10-01', invoiceDate: '2026-09-01', occDate: '2026-09-03', amount: 1000, paidAmount: 250 },
      { id: 'end', partner: 'A', dueDate: '2026-10-31', amount: 200 },
      { id: 'settled', partner: 'A', dueDate: '2026-10-15', amount: 500, status: settled },
      { id: 'cancelled', partner: 'A', dueDate: '2026-10-15', amount: 400, status: '取消' },
      { id: 'other', partner: 'B', dueDate: '2026-10-01', amount: 300 },
      { id: 'outside', partner: 'A', dueDate: '2026-11-01', invoiceDate: '2026-10-01', occDate: '2026-10-01', amount: 5000 },
      { id: 'undated', partner: 'A', amount: 400 }
    ];
    const original = clone(rows);
    ui.context.rows = rows;
    ui.context.kind = kind;
    ui.context.settled = settled;
    ui.node(kind + 'Header').textContent = 'unchanged';
    const search = conditions => {
      ui.context.conditions = conditions;
      return clone(ui.run('debtSearch[kind] = conditions; searchDebtRows(kind, rows, settled, "予定額").map(row => row.id)'));
    };
    assert.deepEqual(search({ partner: 'A', start: '2026-10-01', end: '2026-10-31' }), ['start', 'end', 'settled', 'cancelled']);
    assert.match(ui.node(kind + 'SearchSummary').textContent, /4件.*950/);
    assert.deepEqual(search({ start: '2026-10-01', end: '2026-10-01' }), ['start', 'other']);
    assert.deepEqual(search({ partner: 'B' }), ['other']);
    assert.deepEqual(search({ end: '2026-10-01' }), ['start', 'other']);
    assert.deepEqual(search({ start: '2026-11-01' }), ['outside']);
    assert.deepEqual(search({ partner: 'missing' }), []);
    assert.deepEqual(search({}), rows.map(row => row.id));
    assert.deepEqual(rows, original);
    assert.equal(ui.node(kind + 'Header').textContent, 'unchanged');
  });
}

test('month shortcuts use Japan calendar across year end and clear the search', () => {
  const ui = createFrontend();
  const form = ui.node('payableSearch');
  const partner = { value: 'A', selectedIndex: 1 };
  const start = { value: '' };
  const end = { value: '', setCustomValidity(message) { this.error = message; }, reportValidity() {} };
  const clear = {};
  const nextNext = { dataset: { month: '2' } };
  form.elements = { get partner() { return form.innerHTML ? partner : undefined; }, start, end, clear };
  form.querySelectorAll = () => [nextNext];
  form.requestSubmit = () => form.onsubmit({ preventDefault() {} });
  form.reset = () => { partner.value = start.value = end.value = ''; };
  ui.app.partners = [{ name: 'A' }];
  ui.run('getJstToday = () => new Date(2026, 10, 27); setupDebtSearch("payable", "支払予定日", () => {});');
  nextNext.onclick();
  assert.deepEqual(clone(ui.run('debtSearch.payable')), { partner: 'A', start: '2027-01-01', end: '2027-01-31' });
  end.value = '2026-12-31';
  form.requestSubmit();
  assert.ok(end.error);
  assert.equal(ui.run('debtSearch.payable.end'), '2027-01-31');
  clear.onclick();
  assert.deepEqual(clone(ui.run('debtSearch.payable')), { partner: '', start: '', end: '' });
});
