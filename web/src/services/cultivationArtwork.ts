import { getElementTheme } from './elementTheme'

const scenes = import.meta.glob('../assets/dungeons/*.webp', { eager: true, import: 'default' }) as Record<string, string>
const portraits = import.meta.glob('../assets/portraits/*.webp', { eager: true, import: 'default' }) as Record<string, string>

// Each row is an attribute's exploration, party, then raid scene.
const dungeonScenes: Record<string, [string, string, string]> = {
  WATER: ['11', '14', '10'],
  EARTH: ['06', '08', '19'],
  THUNDER: ['24', '15', '02'],
  WIND: ['09', '01', '03'],
  FIRE: ['13', '20', '16'],
  WOOD: ['21', '22', '18'],
  LIGHT: ['07', '17', '04'],
  DARK: ['12', '23', '05'],
}

export function getDungeonArtwork(attribute: string, type: string) {
  const row = dungeonScenes[getElementTheme(attribute).key]
  const slot = type === 'SINGLE' ? 0 : type === 'SQUAD' ? 1 : 2
  return scenes[`../assets/dungeons/${row?.[slot] ?? '07'}.webp`]
}

export function getCharacterPortraits(character: { config_id?: string; characterConfigId?: string; name?: string }) {
  const id = character.config_id || character.characterConfigId || ''
  const prefix = `../assets/portraits/${id}`
  return [portraits[`${prefix}.webp`], portraits[`${prefix}-alt.webp`]].filter(Boolean)
}
