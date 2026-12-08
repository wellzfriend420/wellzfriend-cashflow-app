'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openStore } = require('../src/storage.cjs');
const ledger = require('../src/domain/ledger.cjs');
const current = require('../src/backup.cjs');
const { restore } = require('../tools/restore.cjs');
const math = require('../assets/cashflow-math.js');

const legacyRoot = process.env.CASHFLOW_SCHEMA4_ROOT;
const date = '2026-11-20';
const today = () => '2026-12-08';

test('preserve post-upgrade inputs, restore schema 5 and reconcile a reviewed schema 4 replay',
  { skip: !legacyRoot && 'Set CASHFLOW_SCHEMA4_ROOT to the retained schema 4 source' }, async () => {
    const oldStorage = require(path.join(legacyRoot, 'src/storage.cjs'));
    const oldLedger = require(path.join(legacyRoot, 'src/domain/ledger.cjs'));
    const oldBackup = require(path.join(legacyRoot, 'src/backup.cjs'));
    const oldRestore = require(path.join(legacyRoot, 'tools/restore.cjs'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wfs-fee-recovery-'));
    const live = path.join(root, 'source.sqlite');
    const v4 = path.join(root, 'pre');
    const v5 = path.join(root, 'post');
    const opened = [];
    const track = store => { opened.push(store); return store; };
    try {
      const old = track(oldStorage.openStore(live));
      const seed = oldLedger(old, { today });
      for (const id of ['a','b']) seed.post({action:'saveAccount',id,bank:'Synthetic',type:'普通',balance:20000,balanceDate:'2026-10-31'});
      seed.post({action:'savePayable',id:'p',partner:'Synthetic A',occDate:'2026-11-01',dueDate:date,account:'a',amount:10000});
      old.db.exec("INSERT INTO users VALUES('admin','synthetic','unused','admin','2026-01-01')");
      const pre = await oldBackup.createBackup({databasePath:live,backupDir:v4,statusDir:path.join(root,'status4')});
      old.close();

      const upgraded = track(openStore(live));
      const api = ledger(upgraded,{today});
      const payment = (id, amount, feeAmount) => api.post({action:'confirmPayable',id:'p',paymentId:id,
        account:'a',date,amount,method:'bank_transfer',feeAmount,expectedUpdatedAt:upgraded.find('payables','p').updatedAt});
      payment('kept',4000,440);
      payment('voided',1000,220);
      for (const [id,action,changes] of [
        ['pay_kept','correctActual',{actualAmount:3500,feeAmount:330,account:'b',actualDate:'2026-12-01'}],
        ['pay_voided','cancelActual',{}]
      ]) {
        const d=api.get('getActualDetail',{id}), r=d.transaction;
        api.post({action,id,reason:'synthetic recovery',confirmed:true,requestId:'review_'+id,
          expectedUpdatedAt:r.updatedAt,expectedParentVersion:d.debt.updatedAt,
          ...(action==='correctActual'?{type:r.type,partner:r.partner,description:r.description,memo:r.memo||'',...changes}:{}),
        },'admin');
      }
      api.post({action:'saveTransaction',id:'expense',type:'出金',account:'a',plannedDate:date,
        plannedAmount:1200,actualDate:date,actualAmount:1200,status:'確定',partner:'Synthetic B',
        method:'bank_transfer',feeAmount:110,transferRequestId:'expense_one'});
      const post = await current.createBackup({databasePath:live,backupDir:v5,statusDir:path.join(root,'status5')});
      const recovered = path.join(root,'forward.sqlite');
      await restore(path.join(v5,post.id+'.manifest.json'),recovered);
      assert.throws(()=>oldStorage.openStore(recovered),/newer/);
      const forward = track(openStore(recovered));
      for (const table of ['cashflow_transactions','payables','transfer_fee_details','transfer_confirm_requests','transaction_revisions']) {
        const all = store => store.db.prepare('SELECT * FROM '+table+' ORDER BY 1').all();
        assert.deepEqual(all(forward),all(upgraded));
      }

      const target = path.join(root,'reviewed-v4.sqlite');
      await oldRestore.restore(path.join(v4,pre.id+'.manifest.json'),target);
      const reviewed = track(oldStorage.openStore(target));
      const legacy = oldLedger(reviewed,{today});
      assert.equal(reviewed.find('payables','p').paidAmount,0);
      // Operator-reviewed replay of active results only. The version-5 backup keeps the complete audit.
      legacy.post({action:'confirmPayable',id:'p',paymentId:'kept',account:'b',date:'2026-12-01',amount:3500,
        expectedUpdatedAt:reviewed.find('payables','p').updatedAt});
      for (const r of [
        {id:'replay_fee_kept',account:'b',day:'2026-12-01',amount:330,description:'振込手数料（Synthetic A）／pay_kept'},
        {id:'expense',account:'a',day:date,amount:1200,description:'Synthetic B'},
        {id:'replay_fee_expense',account:'a',day:date,amount:110,description:'振込手数料（Synthetic B）／expense'}
      ]) legacy.post({action:'saveTransaction',id:r.id,account:r.account,type:'出金',status:'確定',
        plannedDate:r.day,actualDate:r.day,plannedAmount:r.amount,actualAmount:r.amount,description:r.description});
      assert.equal(reviewed.find('payables','p').paidAmount,3500);
      assert.equal(reviewed.find('cashflow_transactions','cf_p').plannedAmount,6500);
      assert.equal(reviewed.find('cashflow_transactions','pay_voided'),null);
      for (const [account, amount] of [['a',18690],['b',16170]]) {
        const closing = store => math.actualAt(store.find('accounts',account),store.all('cashflow_transactions'),'2026-12-08');
        assert.equal(closing(reviewed),amount);
        assert.equal(closing(reviewed),closing(forward));
      }
      assert.equal(reviewed.all('cashflow_transactions').filter(row=>row.description.startsWith('振込手数料（')).length,2);
      assert.equal(forward.db.prepare('SELECT count(*) n FROM transaction_revisions').get().n,2);
      assert.equal(oldBackup.inspectSnapshot(target).schemaVersion,4);
    } finally {
      for (const s of opened.reverse()) if (s.db.isOpen) s.close();
      fs.rmSync(root,{recursive:true,force:true});
    }
  });
