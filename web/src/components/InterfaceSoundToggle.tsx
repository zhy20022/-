import { Music2, Volume2, VolumeX } from 'lucide-react'
import './InterfaceSoundToggle.css'

export default function InterfaceSoundToggle({ soundEnabled, musicEnabled, toggleSound, toggleMusic }: {
  soundEnabled: boolean
  musicEnabled: boolean
  toggleSound: () => void
  toggleMusic: () => void
}) {
  const Icon = soundEnabled ? Volume2 : VolumeX

  return (
    <div className="interface-audio-controls">
      <button type="button" className="interface-sound-toggle" title={soundEnabled ? '关闭音效' : '开启音效'}
        aria-label="界面音效" aria-pressed={soundEnabled} data-ui-sound="off" onClick={toggleSound}>
        <Icon size={19} aria-hidden="true" />
      </button>
      <button type="button" className="interface-sound-toggle" title={musicEnabled ? '关闭背景音乐' : '开启背景音乐'}
        aria-label="背景音乐" aria-pressed={musicEnabled} data-ui-sound="off" data-background-music onClick={toggleMusic}>
        <Music2 size={19} aria-hidden="true" />
      </button>
    </div>
  )
}
