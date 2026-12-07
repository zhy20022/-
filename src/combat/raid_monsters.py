"""State transitions for the twenty-character raid encounters."""

from itertools import permutations
from ..enemies import raid_catalog as catalog


class RaidMonsters:
    def initialize_raid(self, entry):
        units = entry["units"]
        entry.update(raid_tick=0, turn=0, milestone=0, next_id=0, marks=set())
        rule = entry["definition"]["rule"]
        if rule in {"thunder_swap", "light_swap"}:
            entry["turn"] = self.rng.randrange(2)
            self.raid_activate(entry, [entry["turn"]])
        elif rule == "seasons":
            self.raid_activate(entry, [0])
        elif rule == "earth_council":
            entry["rotation_stats"] = ["attack", "magic_attack", "defense", "magic_defense"]
            self.raid_rotate(entry)
        elif rule == "self_decay":
            units[0].authored_invulnerable = True
            entry["starting_hp"] = units[0].max_health

    def raid_activate(self, entry, active, clear=False):
        from .authored_monsters import states
        for i, unit in enumerate(entry["units"]):
            inactive = i not in active
            if clear and inactive:
                self.raid_cleanse(unit, 999)
            unit.mechanic_inactive = inactive
            unit.boss_mechanic["active"] = not inactive and unit.is_alive()

    def raid_trait(self, unit, key, stats, value):
        from .authored_monsters import states
        unit.cast_effects = [e for e in states(unit) if e.get("key") != key]
        if value:
            states(unit).append(dict(kind="stat", key=key, name=key, source_skill=key,
                                     stats=stats.split(), value=value, permanent=True))

    def raid_rotate(self, entry):
        for unit, name in zip(entry["units"], entry["rotation_stats"]):
            self.raid_trait(unit, "移山换位", name, .1)

    def raid_cleanse(self, target, count):
        from .authored_monsters import states
        from .status_system import StatusType
        choices = [e for e in states(target) if self.negative(e) and not e.get("unique_mark")]
        legacy = [e for e in target.status_manager.status_effects
                  if e.status_type in {StatusType.DEBUFF, StatusType.DOT}]
        n = 0
        for item in self.rng.sample(choices + legacy, min(count, len(choices) + len(legacy))):
            if isinstance(item, dict):
                target.cast_effects.remove(item)
            else:
                target.status_manager.remove_status(item.status_id)
            n += 1
        return n

    def raid_spawn(self, entry, source, definition, hp, *, copy_buffs=False, boss=True):
        from ..enemies.enemy import Enemy
        from .authored_monsters import states
        char = source.character
        entry["next_id"] += 1
        group_id = getattr(source, "boss_group_id", entry["units"][0].character.character_id)
        unit = Enemy(f"{group_id}_add_{entry['next_id']}", definition["name"],
                     char.attribute.attribute_type, char.level, max(1, round(hp)), char.attack,
                     char.defense, char.magic_attack, char.magic_defense).battle_unit
        unit.raid_enrage_level = getattr(source, "raid_enrage_level", 0)
        unit.spawn_category = "boss" if boss else "summon"
        unit.boss_group_id = group_id
        unit.boss_mechanic = dict(name=entry["definition"]["name"], active=True)
        unit.mechanic_inactive = False
        self.battle.add_enemy_unit(unit)
        self.attach(unit, definition, 1)
        unit.authored_group = entry
        if copy_buffs:
            unit.cast_effects = [dict(item) for item in states(source)
                                 if item["kind"] == "stat" and not self.negative(item)]
        entry["units"].append(unit)
        self.battle._log(f"【召唤】{unit.character.name}登场", "boss_mechanic")
        return unit

    def raid_retire(self, unit):
        unit.authored_retired = True
        unit.current_health = 0
        unit._sync_legacy_health_fields()

    def raid_after_damage(self, unit):
        entry = unit.authored_group
        rule = entry["definition"]["rule"]
        ratio = unit.get_total_health_percentage()
        units = entry["units"]
        if rule == "rebirth" and ratio <= 0 and not entry["fused"]:
            entry["fused"] = True
            unit.current_health = max(1, round(unit.max_health * .15))
            unit.authored_phase = 2
            unit.boss_mechanic["phase"] = 3
            self.battle._log("【涅槃】南明离雀恢复15%生命", "boss_mechanic")
        elif rule == "fusion" and not entry["fused"] and ratio < .2:
            entry["fused"] = True
            merged = self.raid_spawn(entry, unit, catalog.WATER_FUSION, sum(u.max_health for u in units) * .2)
            merged.boss_mechanic["phase"] = 2
            for original in units[:2]:
                self.raid_retire(original)
            self.battle._log("【双蛟合璧】澜渊进入第二阶段", "boss_mechanic")
        elif rule == "split" and not entry["fused"] and ratio <= .1:
            entry["fused"] = True
            for fraction in (.01, .02, .03, .04):
                clone = self.raid_spawn(entry, unit, catalog.THUNDER_CLONE, unit.max_health * fraction)
                clone.boss_mechanic["phase"] = 2
            self.raid_retire(unit)
        elif rule == "thunder_swap":
            thresholds = (.8, .6, .4, .2, .1)
            while entry["milestone"] < len(thresholds) and ratio <= thresholds[entry["milestone"]]:
                self.cast(units[entry["turn"]], catalog.THUNDER_SWAP, triggered=True)
                entry["milestone"] += 1
                entry["turn"] ^= 1
                self.raid_activate(entry, [entry["turn"]])
        elif rule in {"wind_add", "wood_pillar"} and unit is units[0]:
            step, limit = (10, 9) if rule == "wind_add" else (12, 8)
            while entry["milestone"] < limit and ratio <= (100 - step * (entry["milestone"] + 1)) / 100:
                entry["milestone"] += 1
                definition = self.rng.choice(catalog.WIND_ADDS) if rule == "wind_add" else catalog.WOOD_PILLAR
                self.raid_spawn(entry, unit, definition, unit.max_health * .05, boss=False)
                if rule == "wood_pillar":
                    self.battle._log("【苍龙七宿】巨柱护持断木龙蛟", "boss_mechanic")
        self.raid_refresh(entry)

    def raid_refresh(self, entry):
        from .authored_monsters import states
        units = entry["units"]
        alive = [u for u in units if u.is_alive()]
        rule = entry["definition"]["rule"]
        if rule == "balance":
            for u in units:
                u.authored_invulnerable = False
            if len(alive) == 2:
                low, high = sorted(alive, key=lambda u: u.get_total_health_percentage())
                low.authored_invulnerable = high.get_total_health_percentage() - low.get_total_health_percentage() > .2 + 1e-9
        elif rule in {"rage_survivor", "heal_survivor", "fire_survivor"} and len(alive) == 1 and not entry["strengthened"]:
            entry["strengthened"] = True
            survivor = alive[0]
            if rule == "rage_survivor":
                self.raid_trait(survivor, "龙之逆鳞", "attack magic_attack defense magic_defense", .5)
                self.battle._log("【龙之逆鳞】幸存者暴走", "boss_mechanic")
            elif rule == "heal_survivor":
                entry["heals_left"] = 5
            else:
                self.cast(survivor, catalog.s("地火同源", catalog.shield(.3)), triggered=True)
        elif rule == "light_swap" and alive and units[entry["turn"]].is_dead():
            entry["turn"] ^= 1
            entry["swap_casts"] = 0
            self.raid_activate(entry, [entry["turn"]])
        if rule == "fire_survivor" and entry["strengthened"] and alive:
            survivor = alive[0]
            shield = any(e.get("name") == "地火同源" and e["kind"] == "shield" for e in states(survivor))
            self.raid_trait(survivor, "地火同源", "attack" if shield else "defense", .3)
        if rule == "fire_council":
            common = any(u.is_alive() for u in units[4:])
            ministers = any(u.is_alive() for u in units[1:4])
            for index, unit in enumerate(units[:4]):
                self.raid_trait(unit, "三昧护持", "defense magic_defense",
                                (.1 if common else 0) + (.2 if index == 0 and ministers else 0))
        if rule == "wood_pillar":
            self.raid_trait(units[0], "苍龙七宿", "defense magic_defense", .5 if any(u.is_alive() for u in units[1:]) else 0)

    def raid_step(self, entry):
        self.raid_refresh(entry)
        tick = int(self.battle.current_time - entry["started"] + 1e-8)
        if tick <= entry["raid_tick"]:
            return
        entry["raid_tick"] = tick
        rule, units = entry["definition"]["rule"], entry["units"]
        active = [u for u in units if u.is_alive() and not u.mechanic_inactive and self.battle.current_time >= u.authored_next_cast]
        if not active:
            return
        if rule == "earth_council":
            caster = self.rng.choice(active)
            choice = self.rng.randrange(3)
            if choice == 0:
                old = entry["rotation_stats"]
                rotations = [row for row in self._raid_permutations if all(old[i] != row[i] for i in range(4))]
                entry["rotation_stats"] = self.rng.choice(rotations)
                self.raid_rotate(entry)
                self.cast(caster, catalog.s("移山换位"))
            elif choice == 1:
                self.cast(caster, catalog.s("四极镇杀", catalog.p("all", .3 * len(active))))
            else:
                self.cast(caster, catalog.s("镇岳之印", catalog.stat("attack magic_attack", -.2, "four")))
            return
        if rule == "council":
            active = [self.rng.choice(active)]
        if rule == "wood_marks":
            active = [self.rng.choice(active)]
        for unit in active:
            if not unit.is_alive():
                continue
            self.observe_phase(unit)
            options = unit.authored_monster["phases"][unit.authored_phase]
            if not options:
                continue
            self.cast(unit, self.rng.choice(options))
            if rule == "self_decay":
                unit.current_health = max(0, unit.current_health - entry["starting_hp"] * .015 * 1.2 ** getattr(unit, "raid_enrage_level", 0))
                if unit.get_total_health_percentage() <= .115 + 1e-9:
                    unit.current_health = 0
                unit._sync_legacy_health_fields()
                if unit.is_dead():
                    self.battle._on_enemy_killed(unit)
            elif rule == "heal_survivor" and entry.get("heals_left", 0):
                self.cast(unit, catalog.s("风源共鸣", catalog.heal(.1)), triggered=True)
                entry["heals_left"] -= 1
            elif rule == "thunder_add" and unit in units[:2] and self.rng.random() < .2:
                source = next(u for u in units[:2] if u.is_alive())
                self.raid_spawn(entry, source, catalog.THUNDER_DEMON, units[0].max_health * .02, copy_buffs=True, boss=False)
            elif rule == "wood_marks":
                entry["marks"].add(unit.character.name)
                if len(entry["marks"]) == 2:
                    self.cast(unit, catalog.WOOD_ECLIPSE, triggered=True)
                    entry["marks"].clear()
            elif rule == "light_swap":
                entry["swap_casts"] = entry.get("swap_casts", 0) + 1
                if entry["swap_casts"] == 5 and all(u.is_alive() for u in units):
                    self.cast(unit, catalog.LIGHT_SWAP, triggered=True)
                    entry["swap_casts"] = 0
                    entry["turn"] ^= 1
                    self.raid_activate(entry, [entry["turn"]])
        if rule == "seasons" and tick % 2 == 0:
            entry["turn"] = (entry["turn"] + 1) % 5
            self.raid_activate(entry, [entry["turn"]] if entry["turn"] < 4 else range(4), clear=True)

    _raid_permutations = tuple(permutations(("attack", "magic_attack", "defense", "magic_defense")))

    def enrage_raid(self, level):
        from .authored_monsters import states
        for unit in self.battle.enemy_units:
            if not unit.is_alive():
                continue
            for name in ("hp", "attack", "magic_attack", "defense", "magic_defense"):
                setattr(unit.character, name, getattr(unit.character, name) * 1.2)
            pool = getattr(unit, "authored_pool", None)
            if pool:
                if getattr(pool, "raid_enrage_level", 0) < level:
                    pool.maximum *= 1.2
                    pool.current *= 1.2
                    pool.raid_enrage_level = level
                    pool.sync()
            else:
                unit.max_health *= 1.2
                unit.current_health *= 1.2
                unit._sync_legacy_health_fields()
            for effect in states(unit):
                if effect["kind"] == "shield":
                    effect["amount"] *= 1.2
            unit.raid_enrage_level = level
