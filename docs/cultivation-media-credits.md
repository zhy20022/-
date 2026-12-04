# 东方玄幻场景与界面音效来源

| 游戏内用途 | 文件 | 原素材 |
| --- | --- | --- |
| 登录页 | `immortal-gate.webp` | Immortal Gate (`07_immortal_gate.jpg`) |
| 主城 | `floating-isles.webp` | Floating Isles (`09_floating_isles.jpg`) |
| 副本页 | `sword-tomb.webp` | Sword Tomb (`08_sword_tomb.jpg`) |
| 副本卡片 | `dungeons/01.webp` 至 `dungeons/24.webp` | 同一素材包的完整场景组，按八种属性和副本类型分配 |
| 江无尘、默渊、寒澈基础立绘 | `portraits/char_00{1,2,3}_*.webp` | 工程同级 `1水/`、`图/寒澈/` 下的男女原画 |
| 普通按钮 / 开始挑战 | `ui-brush.mp3` / `ui-brush-long.mp3` | [Paintbrush Hairbrush - Soft brush](https://freesound.org/people/Vrymaa/sounds/753283/) by Vrymaa |
| 背景音乐 | `lotus-pond-loop.m4a` | BiteMe Games 的 [Chinese Game Music](https://bitemegames.itch.io/chinese-game-music) 中的 `Lotus Pond - Loop.wav` |

场景来自 willYEE 在 itch.io 发布的 [Xuanhuan Mood Art](https://willyee.itch.io/xuanhuan-mood-art)，原包注明为 AI 生成。游戏版增强了饱和度并转成 WebP。按钮音效截取柔软的刷毛摩擦声，并做了淡入淡出。背景音乐使用原素材的循环版并降低了响度。

第三方素材的原发布页或素材包均标注 [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/)。

新增角色基础立绘以 `data/content/characters.json` 中的角色配置 ID 命名，为 `web/src/assets/portraits/<角色配置 ID>.webp`。角色卡和详情共用该索引，已选的专属立绘优先显示。
