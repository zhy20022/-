import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Repository } from 'typeorm';
import { applyCharacterExp } from '../common/leveling';
import { IdempotencyService } from '../common/idempotency.service';
import { GameConfigsService } from '../configs/configs.service';
import { DailyGoalsService } from '../daily-goals/daily-goals.service';
import { BattleRecordEntity, DungeonProgressEntity, OperationRequestEntity, PlayerCharacterEntity, PlayerEntity } from '../database/entities';
import { DungeonsService } from '../dungeons/dungeons.service';
import { InventoryGrantItem, InventoryService } from '../inventory/inventory.service';
import { ServerBattle } from './battle-simulation.service';
import { OnlineFeaturesService } from '../online-features/online-features.service';
import { FriendsAssistService } from '../friends-assist/friends-assist.service';
import { dungeonMaterialRewards, playbackTime } from '../dungeons/dungeon-rules';

export interface BattleSettlementInput {
  playerId: string;
  dungeonId: string;
  characterIds: string[];
  success: boolean;
  duration: number;
  damageScore?: number;
  singleMonstersKilled?: number;
  groupMonstersKilled?: number;
  rewards?: InventoryGrantItem[];
  clientTrace?: Record<string, unknown>;
}

@Injectable()
export class BattleSettlementService {
  constructor(
    private readonly inventory: InventoryService,
    private readonly idempotency: IdempotencyService,
    private readonly configs: GameConfigsService,
    private readonly dailyGoals: DailyGoalsService,
    private readonly dungeons: DungeonsService,
    private readonly onlineFeatures: OnlineFeaturesService,
    private readonly friends: FriendsAssistService,
    @InjectRepository(PlayerEntity) private readonly players: Repository<PlayerEntity>,
    @InjectRepository(PlayerCharacterEntity) private readonly characters: Repository<PlayerCharacterEntity>,
    @InjectRepository(BattleRecordEntity) private readonly battles: Repository<BattleRecordEntity>,
    @InjectRepository(DungeonProgressEntity) private readonly progress: Repository<DungeonProgressEntity>,
  ) {}

  async settle(input: BattleSettlementInput, transactionManager?: EntityManager) {
    if (!input.dungeonId || !input.characterIds?.length) {
      throw new BadRequestException('dungeonId and characterIds are required');
    }
    if (!Number.isFinite(input.duration) || input.duration < 0) throw new BadRequestException('duration must be non-negative');
    const battleSeed = input.clientTrace?.battleSeed;
    if (typeof battleSeed !== 'string' || !/^[0-9a-f-]{36}$/i.test(battleSeed)) {
      throw new BadRequestException('start a dungeon before submitting its battleSeed');
    }
    // The battle identity, not a replaceable HTTP header, owns the one-time payout.
    return this.idempotency.execute(input.playerId, 'battle-settlement', battleSeed, input, async ({ manager, player }) => {
      if (player.flags?.activeBattleSeed !== battleSeed) {
        throw new BadRequestException('battle entry is no longer active');
      }
      const started = await manager.findOne(OperationRequestEntity, {
        where: { playerId: input.playerId, operation: 'battle-start', idempotencyKey: battleSeed },
      });
      const ticket = started?.response;
      if (ticket?.roomId && (!transactionManager || input.clientTrace?.roomId !== ticket.roomId)) {
        throw new BadRequestException('settle multiplayer battles through the room endpoint');
      }
      const dungeon = ticket?.dungeon as { dungeonId?: string } | undefined;
      if (!ticket || dungeon?.dungeonId !== input.dungeonId ||
          JSON.stringify(ticket.characterIds) !== JSON.stringify(input.characterIds)) {
        throw new BadRequestException('battle does not match a server-issued dungeon entry');
      }
      const elapsed = (Date.now() - new Date(String(ticket.serverTime)).getTime()) / 1000;
      if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > 3600) {
        throw new BadRequestException('battle entry expired; start the dungeon again');
      }
      const authoritative = ticket.serverBattle as ServerBattle | undefined;
      if (!authoritative || authoritative.engineVersion !== 'authored-python-v1') {
        throw new BadRequestException('legacy battle entry; start a new server-computed battle');
      }
      const onlineDungeon = this.dungeons.getOptional(input.dungeonId);
      const raid = onlineDungeon?.dungeonType === 'TEAM';
      if (authoritative.duration > playbackTime(ticket) + (raid ? 0 : 1)) {
        throw new BadRequestException('battle duration exceeds elapsed server time at maximum 4x speed');
      }
      player.flags = { ...player.flags, activeBattleSeed: null };
      await manager.save(player);
      const characterOwners = ticket.characterOwners as Record<string, string> | undefined;
      const assistCharacterIds = Array.isArray(ticket.assistCharacterIds) ? ticket.assistCharacterIds.map(String) : [];
      if (!characterOwners || Object.keys(characterOwners).length !== input.characterIds.length ||
          input.characterIds.some((characterId) => !characterOwners[characterId])) {
        throw new BadRequestException('battle entry is missing character ownership data');
      }
      const ownedIds = input.characterIds.filter((characterId) => characterOwners[characterId] === input.playerId);
      const assistIds = input.characterIds.filter((characterId) => characterOwners[characterId] !== input.playerId);
      if (assistIds.some((characterId) => !assistCharacterIds.includes(characterId))) {
        throw new BadRequestException('battle entry assist roster does not match characters');
      }
      const ownedCharacters = await manager.find(PlayerCharacterEntity, {
        where: { id: In(ownedIds), playerId: input.playerId },
        lock: { mode: 'pessimistic_write' },
      });
      const assistCharacters = raid && ticket.roomId
        ? await manager.find(PlayerCharacterEntity, { where: { id: In(assistIds) } })
        : await this.friends.resolveAssistCharacters(input.playerId, assistIds, manager);
      const allCharacters = input.characterIds.map((characterId) =>
        ownedCharacters.find((character) => character.id === characterId) ||
        assistCharacters.find((character) => character.id === characterId)!,
      );
      if (ownedCharacters.length !== ownedIds.length || assistCharacters.length !== assistIds.length ||
          allCharacters.some((character, index) => character.playerId !== characterOwners[input.characterIds[index]])) {
        throw new BadRequestException('battle characters no longer match the server-issued ownership');
      }

      const experienceResult = onlineDungeon?.dungeonType === 'SINGLE'
        ? this.dungeons.calculateExperienceRewards(
          this.dungeons.assertCanEnter(input.dungeonId, allCharacters),
          authoritative.combatDuration ?? authoritative.duration,
          authoritative.singleMonstersKilled,
          authoritative.groupMonstersKilled,
        )
        : null;
      if (experienceResult) {
        experienceResult.success = authoritative.success;
        if (!authoritative.success) experienceResult.gold = 0;
      }
      const effectiveInput = {
        ...input,
        success: authoritative.success,
        duration: authoritative.duration,
        damageScore: authoritative.damageScore,
        rewards: undefined,
      };
      const materialRewards = onlineDungeon && dungeonMaterialRewards(onlineDungeon.dungeonType, onlineDungeon.attributeType,
        Number(authoritative.bossesKilled || 0), Number(authoritative.bossesSpawned || 0), authoritative.success);
      const normalizedRewards = materialRewards ?? (experienceResult
        ? this.buildExperienceRewards(experienceResult.expCrystals)
        : await this.normalizeRewards(effectiveInput, manager));
      const granted = normalizedRewards.length > 0
        ? await this.inventory.grant(input.playerId, normalizedRewards, 'battle_settlement', manager)
        : [];
      let updatedCharacters: PlayerCharacterEntity[] = [];
      if (experienceResult) {
        if (experienceResult.gold > 0) {
          player.gold += experienceResult.gold;
          await manager.save(player);
        }
        if (experienceResult.directCharacterExp > 0) {
          updatedCharacters = await this.applyDirectCharacterExp(manager, ownedCharacters, experienceResult.directCharacterExp);
        }
      }
      const assistRewards: Array<{ helperPlayerId: string; helperCharacterId: string; recordId: string }> = [];
      if (effectiveInput.success && !raid) {
        const uniqueHelpers = new Map<string, PlayerCharacterEntity>();
        for (const character of assistCharacters) {
          if (!uniqueHelpers.has(character.playerId)) uniqueHelpers.set(character.playerId, character);
        }
        for (const helper of uniqueHelpers.values()) {
          const assist = await this.friends.recordAssist(
            input.playerId,
            helper.playerId,
            helper.id,
            input.dungeonId,
            { battleSeed, source: 'online_multiplayer_dungeon' },
            manager,
          );
          assistRewards.push({ helperPlayerId: helper.playerId, helperCharacterId: helper.id, recordId: assist.id });
        }
      }
      const progress = await this.updateProgress(manager, effectiveInput, authoritative.noDeaths === true,
        !ticket.roomId && assistIds.length === 0, Number(authoritative.bossesKilled || 0),
        raid ? authoritative.passed ?? authoritative.success : undefined);
      const record = await manager.save(manager.create(BattleRecordEntity, {
        playerId: input.playerId,
        dungeonId: input.dungeonId,
        success: effectiveInput.success,
        duration: effectiveInput.duration,
        damageScore: authoritative.damageScore,
        characterIds: input.characterIds,
        rewards: { granted: normalizedRewards, gold: experienceResult?.gold || 0, directCharacterExp: experienceResult?.directCharacterExp || 0 },
        resultPayload: {
          clientTrace: input.clientTrace || {},
          serverRewards: experienceResult || null,
          assistRewards,
          engineVersion: authoritative.engineVersion,
          serverBattleSeed: battleSeed,
          progressId: progress.id,
          ...(raid ? { passed: authoritative.passed ?? authoritative.success, bossesKilled: authoritative.bossesKilled,
            bossesSpawned: authoritative.bossesSpawned } : {}),
        },
      }));
      if (onlineDungeon?.dungeonType === 'SERVER_BOSS' && effectiveInput.success) {
        await this.onlineFeatures.recordWorldBossDamage(manager, input.playerId, input.dungeonId, authoritative.damageScore);
      }
      if (effectiveInput.success) {
        await this.dailyGoals.recordEvent(input.playerId, 'battle_clear', 1, {
          battleRecordId: record.id,
          dungeonId: input.dungeonId,
        }, manager);
      }

      return {
        record,
        progress,
        rewards: granted,
        player,
        characters: updatedCharacters,
        assistRewards,
        serverRewards: experienceResult,
        outcome: effectiveInput.success ? 'success' : raid && authoritative.passed ? 'passed' : 'failed',
      };
    }, transactionManager);
  }

  async records(playerId: string) {
    await this.assertPlayer(playerId);
    return this.battles.find({ where: { playerId }, order: { createdAt: 'DESC' }, take: 100 });
  }

  async dungeonProgress(playerId: string) {
    await this.assertPlayer(playerId);
    return this.progress.find({ where: { playerId }, order: { updatedAt: 'DESC' }, take: 100 });
  }

  private async normalizeRewards(input: BattleSettlementInput, manager?: EntityManager): Promise<InventoryGrantItem[]> {
    const config = await this.configs.getContentConfig('reward_rules', manager);
    const payload = config.payload as {
      battleSettlement?: {
        allowClientRewards?: boolean;
        defaultSuccessRewards?: InventoryGrantItem[];
        dungeons?: Array<{ dungeonId: string; successRewards?: InventoryGrantItem[]; failedRewards?: InventoryGrantItem[] }>;
      };
    } | null;
    const rules = payload?.battleSettlement;
    const dungeonRule = rules?.dungeons?.find((item) => item.dungeonId === input.dungeonId);
    const configuredRewards = input.success ? dungeonRule?.successRewards : dungeonRule?.failedRewards;
    if (configuredRewards?.length) {
      return configuredRewards.filter((item) => item.quantity > 0);
    }
    if (!input.success) return [];
    return rules?.defaultSuccessRewards?.length ? rules.defaultSuccessRewards : [{
      itemConfigId: 'generic_battle_material',
      itemType: 'material',
      quantity: 1,
      payload: { category: 'battle_settlement_default' },
    }];
  }

  private async updateProgress(manager: EntityManager, input: BattleSettlementInput, noDeaths = false, solo = false, bossesKilled = 0, raidPassed?: boolean) {
    const progress = manager.getRepository(DungeonProgressEntity);
    let row = await progress.findOne({
      where: { playerId: input.playerId, dungeonId: input.dungeonId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!row) {
      row = progress.create({
        playerId: input.playerId,
        dungeonId: input.dungeonId,
        totalAttempts: 0,
        successfulAttempts: 0,
        failedAttempts: 0,
        bestDamageScore: 0,
        bestRecord: {},
      });
    }
    row.totalAttempts += 1;
    const flawlessCount = Number(row.bestRecord?.flawlessCount || 0) + (input.success && noDeaths ? 1 : 0);
    const soloClears = Number(row.bestRecord?.soloClears || 0) + (input.success && solo ? 1 : 0);
    const maxBossesKilled = Math.max(Number(row.bestRecord?.maxBossesKilled || 0), input.success || raidPassed !== undefined ? bossesKilled : 0);
    const passedAttempts = Number(row.bestRecord?.passedAttempts || 0) + Number(Boolean(raidPassed));
    if (input.success) row.successfulAttempts += 1;
    else if (!raidPassed) row.failedAttempts += 1;
    if (input.success && (row.bestDuration == null || input.duration < row.bestDuration)) {
      row.bestDuration = input.duration;
      row.bestRecord = {
        duration: input.duration,
        damageScore: 0,
        characterIds: input.characterIds,
        settledAt: new Date().toISOString(),
      };
    }
    row.bestRecord = { ...row.bestRecord, flawlessCount, soloClears, maxBossesKilled,
      ...(raidPassed !== undefined ? { passedAttempts } : {}) };
    return progress.save(row);
  }

  private buildExperienceRewards(expCrystals: number): InventoryGrantItem[] {
    if (expCrystals <= 0) return [];
    return [{
      itemConfigId: 'character_exp_crystal',
      itemType: 'material',
      quantity: Math.min(999_999_999, Math.floor(expCrystals)),
      payload: {
        materialType: 'CHARACTER_EXP',
        name: '通用角色经验结晶',
        source: 'experience_dungeon',
      },
    }];
  }

  private async applyDirectCharacterExp(manager: EntityManager, characters: PlayerCharacterEntity[], amount: number) {
    const updated: PlayerCharacterEntity[] = [];
    for (const character of characters) {
      const growth = applyCharacterExp(character.level, character.exp, amount);
      character.level = growth.afterLevel;
      character.exp = growth.afterExp;
      character.skillSlots = { ...(character.skillSlots || {}), lastBattleGrowth: growth };
      updated.push(await manager.save(character));
    }
    return updated;
  }

  private async assertPlayer(playerId: string) {
    const player = await this.players.findOne({ where: { id: playerId } });
    if (!player) throw new NotFoundException('player not found');
    return player;
  }
}
