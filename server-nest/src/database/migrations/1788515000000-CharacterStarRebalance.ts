import { MigrationInterface, QueryRunner } from 'typeorm';

export class CharacterStarRebalance1788515000000 implements MigrationInterface {
  name = 'CharacterStarRebalance1788515000000';

  public async up(runner: QueryRunner): Promise<void> {
    // Block old application instances from charging the retired rate during cutover.
    await runner.query(`
      ALTER TABLE "operation_requests" ADD CONSTRAINT "CHK_character_star_up_v2"
      CHECK ("operation" <> 'character-star-up') NOT VALID
    `);
    await runner.query(`
      CREATE TEMP TABLE character_star_refunds ON COMMIT DROP AS
      WITH elevated AS (
        SELECT "id", "playerId", "characterConfigId", "equipment",
               ("equipment"->>'star')::integer AS star
        FROM "player_characters"
        WHERE "equipment"->>'star' IN ('2', '3', '4', '5')
      ), receipts AS (
        SELECT "playerId", "response"#>>'{character,id}' AS character_id,
               "response"#>>'{character,star}' AS step,
               "response"->>'consumedShards' AS spent
        FROM "operation_requests"
        WHERE "operation" = 'character-star-up' AND "response"->>'success' = 'true'
      )
      SELECT e.*, count(r.step) AS steps, count(DISTINCT r.step) AS distinct_steps,
             count(*) FILTER (WHERE (r.step, r.spent) IN (('2','5'), ('3','10'), ('4','15'), ('5','20'))
                AND r.step <= e.star::text) AS verified_steps,
             coalesce(sum(CASE WHEN r.spent IN ('5','10','15','20') THEN r.spent::integer END), 0)::integer AS refund
      FROM elevated e LEFT JOIN receipts r ON r."playerId" = e."playerId" AND r.character_id = e."id"::text
      GROUP BY e."id", e."playerId", e."characterConfigId", e."equipment", e.star
    `);
    await runner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM character_star_refunds
                   WHERE steps <> star - 1 OR distinct_steps <> steps OR verified_steps <> steps) THEN
          RAISE EXCEPTION 'Character star reset stopped: old upgrade receipts do not match current stars';
        END IF;
      END $$
    `);
    await runner.query(`
      INSERT INTO "inventory_items" ("playerId", "itemConfigId", "itemType", "quantity", "payload")
      SELECT "playerId", "characterConfigId" || '_shard', 'fragment', sum(refund)::integer,
             jsonb_build_object('duplicateCharacter', "characterConfigId", 'materialType', 'CHARACTER_SHARD',
               'rarity', coalesce(max("equipment"->>'rarity'), 'rare'), 'name',
               coalesce(max("equipment"->>'characterName'), "characterConfigId") || '角色碎片')
      FROM character_star_refunds GROUP BY "playerId", "characterConfigId"
      ON CONFLICT ("playerId", "itemConfigId", "itemType")
      WHERE "itemType" IN ('material', 'currency', 'fragment', 'consumable')
      DO UPDATE SET "quantity" = "inventory_items"."quantity" + EXCLUDED."quantity", "updatedAt" = now()
    `);
    await runner.query(`
      UPDATE "player_characters" ch SET "equipment" = jsonb_set(ch."equipment", '{star}', '1'::jsonb),
             "updatedAt" = now()
      FROM character_star_refunds refund WHERE ch."id" = refund."id"
    `);
  }

  public async down(): Promise<void> {
    throw new Error('Character star refunds cannot be reverted after the shards have been made spendable');
  }
}
