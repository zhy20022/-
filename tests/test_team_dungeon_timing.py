"""Production schedule, wave-boundary lifecycle and encounter budget regressions."""
import contextlib
import unittest
from unittest.mock import patch

from scripts.nest_battle_worker import character_from_snapshot, DiscardOutput
from scripts.audit_team_dungeon_balance import roster
from src.attributes.attribute import AttributeType
from src.combat.battle import Battle, BattleState
from src.dungeons.dungeon import Dungeon, DungeonDifficulty, DungeonType
from src.dungeons.dungeon_battle import DungeonBattleFlow, DungeonBattleState
from src.dungeons.dungeon_database import DungeonDatabase
from src.dungeons.dungeon_monster import MonsterSpawner
from src.dungeons.team_balance import team_config
from src.enemies.authored_catalog import encounters
from src.enemies.enemy_factory import EnemyFactory


class TeamDungeonTimingTests(unittest.TestCase):
    def test_dungeon_schedules(self):
        db = DungeonDatabase()
        for dungeon in db.get_all_dungeons(include_difficulties=True):
            if dungeon.dungeon_type not in (DungeonType.SQUAD, DungeonType.TEAM):
                continue
            with self.subTest(dungeon=dungeon.dungeon_id):
                spawner = MonsterSpawner(dungeon)
                self.assertEqual(dungeon.duration, team_config(dungeon.dungeon_type)['duration'])
                if dungeon.dungeon_type == DungeonType.TEAM:
                    self.assertEqual(spawner.spawn_times, [])
                    self.assertEqual(spawner.boss_spawn_times, [0, 60, 120])
                    self.assertEqual(dungeon.difficulty, DungeonDifficulty.NORMAL)
                    continue
                self.assertEqual(spawner.spawn_times, list(range(60)))
                self.assertEqual(spawner.boss_spawn_times, [60])
                self.assertLess(60, dungeon.duration)
                spawns = spawner.get_monster_spawns(60, 59.75)
                self.assertEqual([s['type'] for s in spawns], ['boss'])
                self.assertEqual(spawner.get_monster_spawns(dungeon.duration, 60), [])

    def test_boss_budget_is_not_changed_by_spawn_time_and_scales_with_difficulty(self):
        for kind in (DungeonType.SQUAD, DungeonType.TEAM):
            dungeon = Dungeon('test', 'test', AttributeType.WIND, kind)
            early = EnemyFactory.create_boss(dungeon, 'SINGLE', 60)
            late = EnemyFactory.create_boss(dungeon, 'SINGLE', 195)
            self.assertEqual(early.base_hp, late.base_hp)
            self.assertEqual(early.level, 100)
            dungeon.difficulty = DungeonDifficulty.HARD
            hard = EnemyFactory.create_boss(dungeon, 'SINGLE', 60)
            self.assertEqual(hard.base_hp, int(early.base_hp * 1.6))

    def flow(self, kind=DungeonType.SQUAD):
        dungeon = Dungeon('test', 'test', AttributeType.WIND, kind, duration=team_config(kind)['duration'])
        flow = DungeonBattleFlow(dungeon, [character_from_snapshot(roster('WIND', 5)[0])])
        flow._calculate_rewards = lambda: None
        with contextlib.redirect_stdout(DiscardOutput()):
            flow._start_actual_battle()
        return flow

    def test_wave_gap_does_not_finalize_character_effects(self):
        flow = self.flow()
        for enemy in flow.battle.enemy_units:
            enemy.current_health = 0
        with contextlib.redirect_stdout(DiscardOutput()):
            flow.update(.25)
        self.assertEqual(flow.battle.state, BattleState.IN_PROGRESS)
        self.assertFalse(getattr(flow.battle, '_effects_finalized', False))

    def test_last_spawn_boundary_is_not_a_transient_victory(self):
        flow = self.flow()
        for enemy in flow.battle.enemy_units:
            enemy.current_health = 0
        flow.current_time = flow.battle.current_time = 59.75
        flow.last_spawn_check_time = 59.75
        with contextlib.redirect_stdout(DiscardOutput()):
            flow.update(.25)
        self.assertTrue(any(getattr(e, 'spawn_category', '') == 'boss' for e in flow.battle.enemy_units))
        self.assertFalse(getattr(flow.battle, '_effects_finalized', False))
        self.assertEqual(flow.battle.state, BattleState.IN_PROGRESS)

    def test_every_authored_encounter_has_one_shared_health_budget(self):
        for kind in (DungeonType.SQUAD, DungeonType.TEAM):
            for attribute in AttributeType:
                for definition in encounters(kind.name, attribute.name):
                    dungeon = Dungeon('test', 'test', attribute, kind)
                    flow = DungeonBattleFlow(dungeon, [])
                    flow.battle = Battle([], [])
                    tuning = team_config(kind)['encounterMultipliers'].get(definition['name'], {})
                    expected = team_config(kind)['bossStats']['base_hp'] * tuning.get('health', 1)
                    with patch('src.enemies.authored_catalog.encounters', return_value=[definition]), contextlib.redirect_stdout(DiscardOutput()):
                        flow._spawn_authored_boss()
                    pool = flow.battle.monster_runtime.groups[0].get('pool')
                    budget = pool.maximum if pool else sum(u.max_health for u in flow.battle.enemy_units)
                    self.assertAlmostEqual(budget, expected, delta=4)

    def test_timeout_fails_with_enemy_and_allows_early_clear(self):
        for alive in (True, False):
            flow = self.flow()
            flow.monster_spawner.spawn_times = []
            flow.monster_spawner.boss_spawn_times = []
            if not alive:
                for enemy in flow.battle.enemy_units:
                    enemy.current_health = 0
            with contextlib.redirect_stdout(DiscardOutput()):
                if alive:
                    flow.current_time = flow.dungeon.duration
                    flow._on_timeout()
                else:
                    flow.update(.25)
            self.assertEqual(flow.is_successful, not alive)
            self.assertEqual(flow.state, DungeonBattleState.REWARD)
            self.assertTrue(getattr(flow.battle, '_effects_finalized', False))

    def test_raid_can_repeat_the_same_boss_and_counts_each_group_once(self):
        definition = encounters("TEAM", "LIGHT")[2]
        dungeon = Dungeon("raid", "raid", AttributeType.LIGHT, DungeonType.TEAM, duration=180)
        player = character_from_snapshot(roster("LIGHT", 5)[0])
        player.hp = 10**9
        flow = DungeonBattleFlow(dungeon, [player])
        with patch("src.enemies.authored_catalog.encounters", return_value=[definition]), contextlib.redirect_stdout(DiscardOutput()):
            flow._start_actual_battle()
            flow.battle.player_units[0].skill_manager.get_next_skill = lambda *_: None
            flow.update(120)
            groups = flow.battle.monster_runtime.groups
            self.assertEqual([group["started"] for group in groups], [0, 60, 120])
            self.assertEqual([group["definition"]["name"] for group in groups], ["三尸邪神"] * 3)
            self.assertEqual(flow.bosses_spawned, 3)
            for unit in groups[0]["units"]:
                unit.take_damage(unit.max_health, 0, is_true=True)
                flow.battle._on_enemy_killed(unit)
            self.assertEqual(flow.bosses_killed, 1)
            survivor = groups[1]["units"][0]
            max_hp = survivor.max_health
            flow.update(60)
        self.assertTrue(flow.passed)
        self.assertFalse(flow.is_successful)
        self.assertEqual(flow.duration, 180)
        self.assertAlmostEqual(survivor.max_health, max_hp * 1.2**5)
        self.assertEqual(flow.rewards.rewards["material_count"], 1)

    def test_raid_settles_early_only_after_all_three_groups_are_defeated(self):
        definition = encounters("TEAM", "LIGHT")[2]
        dungeon = Dungeon("raid", "raid", AttributeType.LIGHT, DungeonType.TEAM, duration=180)
        player = character_from_snapshot(roster("LIGHT", 5)[0])
        player.hp = 10**9
        flow = DungeonBattleFlow(dungeon, [player])
        with patch("src.enemies.authored_catalog.encounters", return_value=[definition]), contextlib.redirect_stdout(DiscardOutput()):
            flow._start_actual_battle()
            flow.battle.player_units[0].skill_manager.get_next_skill = lambda *_: None
            for index, scheduled in enumerate((0, 60, 120)):
                flow.update(scheduled - flow.current_time)
                self.assertEqual(flow.bosses_spawned, index + 1)
                for unit in flow.battle.monster_runtime.groups[index]["units"]:
                    unit.take_damage(unit.max_health, 0, is_true=True)
                    flow.battle._on_enemy_killed(unit)
                flow.update(.25)
                if index < 2:
                    self.assertEqual(flow.state, DungeonBattleState.IN_BATTLE)
                    self.assertIsNone(flow.rewards)
        self.assertEqual(flow.state, DungeonBattleState.REWARD)
        self.assertTrue(flow.is_successful)
        self.assertTrue(flow.passed)
        self.assertEqual(flow.duration, 120.25)
        self.assertEqual(flow.rewards.rewards["material_count"], 3)

    def test_raid_rebirth_split_and_decay_do_not_count_as_early_kills(self):
        def encounter(attribute, index):
            definition = encounters("TEAM", attribute.name)[index]
            dungeon = Dungeon("raid", "raid", attribute, DungeonType.TEAM, duration=180)
            flow = DungeonBattleFlow(dungeon, [])
            flow.battle = Battle([], [])
            flow.battle.set_enemy_killed_callback(flow._on_enemy_killed)
            with patch("src.enemies.authored_catalog.encounters", return_value=[definition]):
                flow._spawn_authored_boss()
            return flow

        with contextlib.redirect_stdout(DiscardOutput()):
            phoenix = encounter(AttributeType.WIND, 0)
            unit = phoenix.battle.enemy_units[0]
            unit.take_damage(unit.max_health, 0, is_true=True)
            self.assertEqual(unit.authored_phase, 2)
            self.assertAlmostEqual(unit.current_health / unit.max_health, .15)
            self.assertEqual(phoenix.bosses_killed, 0)
            unit.take_damage(unit.max_health, 0, is_true=True)
            phoenix.battle._on_enemy_killed(unit)
            self.assertEqual(phoenix.bosses_killed, 1)

            rhino = encounter(AttributeType.EARTH, 0)
            unit = rhino.battle.enemy_units[0]
            unit.take_damage(unit.max_health, 0, is_true=True)
            clones = [u for u in rhino.battle.enemy_units if u.is_alive()]
            self.assertEqual([round(u.max_health / unit.max_health, 2) for u in clones], [.01, .02, .03, .04])
            for i, clone in enumerate(clones):
                clone.take_damage(clone.max_health, 0, is_true=True)
                rhino.battle._on_enemy_killed(clone)
                self.assertEqual(rhino.bosses_killed, int(i == 3))

            chaos = encounter(AttributeType.LIGHT, 0)
            unit = chaos.battle.enemy_units[0]
            self.assertEqual(unit.take_damage(unit.max_health, 0, is_true=True), 0)
            for tick in range(1, 60):
                chaos.battle.current_time = tick
                chaos.battle.monster_runtime.step(unit)
            self.assertEqual(chaos.bosses_killed, 1)


if __name__ == '__main__':
    unittest.main()
