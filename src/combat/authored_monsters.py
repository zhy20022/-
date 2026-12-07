"""Runtime for explicitly authored monster skills; no text interpretation."""

from copy import deepcopy
import random
from .raid_monsters import RaidMonsters


def states(unit):
    if not hasattr(unit, "cast_effects"):
        unit.cast_effects = []
    return unit.cast_effects


def modifiers(unit):
    result = unit.status_manager.get_stat_modifiers() if unit.status_manager else {}
    result = dict(result)
    totals = {}
    raid_buffs, raid_debuffs = {}, {}
    for item in states(unit):
        if item['kind'] == 'damage_conversion' and item.get('school') == 'magical':
            result['damage_to_magical'] = 1
        if item['kind'] == 'magical_crit_immunity':
            result['crit_immune_magical'] = 1
        if item["kind"] not in {"stat", "mark"} or not item.get('stats'):
            continue
        if item.get("bound_shield") and not any(s["kind"] == "shield" and s["source_skill"] == item["source_skill"] for s in states(unit)):
            continue
        for name in item.get("stats", []):
            if item.get("raid_stat"):
                bucket = raid_debuffs if item.get("raid_debuff") else raid_buffs
                if bucket is raid_debuffs:
                    bucket[name] = max(bucket.get(name, 0), abs(item["value"]))
                else:
                    bucket[name] = min(1, bucket.get(name, 0) + item["value"])
            else:
                totals[name] = totals.get(name, 0) + item["value"]
    for name in raid_buffs.keys() | raid_debuffs.keys():
        value = raid_debuffs.get(name, 0)
        sign = 1 if name.startswith("element_in_") else -1
        totals[name] = totals.get(name, 0) + raid_buffs.get(name, 0) + sign * value
    for name, value in totals.items():
        # Debuffs cannot make a stat negative. Buffs add, never compound.
        fractional = (name in {'healing_received', 'crit_rate', 'crit_damage', 'ignore_defense',
                              'physical_reduction', 'magical_reduction', 'damage_reduction',
                              'damage_out', 'damage_in', 'crit_immune_physical', 'crit_immune_magical'}
                      or name.startswith(('element_out_', 'element_in_', 'element_resist_')))
        base = 1 if fractional else getattr(unit.character, name, 0)
        result[name] = result.get(name, 0) + base * max(-.9, value)
    return result


def healing_multiplier(unit):
    return max(.1, 1 + modifiers(unit).get("healing_received", 0))


def absorb_damage(unit, amount):
    if getattr(unit, "authored_invulnerable", False) or getattr(unit, "mechanic_inactive", False):
        return 0
    shields = [s for s in states(unit) if s["kind"] == "shield" and s["amount"] > 0]
    total = sum(s["amount"] for s in shields)
    share = .5 if getattr(unit, 'shield_mode', 'priority') == 'split' else 1
    absorbed = min(total, amount * share)
    broken = []
    if total:
        for item in shields:
            item.setdefault('initial_amount', item['amount'])
            item["amount"] *= max(0, 1 - absorbed / total)
            if item['amount'] <= 1e-6:
                broken.append(item)
        unit.cast_effects = [s for s in states(unit) if s["kind"] != "shield" or s["amount"] > 1e-6]
    from ..skills.characters.registry import hook
    for item in broken:
        hook('on_shield_break', unit, item)
    return max(0, amount - absorbed)


class HealthPool:
    """Synchronize damage AND healing immediately, including lethal AOE hits."""

    def __init__(self, units):
        self.units = units
        self.maximum = sum(u.max_health for u in units)
        self.current = self.maximum
        for unit in units:
            unit.authored_pool = self
        self.sync()

    def sync(self):
        for unit in self.units:
            unit.max_health = self.maximum
            unit.current_health = self.current
            unit._sync_legacy_health_fields()

    def change(self, amount):
        self.current = max(0, min(self.maximum, self.current + amount))
        self.sync()


def begin_cast(caster):
    # Snapshot the caster's effects on every recipient, before any new application.
    battle = getattr(caster, '_battle', None)
    roster = getattr(battle, 'player_units', []) + getattr(battle, 'enemy_units', [])
    caster_id = caster.character.character_id
    before = []
    for target in [caster] + [unit for unit in roster if unit is not caster]:
        effects = []
        for item in states(target):
            owner = item.get('owner')
            if owner is not None:
                owned = owner is caster
            elif 'owner_id' in item:
                owned = item['owner_id'] == caster_id
            else:
                owned = target is caster
            if owned:
                effects.append(item)
        if effects:
            before.append((target, effects))
    return before


def end_cast(battle, caster, before):
    from ..skills.characters.registry import hook, sync_max_health

    for target, effects in before:
        for item in effects:
            if not target.is_alive() or not any(s is item for s in states(target)):
                continue
            if item["kind"] == "dot":
                owner = item.get("owner")
                dealt = target.take_damage(0, item["amount"], is_attack=False, source=owner)
                battle._log(f"{target.character.name}：{item['name']}结算 {dealt} 伤害", "dot")
                if item.get("drain") and owner and owner.is_alive():
                    owner.heal(dealt, 0)
            elif item["kind"] == "hot":
                if not item.get('bound_shield') or any(s['kind'] == 'shield' and s.get('source_skill') == item.get('source_skill') for s in states(target)):
                    target.heal(int(item.get('amount', target.max_health * item.get('value', 0))), 0)
                    battle._log(f"{target.character.name}：{item['name']}结算治疗", "heal")
        hook('after_effect_cast', battle, caster, target, effects)

    caster_effects = []
    for target, effects in before:
        if target is caster:
            caster_effects = effects
        expired = set()
        for item in effects:
            if item.get("remaining") is not None and any(s is item for s in states(target)):
                item["remaining"] -= 1
                if item["remaining"] <= 0:
                    expired.add(id(item))
        if expired:
            target.cast_effects = [s for s in states(target) if id(s) not in expired]
            if target is not caster:
                sync_max_health(target)
        if target is not caster and target.is_dead() and not target.is_player:
            battle._on_enemy_killed(target)
    if caster.is_dead() and not caster.is_player:
        battle._on_enemy_killed(caster)
    caster.cast_count = getattr(caster, 'cast_count', 0) + 1
    hook('after_cast', battle, caster, caster_effects)
    sync_max_health(caster)


class MonsterRuntime(RaidMonsters):
    def __init__(self, battle, rng=None):
        self.battle = battle
        self.rng = rng or random.Random()
        self.groups = []

    def attach(self, unit, definition, interval):
        unit.authored_monster = deepcopy(definition)
        unit.character.name = definition["name"]
        unit.spawn_name = definition["name"]
        unit.authored_phase = 0
        unit.authored_cursor = 0
        unit.authored_interval = interval
        unit.authored_next_cast = self.battle.current_time + interval
        unit.authored_used = set()
        unit.authored_runtime = self

    def add_group(self, units, definition):
        units = list(units)
        entry = dict(definition=definition, units=units, fused=False, strengthened=False,
                     next_common=self.battle.current_time + definition["interval"] * 3,
                     common_count=0, rotation=0, started=self.battle.current_time)
        if definition.get("mode") == "shared":
            entry["pool"] = HealthPool(units)
        for index, unit in enumerate(units):
            unit.authored_group = entry
            unit.mechanic_inactive = definition.get("mode") == "sequential" and index > 0
            if definition.get("raid") and not getattr(unit, "boss_mechanic", None):
                unit.boss_mechanic = dict(name=definition["name"], active=True)
        self.groups.append(entry)
        if definition.get("raid"):
            self.initialize_raid(entry)
            self.raid_refresh(entry)
        self.refresh_groups()

    def refresh_groups(self):
        for entry in self.groups:
            config, units = entry["definition"], entry["units"]
            if config.get("raid"):
                continue
            alive = [u for u in units if u.is_alive()]
            if config.get("mode") == "sequential":
                for unit in units:
                    inactive = unit.is_alive() and unit is not (alive[0] if alive else None)
                    if getattr(unit, "mechanic_inactive", False) and not inactive and unit.is_alive():
                        unit.authored_next_cast = self.battle.current_time + unit.authored_interval
                        self.battle._log(f"【轮流主导】{unit.character.name}激活", "boss_mechanic")
                    unit.mechanic_inactive = inactive
                    if getattr(unit, "boss_mechanic", None):
                        unit.boss_mechanic["active"] = not inactive and unit.is_alive()
            if config.get("balance_guard"):
                for unit in units:
                    unit.authored_invulnerable = False
                if len(alive) == 2:
                    low, high = sorted(alive, key=lambda u: u.get_total_health_percentage())
                    low.authored_invulnerable = high.get_total_health_percentage() - low.get_total_health_percentage() > .2 + 1e-9
            if config.get("fusion") and not entry["fused"] and alive and alive[0].get_total_health_percentage() < .3:
                entry["fused"] = True
                unit = alive[0]
                merged = [s for member in config["members"] for phase in member["phases"] for s in phase]
                unit.authored_monster = dict(name="玄冥合璧", phases=[deepcopy(merged)])
                unit.character.name = unit.spawn_name = "玄冥合璧"
                unit.authored_cursor = unit.authored_phase = 0
                unit.cast_effects = [s for s in states(unit) if not self.negative(s)]
                pool = entry["pool"]
                for retired in units[1:]:
                    if retired in self.battle.enemy_units:
                        self.battle.enemy_units.remove(retired)
                    retired.authored_pool = None
                    retired.current_health = 0
                    retired._sync_legacy_health_fields()
                    retired.authored_retired = True
                entry["units"] = pool.units = [unit]
                unit.heal(int(unit.max_health * .2), 0)
                self.cast(unit, dict(name="双蛟合璧", effects=[dict(kind="stat", target="self", value=.25, stats=["attack", "magic_attack"], permanent=True)]), triggered=True)
                self.battle._log("【双蛟合璧】融合为一个单位，净化并恢复20%生命", "boss_mechanic")
            if config.get("survivor") and len(alive) == 1 and len(units) > 1 and not entry["strengthened"]:
                entry["strengthened"] = True
                unit = alive[0]
                mode = config["survivor"]
                if mode in {"heal75", "fire"}:
                    unit.heal(int(unit.max_health * (.75 if mode == "heal75" else .25)), 0)
                if mode != "heal75":
                    names = ["attack", "magic_attack", "defense", "magic_defense"] if mode == "all_stats" else ["attack"]
                    self.cast(unit, dict(name="同伴遗志", effects=[dict(kind="stat", target="self", value=.3, stats=names, permanent=True)]), triggered=True)
                self.battle._log(f"【同伴倒下】{unit.character.name}触发一次继承效果", "boss_mechanic")
            if config.get("rotate"):
                rotation = int((self.battle.current_time - entry["started"]) // config["rotate"])
                names = ["attack", "magic_attack", "defense", "magic_defense"]
                for index, unit in enumerate(units):
                    unit.cast_effects = [s for s in states(unit) if s.get("key") != "rotation"]
                    states(unit).append(dict(kind="stat", key="rotation", source_skill="rotation", name="移山换位", stats=[names[(index + rotation) % 4]], value=.3, permanent=True, remaining=None))
                if rotation != entry["rotation"]:
                    self.battle._log("【移山换位】四方增益按固定顺序轮换", "boss_mechanic")
                entry["rotation"] = rotation

    def update(self):
        self.refresh_groups()
        for entry in self.groups:
            config = entry["definition"]
            alive = [u for u in entry["units"] if u.is_alive() and not u.mechanic_inactive]
            if config.get("common") and alive and self.battle.current_time >= entry["next_common"]:
                entry["next_common"] = self.battle.current_time + config["interval"] * 3
                self.cast(alive[0], config["common"])
                alive[0].authored_next_cast = self.battle.current_time + config["interval"]
                entry["common_count"] += 1

    def observe_phase(self, unit):
        config = unit.authored_monster
        ratio = unit.get_total_health_percentage()
        thresholds = [.5] if len(config["phases"]) == 2 else [.7, .35] if len(config["phases"]) == 3 else []
        if "thresholds" in config:
            phase = max(unit.authored_phase, sum(ratio <= threshold for threshold in config["thresholds"]))
        else:
            phase = max(unit.authored_phase, sum(ratio < threshold for threshold in thresholds))
        if phase != unit.authored_phase:
            unit.authored_phase, unit.authored_cursor = phase, 0
            if getattr(unit, "boss_mechanic", None):
                unit.boss_mechanic["phase"] = phase + 1
            self.battle._log(f"【阶段切换】{unit.character.name}进入第{phase + 1}阶段", "boss_mechanic")
    def step(self, unit):
        entry = getattr(unit, "authored_group", None)
        if entry and entry["definition"].get("raid"):
            self.raid_step(entry)
            return
        self.refresh_groups()
        if not unit.is_alive() or getattr(unit, "mechanic_inactive", False) or getattr(unit, "authored_retired", False):
            return
        self.observe_phase(unit)
        config = unit.authored_monster
        ratio = unit.get_total_health_percentage()
        skills = config["phases"][unit.authored_phase]
        if not skills or self.battle.current_time < unit.authored_next_cast:
            return
        skill = skills[unit.authored_cursor % len(skills)]
        unit.authored_cursor += 1
        unit.authored_next_cast = self.battle.current_time + skill.get("recovery", unit.authored_interval)
        # Failed conditional slots advance without freezing the cycle or ticking effects.
        if skill.get("below") is not None and ratio >= skill["below"]:
            return
        if skill.get("once") and skill["name"] in unit.authored_used:
            return
        self.cast(unit, skill)
        unit.authored_used.add(skill["name"])

    @staticmethod
    def negative(item):
        return item["kind"] == "dot" or (item["kind"] == "stat" and (item["value"] < 0 or item.get("raid_debuff")))

    def targets(self, caster, target, primary):
        players = [u for u in self.battle.player_units if u.is_alive()]
        entry = getattr(caster, "authored_group", None)
        raid = entry and entry["definition"].get("raid")
        allies = entry["units"] if entry else self.battle.enemy_units
        allies = [u for u in allies if u.is_alive() and (raid or not getattr(u, "mechanic_inactive", False))]
        if target == "self":
            return [caster]
        if target == "allies":
            return allies
        if target == "all_monsters":
            return [u for u in self.battle.enemy_units if u.is_alive() and (raid or not getattr(u, "mechanic_inactive", False))]
        if target == "leader":
            return [allies[0]] if allies and allies[0] is entry["units"][0] else []
        if target == "all":
            return players
        if target in {"four", "five"}:
            return self.rng.sample(players, min(len(players), 4 if target == "four" else 5))
        if target == "random":
            return [self.rng.choice(players)] if players else []
        return [primary] if primary and primary.is_alive() else []

    def cast(self, caster, skill, triggered=False):
        before = begin_cast(caster)
        players = [u for u in self.battle.player_units if u.is_alive()]
        entry = getattr(caster, "authored_group", {})
        raid = entry.get("definition", {}).get("raid")
        if raid and players:
            if skill.get("tank"):
                from ..classes.profession import ProfessionType
                tanks = [u for u in players if u.character.profession.profession_type in
                         {ProfessionType.PHYSICAL_TANK, ProfessionType.MAGIC_TANK}]
                players = tanks or players
            primary = self.rng.choice(players)
        else:
            primary = max(players, key=lambda u: u.current_health) if players else None
        self.battle._log(f"【怪物技能】{caster.character.name}：{skill['name']}", "boss_skill", {"caster_id": caster.character.character_id, "skill_name": skill["name"]})
        components = list(enumerate(skill["effects"]))
        if raid:
            order = {"damage": 0, "hp_damage": 0, "heal": 1, "shield": 1, "lifesteal": 1, "fire_shield": 1}
            components.sort(key=lambda item: order.get(item[1]["kind"], 2))
        dealt = 0
        for index, component in components:
            if component["kind"] == "lifesteal":
                caster.heal(dealt * component["value"], 0)
                continue
            if component["kind"] == "fire_shield":
                minions = [u for u in entry["units"][4:] if u.is_alive()]
                ministers = [u for u in entry["units"][1:4] if u.is_alive()]
                if minions or ministers:
                    target = self.rng.choice(minions or ministers)
                    self.apply(caster, target, skill, index, dict(
                        kind="shield", value=caster.max_health * (.02 if minions else .01) / target.max_health))
                continue
            hits = int(component.get("hits", 1))
            for _ in range(hits):
                targets = self.targets(caster, component.get("target", "single"), primary)
                if component.get("target") == "random" and targets:
                    primary = targets[0]
                seen_pools = set()
                for target in targets:
                    pool = getattr(target, "authored_pool", None)
                    # An all-allies heal addresses a shared HP pool once, not per portrait.
                    if pool and component["kind"] == "heal":
                        if id(pool) in seen_pools:
                            continue
                        seen_pools.add(id(pool))
                    dealt += self.apply(caster, target, skill, index, component) or 0
        if not triggered:
            end_cast(self.battle, caster, before)
        for unit in list(self.battle.enemy_units):
            if unit.is_dead():
                self.battle._on_enemy_killed(unit)

    def apply(self, caster, target, skill, index, original):
        item = deepcopy(original)
        kind, value = item["kind"], item.get("value", 0)
        if kind in {"damage", "hp_damage"}:
            components = None
            if kind == "hp_damage":
                amount = target.max_health * value
                physical = False
            else:
                physical = item.get("school", "physical" if caster.character.attack >= caster.character.magic_attack else "magical") == "physical"
                if item.get("school") == "mixed":
                    result = self.battle.damage_calculator.calculate_dual_damage(
                        caster.character, target.character, .5, .5, value,
                        modifiers(caster), modifiers(target),
                    )
                    amount = result["total_damage"]
                    components = [result['physical_damage'], result['magical_damage']]
                else:
                    result = self.battle.damage_calculator.calculate_damage(
                        caster.character, target.character, 0, is_physical=physical,
                        skill_multiplier=value, attacker_modifiers=modifiers(caster), defender_modifiers=modifiers(target),
                    )
                    amount = result["final_damage"]
                if target.character.attribute.attribute_type.name == "DARK":
                    amount *= item.get("versus_dark", 1)
                    if components is not None:
                        components = [part * item.get('versus_dark', 1) for part in components]
            amount = max(0, int(amount))
            if components is None:
                components = [amount if physical else 0, 0 if physical else amount]
            dealt = target.take_damage(*components, source=caster)
            self.battle._log(f"{target.character.name}受到{dealt}伤害", "damage", {
                "caster_id": caster.character.character_id, "target_id": target.character.character_id,
                "amount": dealt, "raw_amount": amount, "skill_name": skill["name"], "source": "authored_monster",
            })
            return dealt
        elif kind == "heal":
            before = target.current_health
            target.heal(int(target.max_health * value), 0)
            self.battle._log(f"{target.character.name}恢复{int(target.current_health - before)}生命", "heal", {"target_id": target.character.character_id, "amount": target.current_health - before})
        elif kind == "health_cost":
            # Cost is not damage and cannot be paid from a shield or kill the caster.
            cost = min(max(0, target.current_health - 1), int(target.max_health * value))
            pool = getattr(target, "authored_pool", None)
            if pool:
                pool.change(-cost)
            else:
                target.current_health -= cost
                target._sync_legacy_health_fields()
        elif kind == "corpse_heal":
            consumed = getattr(caster, "authored_corpses", set())
            dead = {u.character.character_id for u in self.battle.player_units if u.is_dead()} - consumed
            caster.authored_corpses = consumed | dead
            target.heal(int(target.max_health * value * len(dead)), 0)
        elif kind == "raid_cleanse":
            if not self.raid_cleanse(target, 1):
                target.heal(target.max_health * value, 0)
        elif kind in {"cleanse", "dispel", "steal"}:
            count = 0
            for current in list(states(target)):
                eligible = self.negative(current) if kind == "cleanse" else not self.negative(current)
                if eligible and not current.get("permanent") and not current.get("unique_mark") and count < value:
                    target.cast_effects.remove(current)
                    count += 1
            if target.status_manager:
                # Legacy status integration uses the public remove API and preserves marks.
                from .status_system import StatusType
                for current in list(target.status_manager.status_effects):
                    negative = current.status_type in {StatusType.DEBUFF, StatusType.DOT}
                    eligible = negative if kind == "cleanse" else current.status_type in {StatusType.BUFF, StatusType.HOT}
                    if eligible and count < value:
                        target.status_manager.remove_status(current.status_id)
                        count += 1
            if kind == "steal" and count:
                self.apply(caster, caster, skill, index + 100, dict(kind="shield", value=.08 * count, casts=2))
        elif kind == "visual":
            self.battle._log(f"【表现】{item.get('label', skill['name'])}", "skill_effect", {"visual_only": True})
        else:
            if kind not in {"stat", "shield", "dot", "hot", "absorb_fire", "random_attack_down", "alternating_defense_down"}:
                raise ValueError(f"Unsupported monster effect: {kind}")
            if kind == "random_attack_down":
                item.update(kind="stat", stats=[self.rng.choice(["attack", "magic_attack"])])
            elif kind == "alternating_defense_down":
                turn = getattr(caster, "authored_group", {}).get("common_count", 0)
                item.update(kind="stat", stats=["defense" if turn % 2 == 0 else "magic_defense"])
            key = f"{caster.character.character_id}:{skill['name']}:{index}"
            source_skill = f"{caster.character.character_id}:{skill['name']}"
            item.update(key=key, source_skill=source_skill, name=skill["name"], remaining=None if item.get("permanent") or item.get("bound_shield") else item.get("casts"), owner=caster)
            if item.get("scaling") == "missing_health":
                item["value"] *= 1 - caster.get_total_health_percentage()
            if kind in {"stat", "random_attack_down"} and getattr(caster, "authored_group", {}).get("definition", {}).get("raid"):
                item["raid_stat"] = True
                item["raid_debuff"] = target.is_player
                for name in item["stats"]:
                    stat_key = f"{key}:{name}"
                    current = next((s for s in states(target) if s.get("key") == stat_key), None)
                    if target.is_player:
                        if current:
                            target.cast_effects.remove(current)
                        states(target).append(dict(item, key=stat_key, stats=[name], remaining=2))
                    elif current:
                        current["value"] = min(1, current["value"] + item["value"])
                    else:
                        states(target).append(dict(item, key=stat_key, stats=[name], remaining=None))
                return
            if kind == "shield":
                target.cast_effects = [s for s in states(target) if s.get("key") != key]
                item["amount"] = target.max_health * value
            if item.get("bound_shield"):
                target.cast_effects = [s for s in states(target) if s.get("key") != key]
            if kind == "dot":
                result = self.battle.damage_calculator.calculate_dual_damage(
                    caster.character, target.character, .5, .5, value,
                    modifiers(caster), modifiers(target),
                )
                item["amount"] = result["total_damage"]
            cap = item.get("cap", 999999)
            for _ in range(item.get("stacks", 1)):
                if sum(s.get("key") == key for s in states(target)) < cap:
                    states(target).append(dict(item))

    def on_death(self, unit):
        definition = getattr(unit, "authored_monster", {})
        if definition.get("death_skill") and not getattr(unit, "authored_death_cast", False):
            unit.authored_death_cast = True
            self.cast(unit, definition["death_skill"], triggered=True)


def serialize_effects(unit):
    return [{key: value for key, value in item.items() if key != "owner"} for item in states(unit)]
