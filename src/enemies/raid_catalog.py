"""Twenty-character dungeon encounters. Damage coefficients use the existing tuning."""


def e(kind, target="self", value=0, **options):
    return dict(kind=kind, target=target, value=value, **options)


def p(target="single", value=1):
    return e("damage", target, value, school="physical")


def m(target="single", value=1):
    return e("damage", target, value, school="magical")


def stat(names, value, target="self", **options):
    return e("stat", target, value, stats=names.split(), **options)


def shield(value, target="self", **options):
    return e("shield", target, value, **options)


def heal(value, target="self"):
    return e("heal", target, value)


def s(name, *effects, **options):
    return dict(name=name, effects=effects, **options)


def mob(name, *skills, hp=1, attack=1, defense=1):
    return dict(name=name, phases=[list(skills)], hp=hp, attack=attack, defense=defense)


def phase(name, thresholds, *skills, rule=None):
    return dict(name=name, thresholds=thresholds, phases=[list(row) for row in skills], raid=True, rule=rule)


def group(name, rule, *members, mode="independent"):
    return dict(name=name, rule=rule, members=list(members), mode=mode, raid=True)


WATER_FUSION = mob("澜渊", s("寒天冰雨", p("all", .4), m("all", .45), stat("magic_attack", .02)))
THUNDER_CLONE = mob("雷暴分身", s("万雷归宗", m("all", .225), stat("magic_attack", .02)))
THUNDER_DEMON = mob("心魔雷兽", s("心魔乱神", p("all", .4)))
WIND_ADDS = (
    mob("黑风", s("蚀甲黑风", stat("magic_defense", -.1, "all"), stat("defense magic_defense", .02, "leader"))),
    mob("妖风", s("惑心妖风", stat("magic_attack", -.1, "all"), stat("magic_attack", .02, "leader"))),
)
WOOD_PILLAR = mob("陨木巨柱")
THUNDER_SWAP = s("雷极天刑", p("all", .6), stat("attack", .01, "allies"), stat("magic_attack", .02, "allies"))
WOOD_ECLIPSE = s("日月同辉", m("all", 1.2))
LIGHT_SWAP = s("昼夜交替", p("all", .6), stat("defense", -.1, "all"), stat("magic_defense", .02))


TEAM = {
    "WATER": [
        phase("九首洪蛇", (.4, .1),
              [s("九浊水炮", p(value=1.3), e("random_attack_down", "single", -.3))],
              [s("冰火双涡", p("all", .65))],
              [s("灭世浊流", p("all", .85), stat("magic_defense", .05))]),
        group("玄冥双蛟", "fusion",
              mob("寒渊", s("霜寒锁链", m(value=.9), stat("defense", -.3, "single"), tank=True)),
              mob("沧澜", s("水幕天华", shield(.016, "allies", casts=2), stat("defense", .05, "allies"), stat("magic_attack", -.1, "all")))),
        group("三渊洪鳌", "council",
              mob("令符洪鳌", s("共负令符", stat("defense magic_defense", .05, "allies"))),
              mob("旋涡洪鳌", s("玄水旋涡", m("all", .5), stat("magic_defense", -.1, "all"))),
              mob("镇封洪鳌", s("水德镇封", stat("attack magic_attack", -.3, "single"))), mode="shared"),
    ],
    "EARTH": [
        phase("地岳盘蛇", (.4,),
              [s("落石天降", p(value=1.5)), s("地刺突袭", p("all", .65), stat("defense", -.1, "all"))],
              [s("地龙翻身", p("all", .85), stat("defense", .04))]),
        group("负天吞火", "rage_survivor",
              mob("负天", s("碑文镇封", m(), stat("magic_attack", -.3, "single")), hp=2, attack=.65),
              mob("吞火", s("地火喷涌", m("all", .5), stat("magic_defense", -.1, "all")), attack=1.35)),
        group("四方妖兽", "earth_council",
              *(mob(name) for name in ("物攻妖兽", "法攻妖兽", "物防妖兽", "法防妖兽"))),
    ],
    "THUNDER": [
        phase("紫霄雷犀", (),
              [s("雷云压顶", stat("magic_defense", -.2, "five")), s("雷鞭横扫", m("all", .7))], rule="split"),
        group("雷吼与电芒", "thunder_swap",
              mob("雷吼", s("天刑引雷", m(), stat("magic_attack", -.3, "single"))),
              mob("电芒", s("电光一闪", p(value=1.5))), mode="shared"),
        group("三霄雷劫", "thunder_add",
              mob("天罡雷兽", s("破甲雷槌", p(), stat("defense", -.3, "single"))),
              mob("地煞雷兽", s("灭法雷池", stat("attack", .02, "allies"), stat("magic_defense", .04, "allies")))),
    ],
    "WIND": [
        phase("垂天巨鹏", (.7, .35),
              [s("九万里风", p("all", .65), stat("defense", -.1, "all"))],
              [s("扶摇直上", p("all", .65), shield(.02))],
              [s("虚风噬体", m("all", .85), shield(.02), stat("magic_attack", .02))]),
        group("风袋兽与风轮兽", "heal_survivor",
              mob("风袋兽", s("风压禁制", stat("attack", -.1, "all"))),
              mob("风轮兽", s("风轮切割", p("all", .6)))),
        group("三昧神风", "wind_add", mob("罡风", s("裂体罡风", m("all", .7)))),
    ],
    "FIRE": [
        phase("南明离雀", (.3,),
              [s("南明火柱", m(value=1.3), stat("element_in_FIRE", .3, "single"), stat("magic_defense", -.3, "single"))],
              [s("火羽千针", m("all", .7))],
              [s("火凤旋涡", m("all", .85), stat("defense magic_defense", .02))], rule="rebirth"),
        group("赤焰牯与熔岩犼", "fire_survivor",
              mob("赤焰牯", s("熔岩喷涌", p("all", .6))),
              mob("熔岩犼", s("烈焰印记", p(), stat("magic_defense", -.3, "single")))),
        group("三昧火灵", "fire_council",
              mob("君火", s("心火燎原", e("fire_shield"), stat("defense", -.1, "all")), hp=.75**2),
              *(mob(f"臣火·{i}", s("肾火灼甲", m(), stat("magic_defense", -.15, "single")), hp=.75) for i in range(1, 4)),
              *(mob(f"民火·{i}", s("气火焚天", p("all", .15))) for i in range(1, 7))),
    ],
    "WOOD": [
        phase("断木龙蛟", (),
              [s("木叶风暴", p(value=1.3), stat("defense", -.3, "single")),
               s("青龙吐息", m("all", .65), stat("magic_defense", -.1, "all"))], rule="wood_pillar"),
        group("扶桑与若木", "wood_marks",
              mob("扶桑", s("日曜光环", e("dispel", "single", 999), stat("magic_attack", .02, "allies"))),
              mob("若木", s("月华霜冻", m(), heal(.01), stat("magic_defense", -.3, "single")))),
        group("四季灵木", "seasons",
              mob("春木妖", s("万物复苏", heal(.004, "all_monsters"), stat("defense", .02, "all_monsters"))),
              mob("夏木妖", s("藤蔓狂暴", p("all", .4), stat("defense", -.1, "all"))),
              mob("秋木妖", s("落叶斩", p(value=1.4), stat("magic_attack", -.3, "single"))),
              mob("冬木妖", s("枯木藏冬", shield(.03, "all_monsters"))), mode="shared"),
    ],
    "LIGHT": [
        phase("十日余烬", (.6, .2),
              [s("灼光柱", m("all", .65), stat("magic_defense", -.1, "all"))],
              [s("光速俯冲", m(value=1.8))],
              [s("大日印", m("all", .85), stat("magic_attack defense", .02))]),
        group("阳乌与阴蟾", "light_swap",
              mob("阳乌", s("纯阳真火", p(), e("raid_cleanse", "allies", .01))),
              mob("阴蟾", s("太阴寒光", p("all", .6), stat("attack", -.1, "all")))),
        group("三光星兽", "council",
              mob("日曜", s("灼热AOE", m("all", .6))),
              mob("月华", s("清辉治愈", heal(.02, "allies"), stat("magic_defense", .02, "allies"))),
              mob("辰明", s("星轨狙击", p(value=1.5), stat("magic_defense", -.3, "single")))),
    ],
    "DARK": [
        phase("浑沌无相", (.7, .35),
              [s("无相之躯", stat("defense", .02, "all_monsters"))],
              [s("七窍流血", m("all", .7), stat("defense", .02, "all_monsters"))],
              [s("吞噬黑暗", m("all", .85), stat("magic_defense", -.1, "all"),
                 stat("magic_attack", .04), stat("defense", .02, "all_monsters"))], rule="self_decay"),
        group("影魍与石魍", "balance",
              mob("影魍", s("暗缚", p(), stat("defense", -.3, "single")), hp=1, defense=1.3),
              mob("石魍", s("地刺穿", p("five", .35), e("lifesteal", value=.5)), hp=2, defense=.7)),
        group("三尸邪神", "parallel",
              mob("上尸", s("扰神咒", p("all", .25), stat("magic_attack", -.1, "all")), defense=1.1),
              mob("中尸", s("噬气诀", m("all", .4), stat("defense", -.1, "all")), defense=1.1),
              mob("下尸", s("腐体毒", p("all", .4), stat("magic_defense", -.1, "all")), defense=1.1)),
    ],
}
