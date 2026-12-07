import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { IdempotencyService } from '../common/idempotency.service';
import { GachaRecordEntity, PlayerCharacterEntity, PlayerEntity } from '../database/entities';
import { GameConfigsService } from '../configs/configs.service';
import { DailyGoalsService } from '../daily-goals/daily-goals.service';
import { InventoryService } from '../inventory/inventory.service';
import { defaultSkillSlots } from '../players/skill-slot-rules';

export interface GachaEntry {
  entryId: string;
  type: 'character' | 'item';
  weight: number;
  rarity: string;
  name?: string;
  characterConfigId?: string;
  attributeType?: string;
  professionType?: string;
  itemConfigId?: string;
  itemType?: string;
  quantity?: number;
}

export interface GachaPool {
  key: string;
  name: string;
  cost?: { currency: string; amount: number };
  entries: GachaEntry[];
}

export interface CharacterConfig {
  id: string;
  name: string;
  attributeType: string;
  professionType: string;
  professionName?: string;
  rarity?: string;
  weaponName?: string;
  skills?: Array<Record<string, unknown>>;
}

const DEFAULT_POOL: GachaPool = {
  key: 'starter',
  name: 'Starter Recruitment',
  cost: { currency: 'gold', amount: 160 },
  entries: [
    {
      entryId: 'default_fire_dps',
      type: 'character',
      weight: 60,
      rarity: 'rare',
      characterConfigId: 'fire_dps_001',
      name: 'Fire Vanguard',
      attributeType: 'FIRE',
      professionType: 'PHYSICAL_MELEE_DPS',
    },
    {
      entryId: 'default_gold',
      type: 'item',
      weight: 40,
      rarity: 'common',
      itemConfigId: 'gold_pack_small',
      itemType: 'currency',
      quantity: 500,
      name: 'Small Gold Pack',
    },
  ],
};

@Injectable()
export class GachaService {
  constructor(
    private readonly configs: GameConfigsService,
    private readonly inventory: InventoryService,
    private readonly dailyGoals: DailyGoalsService,
    private readonly idempotency: IdempotencyService,
    @InjectRepository(GachaRecordEntity) private readonly records: Repository<GachaRecordEntity>,
    @InjectRepository(PlayerEntity) private readonly players: Repository<PlayerEntity>,
    @InjectRepository(PlayerCharacterEntity) private readonly characters: Repository<PlayerCharacterEntity>,
  ) {}

  async listPools() {
    return this.loadPools();
  }

  async draw(playerId: string, poolKey = 'starter', count = 1, idempotencyKey?: string) {
    if (![1, 10, 100].includes(count)) {
      throw new BadRequestException('draw count must be 1, 10, or 100');
    }
    const pool = (await this.loadPools()).find((item) => item.key === poolKey);
    if (!pool) throw new NotFoundException('gacha pool not found');
    const characterConfigs = await this.loadCharacterConfigMap();
    return this.idempotency.execute(playerId, 'gacha-draw', idempotencyKey, { poolKey, count }, async ({ manager, player }) => {
      const costAmount = Number(pool.cost?.amount || 0) * count;
      const costCurrency = this.normalizeCurrency(pool.cost?.currency || 'gold');
      if (costCurrency === 'gold') {
        if (player.gold < costAmount) {
          throw new BadRequestException('not enough gold');
        }
        player.gold -= costAmount;
        await manager.save(player);
      }

      const results = [];
      for (let index = 0; index < count; index += 1) {
        const entry = this.pickWeighted(pool.entries);
        results.push(await this.applyEntry(manager, playerId, entry, characterConfigs));
      }

      const record = await manager.save(manager.create(GachaRecordEntity, {
        playerId,
        poolKey,
        drawCount: count,
        results,
        cost: { currency: costCurrency, amount: costAmount },
      }));
      await this.dailyGoals.recordEvent(playerId, 'gacha_draw', 1, { recordId: record.id, poolKey, count }, manager);
      return { player, poolKey, count, cost: record.cost, results, recordId: record.id };
    });
  }

  private async applyEntry(
    manager: EntityManager,
    playerId: string,
    entry: GachaEntry,
    characterConfigs: Map<string, CharacterConfig>,
  ) {
    if (entry.type === 'character') {
      const configId = entry.characterConfigId || entry.entryId;
      const characterConfig = characterConfigs.get(configId) || null;
      const rarity = characterConfig?.rarity || entry.rarity;
      const existing = await manager.findOne(PlayerCharacterEntity, {
        where: { playerId, characterConfigId: configId },
        lock: { mode: 'pessimistic_write' },
      });
      if (existing) {
        const shards = await this.inventory.grant(playerId, [{
          itemConfigId: `${configId}_shard`,
          itemType: 'fragment',
          quantity: 1,
          payload: { duplicateCharacter: configId, rarity, materialType: 'CHARACTER_SHARD',
            name: `${characterConfig?.name || entry.name || configId}角色碎片` },
        }], 'gacha_duplicate', manager);
        return { ...entry, ...this.entryFromConfig(characterConfig), duplicate: true, shardsGranted: 1, convertedTo: { ...shards[0], quantity: 1 } };
      }
      const character = await manager.save(manager.create(PlayerCharacterEntity, {
        playerId,
        characterConfigId: configId,
        attributeType: characterConfig?.attributeType || entry.attributeType || 'FIRE',
        professionType: characterConfig?.professionType || entry.professionType || 'PHYSICAL_MELEE_DPS',
        level: 1,
        exp: 0,
        skillSlots: this.skillSlotsFromConfig(characterConfig),
        equipment: {
          star: 1,
          configId,
          rarity,
          weaponName: characterConfig?.weaponName || '',
        },
      }));
      return { ...entry, ...this.entryFromConfig(characterConfig), duplicate: false, character };
    }

    const granted = await this.inventory.grant(playerId, [{
      itemConfigId: entry.itemConfigId || entry.entryId,
      itemType: entry.itemType || 'material',
      quantity: Number(entry.quantity || 1),
      payload: { rarity: entry.rarity, name: entry.name || entry.entryId },
    }], 'gacha', manager);
    return { ...entry, granted: granted[0] };
  }

  private pickWeighted(entries: GachaEntry[]) {
    const valid = entries.filter((entry) => entry.weight > 0);
    if (valid.length === 0) throw new BadRequestException('gacha pool has no valid entries');
    const total = valid.reduce((sum, entry) => sum + entry.weight, 0);
    let roll = Math.random() * total;
    for (const entry of valid) {
      roll -= entry.weight;
      if (roll <= 0) return entry;
    }
    return valid[valid.length - 1];
  }

  private normalizeCurrency(currency: string) {
    return currency === 'premiumCurrency' ? 'gold' : currency;
  }

  private async loadPools(): Promise<GachaPool[]> {
    const config = await this.configs.getContentConfig('gacha_pools');
    const payload = config.payload as { pools?: GachaPool[] } | null;
    return payload?.pools?.length ? payload.pools : [DEFAULT_POOL];
  }

  private async loadCharacterConfigMap() {
    const config = await this.configs.getContentConfig('characters');
    const payload = config.payload as { characters?: CharacterConfig[] } | null;
    return new Map((payload?.characters || []).map((character) => [character.id, character]));
  }

  private entryFromConfig(config: CharacterConfig | null) {
    if (!config) return {};
    return {
      name: config.name,
      rarity: config.rarity || 'rare',
      attributeType: config.attributeType,
      professionType: config.professionType,
      professionName: config.professionName,
      weaponName: config.weaponName || '',
      skills: config.skills || [],
    };
  }

  private skillSlotsFromConfig(config: CharacterConfig | null) {
    const skills = config?.skills || [];
    const authored = config && this.configs.getAuthoredCharacterSkills(config.id);
    const loadout = authored && authored.length === 3 ? defaultSkillSlots(authored.map(skill => ({
      skillId: `${config.id}:${skill.slot}`, logic: 'ABC'[skill.slot - 1],
    }))) : undefined;
    return {
      configId: config?.id,
      configuredSkills: skills,
      skillSlots: loadout,
    };
  }
}
