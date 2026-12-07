import { isFormalOnlineMode } from '../config'
import { getSeasonNumber } from './seasons'
import { LegacyPlayerRef, createIdempotencyKey, ensureOnlineSession, getApiErrorMessage, onlineApi } from './onlineApi'

export interface OnlineLegacyCharacter {
  season: number
  character_id: string
  config_id?: string
  number?: number
  name: string
  profession_type: string
  attribute_type: string
  level: number
  exp: number
  max_level: number
  exp_to_next_level: number
  exp_progress: number
  star: number
  story?: string
  base_stats?: OnlineLegacyCharacter['stats']
  equipment_bonus?: OnlineLegacyCharacter['stats']
  is_locked: boolean
  stats: {
    hp: number
    attack: number
    defense: number
    magic_attack: number
    magic_defense: number
  }
  equipment?: Record<string, unknown>
  skills?: Record<string, unknown>
  online_raw?: Record<string, unknown>
}

export interface OnlineLegacyDungeon {
  season: number
  dungeon_id: string
  name: string
  dungeon_type: string
  attribute_type: string
  is_unlocked: boolean
  difficulty_unlock?: string
  description: string
  duration: number
  difficulty: string
  difficulty_key: string
  difficulty_order: number
  monster_multiplier: number
  reward_multiplier: number
  recommended_level_bonus: number
  reward_config: {
    type: 'experience' | 'boss'
    base_exp: number
    base_gold: number
    spawn_start_time: number
    spawn_interval: number
    spawn_wave_count: number
    allowed_monster_types: string[]
    character_exp_per_single_kill: number
    character_exp_per_five_group_kills: number
  }
  reward_preview: {
    reward_type: string
    title: string
    main: string
    details: string[]
    thresholds: Array<{ label: string; amount: number }>
  }
  recommendation: {
    recommended_level: number
    recommended_attribute: string
    enemy_attribute: string
    attribute_hint: string
    party_size: number
    formation: Array<{ role: string; count: number }>
    summary: string
    roster_status?: {
      matching_attribute_count: number
      recommended_level_ready_count: number
      max_level_count: number
      party_size: number
      ready: boolean
      hint: string
    }
  }
  progress: {
    completion_count: number
    total_attempts: number
    sweep_unlocked: boolean
    sweep_unlock_count: number
    best_record: { duration?: number; rewards?: unknown }
  }
  progress_summary: {
    completion_count: number
    total_attempts: number
    best_time_text: string
    best_reward_text: string
    sweep_unlocked: boolean
    sweep_text: string
    sweep_unlock_count: number
  }
  online_raw?: Record<string, unknown>
}

const attributeNameMap: Record<string, string> = {
  FIRE: '火',
  WATER: '水',
  WIND: '风',
  EARTH: '土',
  LIGHT: '光',
  DARK: '暗',
  THUNDER: '雷',
  WOOD: '木',
}

const difficultyNameMap: Record<string, string> = {
  normal: '普通',
  hard: '困难',
  nightmare: '噩梦',
}

const difficultyOrderMap: Record<string, number> = {
  normal: 1,
  hard: 2,
  nightmare: 3,
}

const characterNameFromConfigId = (configId: string) => {
  const parts = String(configId || '').split('_')
  if (parts.length <= 2) return configId || '未知角色'
  return parts.slice(2).join(' ')
}

const normalizeAttribute = (value: string) => {
  const normalized = String(value || '').toUpperCase()
  if (normalized === 'LIGHTNING') return 'THUNDER'
  if (normalized === 'HOLY') return 'LIGHT'
  if (normalized === 'SHADOW') return 'DARK'
  return normalized
}

const estimateStats = (level: number, professionType: string) => {
  const isTank = professionType.includes('TANK')
  const isHealer = professionType.includes('HEALER') || professionType.includes('SUPPORT')
  const isMagic = professionType.includes('MAGIC') || professionType.includes('HEALER')
  const hp = Math.round((isTank ? 980 : isHealer ? 650 : 720) + level * (isTank ? 42 : 28))
  const attack = Math.round((isHealer ? 70 : 120) + level * (isMagic ? 7 : 9))
  return {
    hp,
    attack,
    defense: Math.round((isTank ? 85 : 48) + level * (isTank ? 5 : 3)),
    magic_attack: Math.round((isMagic ? 130 : 70) + level * (isMagic ? 9 : 5)),
    magic_defense: Math.round((isTank || isHealer ? 72 : 45) + level * 4),
  }
}

export const mapOnlineCharacter = (character: any): OnlineLegacyCharacter => {
  const level = Number(character.level || 1)
  const expToNext = Number(character.expToNextLevel || character.exp_to_next_level || 100)
  const exp = Number(character.exp || 0)
  const professionType = character.professionType || character.profession_type || 'UNKNOWN'
  const name =
    character.name ||
    character.displayName ||
    character.equipment?.name ||
    character.equipment?.characterName ||
    characterNameFromConfigId(character.characterConfigId || character.character_config_id)
  return {
    season: getSeasonNumber(character),
    character_id: character.id || character.character_id,
    config_id: character.characterConfigId || character.character_config_id,
    number: character.number ?? character.characterNumber ?? character.character_number,
    name,
    profession_type: professionType,
    attribute_type: normalizeAttribute(character.attributeType || character.attribute_type),
    level,
    exp,
    max_level: Number(character.maxLevel || character.max_level || 100),
    exp_to_next_level: expToNext,
    exp_progress: expToNext > 0 ? exp / expToNext : 0,
    star: Number(character.star || character.equipment?.star || 1),
    story: character.story,
    is_locked: Boolean(character.locked || character.is_locked),
    base_stats: character.base_stats,
    equipment_bonus: character.equipment_bonus,
    stats: character.stats || Object.fromEntries(Object.entries(estimateStats(level, professionType)).map(([key, value]) =>
      [key, Math.round(value * Number(character.starMultiplier || [1, 1.2, 1.45, 1.7, 2][Number(character.star || character.equipment?.star || 1) - 1] || 1))])) as OnlineLegacyCharacter['stats'],
    equipment: character.equipment || {},
    skills: character.skillSlots || character.skills || {},
    online_raw: character,
  }
}

const mapProgress = (progressRows: any[], dungeonId: string, sweepUnlockCount: number, dungeonType: string) => {
  const row = progressRows.find((item) => item.dungeonId === dungeonId || item.dungeon_id === dungeonId)
  const successfulAttempts = Number(row?.successfulAttempts ?? row?.successful_attempts ?? 0)
  const totalAttempts = Number(row?.totalAttempts ?? row?.total_attempts ?? 0)
  const bestDuration = Number(row?.bestDuration ?? row?.best_duration ?? row?.bestRecord?.duration ?? row?.best_record?.duration ?? 0)
  const flawlessCount = Number(row?.bestRecord?.flawlessCount ?? row?.best_record?.flawless_count ?? 0)
  const qualifyingCount = dungeonType === 'SINGLE' ? successfulAttempts
    : dungeonType === 'SQUAD' ? Number(row?.bestRecord?.soloClears || 0) : flawlessCount
  const sweepUnlocked = sweepUnlockCount > 0 && qualifyingCount >= sweepUnlockCount
  return {
    completion_count: successfulAttempts,
    flawless_count: flawlessCount,
    qualifying_count: qualifyingCount,
    total_attempts: totalAttempts,
    sweep_unlocked: sweepUnlocked,
    sweep_unlock_count: sweepUnlockCount,
    best_record: bestDuration > 0 ? { duration: bestDuration, rewards: row?.rewards } : {},
  }
}

export const mapOnlineDungeon = (dungeon: any, progressRows: any[] = [], characters: OnlineLegacyCharacter[] = []): OnlineLegacyDungeon => {
  const difficulty = dungeon.difficulty || 'normal'
  const attribute = normalizeAttribute(dungeon.attributeType || dungeon.attribute_type)
  const rewardConfig = dungeon.rewardConfig || dungeon.reward_config || {}
  const fullExp = Number(rewardConfig.fullExp || rewardConfig.base_exp || 0)
  const gold = Number(rewardConfig.gold || rewardConfig.base_gold || 0)
  const dungeonType = dungeon.dungeonType || dungeon.dungeon_type || 'SINGLE'
  const sweepUnlockCount = dungeonType === 'TEAM' ? 0 : dungeonType === 'SQUAD' ? 5 : 10
  const progress = mapProgress(progressRows, dungeon.dungeonId || dungeon.dungeon_id, sweepUnlockCount, dungeonType)
  const matchingCount = characters.filter((character) => normalizeAttribute(character.attribute_type) === attribute).length
  const readyCount = characters.filter((character) => normalizeAttribute(character.attribute_type) === attribute && character.level >= 1).length
  const mapped: OnlineLegacyDungeon = {
    season: getSeasonNumber(dungeon),
    dungeon_id: dungeon.dungeonId || dungeon.dungeon_id,
    name: dungeon.name,
    dungeon_type: dungeon.dungeonType || dungeon.dungeon_type || 'SINGLE',
    attribute_type: attribute,
    is_unlocked: true,
    description: `仅限${attributeNameMap[attribute] || attribute}系角色进入，持续 60 秒，每 3 秒刷新一波单体或群体小怪。`,
    duration: Number(dungeon.duration || 60),
    difficulty: difficultyNameMap[difficulty] || difficulty,
    difficulty_key: difficulty,
    difficulty_order: difficultyOrderMap[difficulty] || 1,
    monster_multiplier: difficultyOrderMap[difficulty] || 1,
    reward_multiplier: 1,
    recommended_level_bonus: difficulty === 'normal' ? 1 : difficulty === 'hard' ? 25 : 55,
    reward_config: {
      type: 'experience',
      base_exp: fullExp,
      base_gold: gold,
      spawn_start_time: Number(rewardConfig.spawnStartTime || 0),
      spawn_interval: Number(rewardConfig.spawnInterval || 3),
      spawn_wave_count: Number(rewardConfig.spawnWaveCount || 20),
      allowed_monster_types: rewardConfig.allowedMonsterTypes || ['SINGLE', 'GROUP_5'],
      character_exp_per_single_kill: Number(rewardConfig.characterExpPerSingleKill || 1),
      character_exp_per_five_group_kills: Number(rewardConfig.characterExpPerFiveGroupKills || 1),
    },
    reward_preview: {
      reward_type: 'experience',
      title: '经验结晶与金币',
      main: `满时长：经验结晶 ${fullExp}，金币 ${gold}`,
      details: ['15秒/30秒/45秒分别获得 15%/40%/65% 经验结晶，满 60 秒获得 100% 并发放金币。', '击杀单体小怪或 5 个群体小怪会给参战角色 1 点直接经验。'],
      thresholds: [
        { label: '15秒', amount: Math.floor(fullExp * 0.15) },
        { label: '30秒', amount: Math.floor(fullExp * 0.4) },
        { label: '45秒', amount: Math.floor(fullExp * 0.65) },
        { label: '60秒', amount: fullExp },
      ],
    },
    recommendation: {
      recommended_level: Number(dungeon.recommendedLevel ?? dungeon.recommended_level ?? (difficulty === 'normal' ? 1 : difficulty === 'hard' ? 25 : 55)),
      recommended_attribute: attribute,
      enemy_attribute: attribute,
      attribute_hint: `经验本要求同属性角色进入：${attributeNameMap[attribute] || attribute}系角色优先。`,
      party_size: 1,
      formation: [{ role: '任意同属性角色', count: 1 }],
      summary: '单人经验本用于获得通用角色经验结晶，并少量提升参战角色自身经验。',
      roster_status: {
        matching_attribute_count: matchingCount,
        recommended_level_ready_count: readyCount,
        max_level_count: characters.filter((character) => normalizeAttribute(character.attribute_type) === attribute && character.level >= 100).length,
        party_size: 1,
        ready: matchingCount > 0,
        hint: matchingCount > 0 ? `已有 ${matchingCount} 名同属性角色可挑战。` : `暂无${attributeNameMap[attribute] || attribute}系角色，请先去角色池抽取。`,
      },
    },
    progress,
    progress_summary: {
      completion_count: progress.completion_count,
      total_attempts: progress.total_attempts,
      best_time_text: progress.best_record.duration ? `${progress.best_record.duration.toFixed(1)}秒` : '暂无',
      best_reward_text: progress.completion_count > 0 ? `满额经验结晶 ${fullExp}` : '暂无记录',
      sweep_unlocked: progress.sweep_unlocked,
      sweep_text: dungeonType === 'TEAM' ? '不可扫荡' : progress.sweep_unlocked ? '已解锁' : `${dungeonType === 'SQUAD' ? '单人通关' : dungeonType === 'SINGLE' ? '通关' : '无阵亡通关'} ${progress.qualifying_count}/${sweepUnlockCount}`,
      sweep_unlock_count: sweepUnlockCount,
    },
    online_raw: dungeon,
  }
  if (mapped.dungeon_type !== 'SINGLE') {
    const team = mapped.dungeon_type === 'TEAM'
    const world = mapped.dungeon_type === 'SERVER_BOSS'
    const partySize = team || world ? 20 : 5
    const bossTime = Number(dungeon.timeline?.bossSpawnTime ?? 60)
    const enemies: Record<string, string> = { FIRE: 'WOOD', WOOD: 'WIND', WIND: 'FIRE',
      WATER: 'EARTH', EARTH: 'THUNDER', THUNDER: 'WATER', LIGHT: 'DARK', DARK: 'LIGHT' }
    if (team) {
      const qualified = characters.filter(c => c.level >= 100 && normalizeAttribute(c.attribute_type) === attribute)
      const distinct = new Set(qualified.map(c => c.profession_type).filter(role => role && role !== 'UNKNOWN')).size
      const squad = mapped.dungeon_id.replace(/_type_team_001.*$/, '_type_squad_001')
      const cleared = progressRows.some(row => [squad, `${squad}_hard`, `${squad}_nightmare`].includes(row.dungeonId)
        && Number(row.bestRecord?.soloClears || 0) > 0)
      mapped.is_unlocked = distinct >= 5 && cleared
      mapped.difficulty_unlock = distinct < 5 ? `同属性满级职业 ${distinct}/5` : cleared ? undefined : '须先单人通关对应属性五人本'
    }
    mapped.description = world ? `全服Boss挑战，限时${mapped.duration}秒。` : team
      ? '四名玩家各派五名角色，无小怪波次。0:00、1:00、2:00 各随机登场一组 Boss，可重复。击败全部三组立即通关；存活至 3:00 即通过。每击败一组，每人获得 1 份专属材料。'
      :
      `限时${mapped.duration}秒，前${bossTime}秒刷新小怪；第${bossTime}秒随机登场一套Boss组合。消灭全部敌人可提前通关，超时仍有敌人则挑战失败。`
    mapped.reward_config = { ...mapped.reward_config, type: 'boss',
      spawn_start_time: 0, spawn_interval: Number(dungeon.timeline?.trashInterval ?? 1),
      spawn_wave_count: Number(dungeon.timeline?.trashWaveCount ?? 0),
      character_exp_per_single_kill: 0, character_exp_per_five_group_kills: 0 }
    mapped.reward_preview = { reward_type: 'boss', title: '副本奖励',
      main: world ? '奖励按服务器结算结果发放'
        : team ? '每击败一组Boss，每名玩家获得1份角色专属道具制作材料'
          : '每击杀Boss获得1份套装制作材料，全灭Boss额外2份',
      details: world ? [mapped.description] : [
        team ? '5份专属材料制作1件角色专属道具。' : '2份同属性套装材料制作1件套装部件。',
        mapped.description,
      ], thresholds: [] }
    mapped.recommended_level_bonus = 0
    mapped.recommendation = { recommended_level: 100, recommended_attribute: attribute,
      enemy_attribute: enemies[attribute] || attribute,
      attribute_hint: `推荐${attributeNameMap[attribute]}系队伍，克制敌方${attributeNameMap[enemies[attribute]]}系。`,
      party_size: partySize,
      formation: [{ role: '坦克', count: team || world ? 4 : 1 },
        { role: '治疗', count: team || world ? 4 : 1 }, { role: '辅助', count: team || world ? 3 : 1 },
        { role: '输出', count: team || world ? 9 : 2 }],
      summary: world ? '挑战全服Boss并积累伤害。' : '合理配置坦克、治疗、辅助与输出，在时限内击败Boss组合。',
    }
    mapped.progress_summary = { ...mapped.progress_summary,
      best_reward_text: progress.completion_count ? '已有通关记录' : '暂无记录' }
  }
  return mapped
}

const pendingProfiles = new Map<string, Promise<any>>()
let profileRevision = 0
window.addEventListener('gamer:resources-changed', () => {
  profileRevision++
  pendingProfiles.clear()
})

export const loadOnlineProfile = async (legacyPlayer: LegacyPlayerRef | null | undefined) => {
  const session = await ensureOnlineSession(legacyPlayer)
  const key = `${session.player.id}:${session.accessToken}:${profileRevision}`
  let pending = pendingProfiles.get(key)
  if (!pending) {
    pending = onlineApi.get(`/players/${session.player.id}/profile`).then(response => {
      if (response.data?.success === false) {
        throw new Error(response.data?.message || '角色数据加载失败')
      }
      return {
        session,
        player: response.data?.player || session.player,
        characters: (response.data?.characters || []).map(mapOnlineCharacter),
        inventory: response.data?.inventory || [],
        mails: response.data?.mails || [],
      }
    })
    pendingProfiles.set(key, pending)
  }
  try {
    return await pending
  } finally {
    if (pendingProfiles.get(key) === pending) pendingProfiles.delete(key)
  }
}

export const loadOnlineDungeons = async (legacyPlayer: LegacyPlayerRef | null | undefined) => {
  const session = await ensureOnlineSession(legacyPlayer)
  const [profile, dungeonResponse, progressResponse] = await Promise.all([
    loadOnlineProfile(legacyPlayer),
    onlineApi.get('/dungeons'),
    onlineApi.get(`/battle-settlement/${session.player.id}/progress`),
  ])
  if (dungeonResponse.data?.success === false) {
    throw new Error(dungeonResponse.data?.message || '副本数据加载失败')
  }
  if (progressResponse.data?.success === false) {
    throw new Error(progressResponse.data?.message || '副本进度加载失败')
  }
  const rawDungeons = dungeonResponse.data?.dungeons || []
  return {
    ...profile,
    dungeons: rawDungeons.map((dungeon: any) => mapOnlineDungeon(dungeon, progressResponse.data || [], profile.characters)),
  }
}

export const getOnlineModeError = (error: unknown, fallback: string) => getApiErrorMessage(error, fallback)

export { createIdempotencyKey, isFormalOnlineMode, onlineApi, ensureOnlineSession }
