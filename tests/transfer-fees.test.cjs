'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openStore } = require('../src/storage.cjs');
const createLedger = require('../src/domain/ledger.cjs');
const math = require('../assets/cashflow-math.js');
const { createBackup } = require('../src/backup.cjs');
const { restore } = require('../tools/restore.cjs');

function fixture(t, file = ':memory:') {
  const store = openStore(file);
  t.after(() => { if (store.db.isOpen) store.close(); });
  const ledger = createLedger(store, { today: () => '2026-12-31' });
  const post = body => ledger.post(body, 'admin');
  store.db.exec("INSERT INTO users VALUES('admin','test','test','admin','2026-01-01')");
  for (const id of ['a','b']) post({ action:'saveAccount',id,bank:'銀行',type:'普通',balance:20000,balanceDate:'2026-10-31' });
  post({action:'savePayable',id:'p',partner:'仕入先',occDate:'2026-11-01',dueDate:'2026-11-20',account:'a',amount:10000});
  const confirm = (paymentId, amount, fields = {}) => ({
    action:'confirmPayable',id:'p',paymentId,amount,account:'a',date:'2026-11-20',
    expectedUpdatedAt:store.find('payables','p').updatedAt,...fields
  });
  const rows = () => store.all('cashflow_transactions');
  const balance = (id, date) => math.actualAt(store.find('accounts',id),rows(),date);
  function correction(id, action, fields = {}) {
    const d = ledger.get('getActualDetail',{id});
    const r = d.transaction;
    return { action,id,requestId:crypto.randomUUID(),expectedUpdatedAt:r.updatedAt,
      expectedParentVersion:d.debt?.updatedAt,confirmed:true,reason:'試験',
      ...(action==='correctActual'?{actualDate:r.actualDate,actualAmount:r.actualAmount,
        account:r.account,type:r.type,partner:r.partner||'',description:r.description||'',memo:r.memo||''}:{}),
      ...fields };
  }
  return {store,ledger,post,confirm,rows,balance,correction};
}

test('partial transfers, zero fee and full settlement keep principal separate from bank movements', t => {
  const b=fixture(t);
  const payment=b.confirm('one',4000,{method:'bank_transfer',feeAmount:440});
  b.post(payment);
  assert.equal(b.post(payment).duplicate,true);
  assert.throws(()=>b.post({...payment,feeAmount:441}),/同じ決済ID/);
  assert.equal(b.store.find('payables','p').paidAmount,4000);
  assert.equal(b.store.find('cashflow_transactions','cf_p').plannedAmount,6000);
  const rows=math.period(b.store.all('accounts'),b.rows(),'2026-11','2026-11','actual','2026-12-31')[0];
  assert.deepEqual(rows.rows.map(x=>[x.source,x.actualAmount]),[['payable_payment',4000],['transfer_fee',440]]);
  assert.match(rows.rows[1].description,/仕入先/);
  assert.equal(rows.totals.a.closing,15560);
  b.post(b.confirm('two',1000,{method:'bank_transfer',feeAmount:0}));
  assert.throws(()=>b.post(b.confirm('three',5000,{method:'other',feeAmount:1})),/支払方法/);
  b.post(b.confirm('three',5000,{method:'other',feeAmount:0}));
  assert.equal(b.store.find('payables','p').status,'支払済');
  assert.equal(b.rows().filter(x=>x.source==='transfer_fee').length,1);
  assert.equal(b.balance('a','2026-11-30'),9560);
});

test('correction moves principal and fee together, cancel preserves audit and settles only principal again', t => {
  const b=fixture(t);
  b.post(b.confirm('one',4000,{method:'bank_transfer',feeAmount:440}));
  const fix=b.correction('pay_one','correctActual',{actualAmount:3500,feeAmount:330,account:'b',actualDate:'2026-12-01'});
  b.post(fix);
  assert.equal(b.post(fix).duplicate,true);
  assert.equal(b.store.find('payables','p').paidAmount,3500);
  assert.equal(b.balance('a','2026-11-30'),20000);
  assert.equal(b.balance('b','2026-12-01'),16170);
  const detail=b.ledger.get('getActualDetail',{id:'pay_one'});
  assert.equal(detail.history[0].before.transferFee.feeAmount,440);
  assert.equal(detail.history[0].after.transferFee.feeAmount,330);
  assert.throws(()=>b.post({action:'deleteRecord',sheet:'cashflow_transactions',id:detail.transferFee.child.id,expectedUpdatedAt:detail.transferFee.child.updatedAt}));
  b.post(b.correction('pay_one','cancelActual'));
  assert.equal(b.rows().find(x=>x.source==='transfer_fee').status,'取消');
  assert.equal(b.store.find('payables','p').paidAmount,0);
  assert.equal(b.balance('b','2026-12-01'),20000);
  b.post(b.confirm('new',10000,{method:'bank_transfer',feeAmount:330}));
  assert.equal(b.store.find('payables','p').paidAmount,10000);
});

test('manual transfer, collision warning, rollback and reopening work on the same record', t => {
  const b=fixture(t);
  const plan={action:'saveTransaction',id:'m',type:'出金',account:'a',plannedDate:'2026-11-20',plannedAmount:1000};
  b.post(plan);
  b.post({...plan,id:'oldfee',description:'従来の振込手数料',plannedAmount:220,status:'確定',actualDate:'2026-11-20',actualAmount:220});
  const fixed={...plan,status:'確定',actualDate:'2026-11-20',actualAmount:1000,method:'bank_transfer',
    feeAmount:220,transferRequestId:'one',expectedUpdatedAt:b.store.find('cashflow_transactions','m').updatedAt};
  assert.equal(b.ledger.get('checkTransferFee',{account:'a',date:'2026-11-20',feeAmount:220}).duplicate,true);
  assert.throws(()=>b.post(fixed),/手数料候補/);
  assert.equal(b.store.find('cashflow_transactions','m').status,'予定');
  assert.equal(b.rows().filter(x=>x.source==='transfer_fee').length,0);
  const approved={...fixed,acknowledgeFeeDuplicate:true};
  b.post(approved);
  assert.equal(b.post(approved).duplicate,true);
  assert.throws(()=>b.post({...approved,feeAmount:221}),/同じ確定操作ID/);
  assert.equal(b.store.find('cashflow_transactions','oldfee').actualAmount,220);
  b.post(b.correction('m','reopenActual'));
  assert.equal(b.rows().find(x=>x.source==='transfer_fee').status,'取消');
  b.post({...approved,feeAmount:110,transferRequestId:'two',expectedUpdatedAt:b.store.find('cashflow_transactions','m').updatedAt});
  assert.equal(b.rows().filter(x=>x.source==='transfer_fee').length,1);
  assert.equal(b.balance('a','2026-11-30'),18670);
});

test('schema 4 row migrates once and schema 5 backup restores links and amounts', async t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cashflow-fee-'));
  const file=path.join(dir,'schema4.sqlite');
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const from=new DatabaseSync(file);
  try {
    from.exec("CREATE TABLE cashflow_transactions(id TEXT PRIMARY KEY,source TEXT CHECK(source IN ('manual','payment_schedule')),sourceId TEXT) STRICT; CREATE INDEX test_source ON cashflow_transactions(source); INSERT INTO cashflow_transactions VALUES('legacy','manual',NULL); PRAGMA user_version=4;");
    const migration=require('../src/transfer-fees.cjs').migrateTransferFees;
    migration(from);
    migration(from);
    assert.equal(from.prepare("SELECT source FROM cashflow_transactions WHERE id='legacy'").get().source,'manual');
    assert.ok(from.prepare("SELECT 1 FROM sqlite_schema WHERE name='test_source'").get());
    assert.equal(from.prepare('PRAGMA user_version').get().user_version,5);
  } finally { from.close(); }
  const live=path.join(dir,'real.sqlite');
  const b=fixture(t,live);
  b.post(b.confirm('one',4000,{method:'bank_transfer',feeAmount:440}));
  const backupDir=path.join(dir,'backup');
  const m=await createBackup({databasePath:live,backupDir,statusDir:path.join(dir,'status')});
  const target=path.join(dir,'restored.sqlite');
  await restore(path.join(backupDir,m.id+'.manifest.json'),target);
  const restored=openStore(target);
  try {
    assert.deepEqual(restored.all('cashflow_transactions'),b.rows());
    assert.equal(createLedger(restored).get('getActualDetail',{id:'pay_one'}).transferFee.feeAmount,440);
  } finally { restored.close(); }
  b.store.close();

});
