import test from 'node:test';
import assert from 'node:assert';
import { classifyIntent, tablesMentioned, rankTables, wantsQuery } from '../server/ai/intent.js';
import { RuleBasedAssistant } from '../server/ai/RuleBasedAssistant.js';

const col = (name, dataType = 'TEXT', extra = {}) => ({ name, dataType, ...extra });
const schema = {
  databaseName: 'shop',
  databaseType: 'sqlite',
  tables: [
    { name: 'customers', rowCount: 10, columns: [col('id', 'INTEGER', { isPrimaryKey: true }), col('name'), col('email')], primaryKey: ['id'], foreignKeys: [], indexes: [] },
    { name: 'products', rowCount: 5, columns: [col('id', 'INTEGER'), col('title'), col('rating', 'REAL'), col('price', 'REAL')], primaryKey: ['id'], foreignKeys: [], indexes: [] },
    { name: 'order_items', rowCount: 40, columns: [col('id', 'INTEGER'), col('order_id', 'INTEGER'), col('quantity', 'INTEGER')], primaryKey: ['id'], foreignKeys: [{ columnName: 'order_id', referencedTable: 'orders', referencedColumn: 'id' }], indexes: [] },
    { name: 'orders', rowCount: 20, columns: [col('id', 'INTEGER'), col('customer_id', 'INTEGER'), col('total', 'REAL'), col('status')], primaryKey: ['id'], foreignKeys: [], indexes: [] },
    { name: 'categories', rowCount: 3, columns: [col('id', 'INTEGER'), col('label')], primaryKey: ['id'], foreignKeys: [], indexes: [] }
  ]
};

test('table matching is whole-word and singular/plural aware', () => {
  const names = q => tablesMentioned(q, schema).map(t => t.name);
  assert.deepStrictEqual(names('show the customer list'), ['customers']);
  assert.deepStrictEqual(names('every category has a label'), ['categories']);
  assert.deepStrictEqual(names('what are the order items'), ['order_items']);
  assert.deepStrictEqual(names('a border case'), []); // "order" inside "border" must not match
});

test('a "rating" column is not mistaken for the health score', () => {
  const r = classifyIntent('what is the average rating of products', schema);
  assert.notStrictEqual(r.intent, 'health');
  assert.strictEqual(r.needsModel, true);
});

test('analytical questions are not answered with a canned table description', () => {
  const r = classifyIntent('what is the total of orders', schema);
  assert.notStrictEqual(r.intent, 'describe');
  assert.strictEqual(r.needsModel, true);
});

test('plain describe / count / health questions are still instant', () => {
  assert.deepStrictEqual(
    [classifyIntent('describe customers', schema).intent, classifyIntent('what does the orders table store', schema).intent],
    ['describe', 'describe']
  );
  const count = classifyIntent('count customers', schema);
  assert.strictEqual(count.intent, 'data');
  assert.strictEqual(count.needsModel, false);
  assert.strictEqual(classifyIntent('what is the health score', schema).intent, 'health');
  assert.strictEqual(classifyIntent('how many tables are there', schema).intent, 'stats');
});

test('filters and aggregates go to the model', () => {
  assert.strictEqual(classifyIntent('show customers where email contains gmail', schema).needsModel, true);
  assert.strictEqual(classifyIntent('count orders per customer', schema).needsModel, true);
});

test('questions about "issues in <table>" keep their table context for the model', () => {
  const r = classifyIntent('what issues are in the orders table', schema);
  assert.strictEqual(r.needsModel, true);
});

test('rankTables finds tables through column names', () => {
  const top = rankTables('which products have a rating above 4', schema, 3).map(t => t.name);
  assert.strictEqual(top[0], 'products');
  assert.ok(rankTables('email addresses', schema).some(t => t.name === 'customers'));
});

test('wantsQuery', () => {
  assert.ok(wantsQuery('count the orders'));
  assert.ok(!wantsQuery('why is my schema slow'));
});

test('rule assistant answers table-count questions from the schema', () => {
  const out = RuleBasedAssistant.answer({ message: 'how many tables', schema, intent: { intent: 'stats', tables: [] } });
  assert.match(out.content, /5 tables/);
});

test('rule assistant says plainly when nothing is connected', () => {
  const out = RuleBasedAssistant.answer({ message: 'hi', schema: null });
  assert.match(out.content, /No database schema is loaded/);
});
