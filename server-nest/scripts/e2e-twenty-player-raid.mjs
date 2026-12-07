import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';

const dbUrl = new URL(process.env.E2E_DATABASE_URL);
const api = new URL(process.env.E2E_API_BASE || 'http://127.0.0.1:4100/api');
assert.equal(dbUrl.hostname, '127.0.0.1');
assert.equal(dbUrl.pathname, '/gamer_raid_e2e');
assert.equal(api.hostname, '127.0.0.1');
const db = new pg.Client({ connectionString: dbUrl.href });
const dungeonId = 'holy_type_team_001';

async function request(path, body, player, expected = body === undefined ? 200 : 201) {
  const response = await fetch(`${api}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(player ? { Authorization: `Bearer ${player.accessToken}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(25000),
  });
  const data = await response.json();
  assert.equal(response.status, expected, `${path}: ${JSON.stringify(data)}`);
  return data;
}

async function playerFixture() {
  const player = await request('/auth/register', {
    username: `raid${randomUUID().slice(0, 8)}`, password: `Raid-${randomUUID()}`,
  });
  const roles = ['PHYSICAL_TANK', 'MAGIC_TANK', 'PHYSICAL_MELEE_DPS', 'MAGIC_MELEE_DPS', 'HEALER'];
  player.roster = [];
  for (const [index, role] of roles.entries()) {
    const id = randomUUID();
    player.roster.push(id);
    const equipment = { armor: { itemId: randomUUID(), itemData: { stats: { hp: 1000000, attack: 150000, magic_attack: 150000 } } } };
    const number = [49, 50, 51, 53, 55][index];
    await db.query(`
      INSERT INTO player_characters (id, "playerId", "characterConfigId", "attributeType", "professionType", level, equipment)
      VALUES ($1, $2, $3, 'LIGHT', $4, 100, $5)
    `, [id, player.player.id, `char_0${number}_light_${role.toLowerCase()}`, role, equipment]);
  }
  return player;
}

await db.connect();
try {
  const players = [];
  for (let i = 0; i < 4; i++) players.push(await playerFixture());
  const [leader, ...teammates] = players;
  await request('/multiplayer-rooms', { dungeonId }, leader, 400);
  for (const player of players) {
    await db.query(`
      INSERT INTO dungeon_progress (id, "playerId", "dungeonId", "successfulAttempts", "bestRecord")
      VALUES ($1, $2, 'holy_type_squad_001', 1, '{"soloClears":1}')
    `, [randomUUID(), player.player.id]);
  }
  await request(`/dungeons/${leader.player.id}/${dungeonId}/start`, { characterIds: players.flatMap(p => p.roster) }, leader, 400);
  await request(`/dungeons/${leader.player.id}/${dungeonId}/sweep`, { characterId: leader.roster[0], count: 1 }, leader, 400);
  const room = await request('/multiplayer-rooms', { dungeonId }, leader);
  const path = `/multiplayer-rooms/${room.room_id}`;
  await request(`${path}/member`, { characterIds: leader.roster.slice(0, 4), isReady: true }, leader, 400);
  for (const teammate of teammates) {
    await request(`/friends-assist/${leader.player.id}/request`, { addresseePlayerId: teammate.player.id }, leader);
    await request(`/friends-assist/${teammate.player.id}/accept`, { requesterPlayerId: leader.player.id }, teammate);
    const invite = await request(`${path}/invite`, { inviteePlayerId: teammate.player.id }, leader);
    await request(`/multiplayer-rooms/invitations/${invite.invitation_id}/accept`, { characterIds: teammate.roster }, teammate);
  }
  for (const player of players) await request(`${path}/member`, { characterIds: player.roster, isReady: true }, player);
  const started = await request(`${path}/start`, {}, leader);
  assert.equal(started.status, 'in_battle');
  const countdown = await request(`${path}/battle`, undefined, leader);
  assert(countdown.countdown > 0);
  assert.equal(countdown.frame.time, 0);
  await request(`${path}/speed/agree`, {}, leader, 409);
  await delay(3100);
  for (const [index, player] of players.entries()) {
    const vote = await request(`${path}/speed/agree`, {}, player);
    assert.deepEqual(vote, { speed: index === 3 ? 4 : 1, agreed: index + 1, total: 4 });
  }
  const deadline = Date.now() + 50_000;
  let status;
  do {
    status = await request(`${path}/battle`, undefined, leader);
    for (const player of players) await request(`${path}/heartbeat`, {}, player);
    if (!status.ready) await delay(800);
  } while (!status.ready && Date.now() < deadline);
  assert(status.ready);
  assert.equal(status.outcome.bossesSpawned, 3);
  assert(status.outcome.bossesKilled > 0);
  for (const player of players) {
    const result = await request(`${path}/settle`, {}, player);
    assert.equal(result.record.rewards.granted[0].quantity, status.outcome.bossesKilled);
    assert.equal(result.record.resultPayload.passed, status.outcome.passed);
  }
  const liked = await request(`${path}/like/${teammates[0].player.id}`, {}, leader);
  assert.deepEqual(await request(`${path}/like/${teammates[0].player.id}`, {}, leader), liked);
  const reopened = await request(`${path}/reopen`, {}, leader);
  assert.equal(reopened.status, 'waiting');
  assert(reopened.members.every(member => !member.is_ready && member.character_ids.length === 5));
  const kicked = await request(`${path}/kick/${teammates[0].player.id}`, {}, leader);
  assert.equal(kicked.members.length, 3);
  console.log('Four-player raid, countdown, voting, settlement, likes, rematch and removal passed', status.outcome);
  if (process.env.E2E_WEB_BASE) {
    const { chromium } = createRequire(import.meta.url)('playwright');
    const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH });
    try {
      const web = new URL(process.env.E2E_WEB_BASE);
      assert.equal(web.hostname, '127.0.0.1');
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(({ session, origin }) => {
        window.__GAMER_RUNTIME_CONFIG__ = { formalOnline: true, staticDemo: false, apiBase: origin };
        localStorage.setItem('gamer_online_current_session', JSON.stringify(session));
        localStorage.setItem('gamer_online_access_token', session.accessToken);
        localStorage.setItem('gamer_online_player_id', session.player.id);
      }, { session: leader, origin: api.origin });
      await page.goto(`${web.origin}/#/dungeons/multiplayer`);
      await page.getByText('房间成员 3/4，角色 15/20', { exact: false }).waitFor().catch(async error => {
        throw new Error(`${error.message}\n${await page.locator('body').innerText()}`);
      });
      assert.equal(await page.getByRole('button', { name: '房主开战', exact: true }).isDisabled(), true);
      await page.getByRole('button', { name: '技能', exact: true }).first().click();
      await page.waitForURL(url => url.hash.startsWith('#/characters?from=raid'));
      await page.getByRole('button', { name: '关闭角色详情' }).click();
      await page.getByRole('button', { name: '返回组队房间' }).click();
      await page.getByText('房间成员 3/4，角色 15/20', { exact: false }).waitFor();
      assert.deepEqual(errors, []);
      console.log('Mobile room and character editor round trip passed');
    } finally {
      await browser.close();
    }
  }
} finally {
  await db.end();
}
