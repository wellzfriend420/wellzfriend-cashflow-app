'use strict';
const { createHash } = require('node:crypto');
const table = 'cashflow_transactions';

function migrateTransferFees(db) {
  if (db.prepare('PRAGMA user_version').get().user_version >= 5) return;
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    if (db.prepare('PRAGMA user_version').get().user_version === 4) {
      const { sql } = db.prepare('SELECT sql FROM sqlite_schema WHERE name=?').get(table);
      const indexes = db.prepare("SELECT sql FROM sqlite_schema WHERE tbl_name=? AND type='index' AND sql IS NOT NULL").all(table);
      const definition = sql.replace(/CREATE TABLE\s+"?cashflow_transactions"?/i, 'CREATE TABLE cashflow_transactions_next')
        .replace("'payment_schedule'))", "'payment_schedule','transfer_fee'))");
      if (!definition.includes("'transfer_fee'")) throw new Error('Unexpected transaction schema');
      db.exec(definition);
      db.exec('INSERT INTO cashflow_transactions_next SELECT * FROM cashflow_transactions; DROP TABLE cashflow_transactions; ALTER TABLE cashflow_transactions_next RENAME TO cashflow_transactions;');
      for (const index of indexes) db.exec(index.sql);
      db.exec(`CREATE UNIQUE INDEX cashflow_transfer_fee_parent ON cashflow_transactions(sourceId) WHERE source='transfer_fee';
        CREATE TABLE transfer_fee_details (
          transactionId TEXT PRIMARY KEY NOT NULL REFERENCES cashflow_transactions(id),
          method TEXT CHECK(method IN ('bank_transfer','other')),
          feeTransactionId TEXT UNIQUE REFERENCES cashflow_transactions(id)
        ) STRICT;
        CREATE TABLE transfer_confirm_requests (
          requestId TEXT PRIMARY KEY NOT NULL, digest TEXT NOT NULL,
          transactionId TEXT NOT NULL REFERENCES cashflow_transactions(id)
        ) STRICT;
        PRAGMA user_version=5;`);
    }
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Foreign key check failed');
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys=ON');
  }
}

function transferFeeService(repo) {
  const db = repo.db;
  const get = id => {
    const row = db.prepare('SELECT * FROM transfer_fee_details WHERE transactionId=?').get(id);
    const child = row?.feeTransactionId ? repo.find(table, row.feeTransactionId) : null;
    return { method: row?.method ?? null, feeAmount: child?.actualAmount ?? 0, child };
  };
  function input(data, amount, fallback = {}) {
    const method = data.method === undefined ? fallback.method ?? null : data.method;
    const feeAmount = data.feeAmount === undefined ? fallback.feeAmount ?? 0 : data.feeAmount;
    if (![null, 'bank_transfer', 'other'].includes(method)
       || !Number.isSafeInteger(feeAmount) || feeAmount < 0
       || !Number.isSafeInteger(amount + feeAmount) || (feeAmount > 0 && method !== 'bank_transfer')) {
      throw new Error('支払方法と振込手数料（0以上の整数円）を確認してください');
    }
    return { method, feeAmount };
  }
  function possibleDuplicate(account, date, amount, parentId = '') {
    return amount > 0 && Boolean(db.prepare(`SELECT 1 FROM cashflow_transactions
      WHERE account=? AND actualDate=? AND actualAmount=? AND type='出金' AND status='確定'
      AND id<>? AND source IN ('manual','transfer_fee')
      AND (source<>'transfer_fee' OR sourceId<>?)
      AND (source='transfer_fee' OR description LIKE '%手数料%' OR memo LIKE '%手数料%') LIMIT 1`)
      .get(account, date, amount, parentId, parentId));
  }
  function sync(parent, details, acknowledged) {
    const previous = get(parent.id);
    if (details.feeAmount && (previous.feeAmount !== details.feeAmount
        || previous.child?.actualDate !== parent.actualDate || previous.child?.account !== parent.account)
        && possibleDuplicate(parent.account, parent.actualDate, details.feeAmount, parent.id) && acknowledged !== true) {
      throw new Error('同日・同口座・同額の手数料候補があります。既存明細を確認してください');
    }
    let childId = previous.child?.id ?? null;
    if (details.feeAmount) {
      childId ||= 'fee_' + createHash('sha256').update(parent.id).digest('hex');
      const existing = repo.find(table, childId);
      if (existing && (existing.source !== 'transfer_fee' || existing.sourceId !== parent.id)) {
        throw new Error('振込手数料の明細IDが重複しています');
      }
      repo.save(table, { id: childId, source: 'transfer_fee', sourceId: parent.id, status: '確定',
        type: '出金', partner: parent.partner, description: '振込手数料' + (parent.partner ? '（' + parent.partner + '）' : ''),
        account: parent.account, actualDate: parent.actualDate, actualAmount: details.feeAmount, plannedDate: null, plannedAmount: null });
    } else if (previous.child?.status === '確定') {
      repo.save(table, { ...previous.child, status: '取消', actualDate: null, actualAmount: null });
    }
    if (details.method || childId || previous.method) {
      db.prepare(`INSERT INTO transfer_fee_details VALUES(?,?,?)
        ON CONFLICT(transactionId) DO UPDATE SET method=excluded.method,feeTransactionId=excluded.feeTransactionId`)
        .run(parent.id, details.method, childId);
    }
  }
  function request(data) {
    if (data.transferRequestId === undefined) return null;
    if (typeof data.transferRequestId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(data.transferRequestId)) {
      throw new Error('確定操作IDが不正です');
    }
    const normalized = Object.entries(data).sort(([a], [b]) => a.localeCompare(b));
    const digest = createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
    const prior = db.prepare('SELECT digest FROM transfer_confirm_requests WHERE requestId=?').get(data.transferRequestId);
    if (prior && prior.digest !== digest) throw new Error('同じ確定操作IDで内容が異なります');
    return { id: data.transferRequestId, digest, duplicate: Boolean(prior) };
  }
  function remember(operation, id) {
    if (operation) db.prepare('INSERT INTO transfer_confirm_requests VALUES(?,?,?)').run(operation.id, operation.digest, id);
  }
  return { get, input, sync, possibleDuplicate, request, remember };
}

function checkTransferFeeIntegrity(db) {
  const broken = db.prepare(`SELECT 1
    FROM transfer_fee_details d
    JOIN cashflow_transactions p ON p.id=d.transactionId
    LEFT JOIN cashflow_transactions f ON f.id=d.feeTransactionId
    WHERE p.source NOT IN ('manual','payable_payment')
       OR (f.id IS NOT NULL AND (f.source IS NOT 'transfer_fee' OR f.sourceId IS NOT p.id
          OR f.type IS NOT '出金' OR f.plannedDate IS NOT NULL OR f.plannedAmount IS NOT NULL
          OR f.status NOT IN ('確定','取消')
          OR (f.status='確定' AND (d.method IS NOT 'bank_transfer' OR p.status IS NOT '確定'
             OR p.type IS NOT '出金' OR f.account IS NOT p.account OR f.actualDate IS NOT p.actualDate
             OR f.actualAmount IS NULL OR f.actualAmount<=0))))
    UNION ALL
    SELECT 1 FROM cashflow_transactions f WHERE f.source='transfer_fee'
      AND NOT EXISTS (SELECT 1 FROM transfer_fee_details d WHERE d.feeTransactionId=f.id)
    LIMIT 1`).get();
  if (broken) throw new Error('LEDGER_INTEGRITY_FAILED');
}

module.exports = { migrateTransferFees, transferFeeService, checkTransferFeeIntegrity };
