import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import pg from 'pg';
import { createRequire } from 'node:module';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const url = new URL(process.env.E2E_DATABASE_URL || '');
assert(['localhost', '127.0.0.1'].includes(url.hostname), 'isolated local PostgreSQL required');
const admin = new pg.Client({ connectionString: url.toString() });
const database = `audit_stars_${randomUUID().replaceAll('-', '')}`;
const require = createRequire(import.meta.url);
const migrations = readdirSync('dist/database/migrations').filter(name => name.endsWith('.js') && !name.includes('CharacterStarRebalance'));
await admin.connect();
let db;
try {
  await admin.query(`CREATE DATABASE "${database}"`);
  url.pathname = `/${database}`;
  const before = new DataSource({ type: 'postgres', url: url.toString(),
    migrations: migrations.map(name => Object.values(require(resolve('dist/database/migrations', name)))[0]),
    migrationsTableName: 'typeorm_migrations' });
  await before.initialize();
  try { await before.runMigrations(); } finally { await before.destroy(); }
  db = new pg.Client({ connectionString: url.toString() });
  await db.connect();
  const heroes = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const playerIds = ['first', 'second', 'first', 'first'];
  const configIds = ['shared_hero', 'shared_hero', 'untouched_hero', 'bad_hero'];
  const stars = [5, 2, 1, 2];
  for (let i = 0; i < heroes.length; i++) {
    await db.query(`INSERT INTO player_characters (id,"playerId","characterConfigId","attributeType","professionType","level","equipment")
      VALUES ($1,$2,$3,'WATER','PHYSICAL_TANK',30,$4)`, [heroes[i], playerIds[i], configIds[i], { star: stars[i], weapon: { itemId: 'keep' } }]);
    if (i === 3) continue;
    for (let step = 2; step <= stars[i]; step++) {
      await db.query(`INSERT INTO operation_requests ("playerId",operation,"idempotencyKey","requestHash",response)
        VALUES ($1,'character-star-up',$2,'test',$3)`, [playerIds[i], `${i}-${step}`,
        { success: true, character: { id: heroes[i], star: step }, consumedShards: (step - 1) * 5 }]);
    }
  }
  await db.query(`INSERT INTO inventory_items ("playerId","itemConfigId","itemType",quantity,payload)
    VALUES ('first','shared_hero_shard','fragment',7,'{"keep":"metadata"}')`);
  const migrate = () => execFileSync(process.execPath, ['dist/database/run-migrations.js'], {
    env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: url.toString(), DB_SSL: 'false' },
    encoding: 'utf8', stdio: 'pipe', timeout: 30000,
  }).trim();
  const inventory = () => db.query(`SELECT "playerId", "quantity", "payload" FROM inventory_items ORDER BY "playerId"`).then(result => result.rows);
  assert.throws(migrate, error => error.stderr.includes('old upgrade receipts do not match'));
  assert.deepEqual((await inventory()).map(row => row.quantity), [7], 'failed migration must not issue any refunds');
  assert.equal((await db.query('SELECT equipment FROM player_characters WHERE id=$1', [heroes[0]])).rows[0].equipment.star, 5);
  await db.query('DELETE FROM player_characters WHERE id=$1', [heroes[3]]);
  console.log(migrate());
  console.log(migrate());
  const rows = await inventory();
  assert.deepEqual(rows.map(row => [row.playerId, row.quantity]), [['first', 57], ['second', 5]]);
  assert.equal(rows[0].payload.keep, 'metadata');
  assert.equal(rows[1].payload.materialType, 'CHARACTER_SHARD');
  const reset = (await db.query('SELECT equipment, level FROM player_characters')).rows;
  assert.equal(reset.length, 3);
  for (const row of reset) assert.deepEqual(row, { equipment: { star: 1, weapon: { itemId: 'keep' } }, level: 30 });
  await assert.rejects(db.query(`INSERT INTO operation_requests ("playerId",operation,"idempotencyKey","requestHash")
    VALUES ('first','character-star-up','retired','test')`), error => error.code === '23514');
  console.log('PASS: exact refunds, stack preservation, missing stack, separate players, atomic failure and repeated migration');
} finally {
  if (db) await db.end();
  await admin.query(`DROP DATABASE IF EXISTS "${database}"`);
  await admin.end();
}
