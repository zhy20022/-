import { useEffect, useRef, useState, type MouseEvent } from 'react'
import brushUrl from '../assets/cultivation/ui-brush.mp3'
import longBrushUrl from '../assets/cultivation/ui-brush-long.mp3'
import musicUrl from '../assets/cultivation/lotus-pond-loop.m4a?url'

const preferenceKey = 'gamer.interfaceSound'
const musicKey = 'gamer.backgroundMusic'

function readPreference(key: string) {
  try {
    return window.localStorage.getItem(key) !== 'off'
  } catch {
    return true
  }
}

function savePreference(key: string, enabled: boolean) {
  try {
    window.localStorage.setItem(key, enabled ? 'on' : 'off')
  } catch {
    // Playback still works without browser storage.
  }
}

export function useInterfaceSound() {
  const [soundEnabled, setSoundEnabled] = useState(() => readPreference(preferenceKey))
  const [musicEnabled, setMusicEnabled] = useState(() => readPreference(musicKey))
  const sounds = useRef<{ short: HTMLAudioElement; long: HTMLAudioElement } | null>(null)
  const lastBrush = useRef<HTMLAudioElement | null>(null)
  const music = useRef<HTMLAudioElement | null>(null)

  useEffect(() => {
    if (!soundEnabled) return
    const short = new Audio(brushUrl)
    const long = new Audio(longBrushUrl)
    sounds.current = { short, long }
    return () => {
      short.pause()
      long.pause()
      sounds.current = null
      lastBrush.current = null
    }
  }, [soundEnabled])

  useEffect(() => () => { music.current?.pause() }, [])

  function playMusic() {
    if (!music.current) {
      const track = new Audio(musicUrl)
      track.loop = true
      music.current = track
    }
    if (music.current.paused) void music.current.play().catch(() => {})
  }

  function toggleSound() {
    setSoundEnabled(!soundEnabled)
    savePreference(preferenceKey, !soundEnabled)
  }

  function toggleMusic() {
    setMusicEnabled(!musicEnabled)
    savePreference(musicKey, !musicEnabled)
    if (musicEnabled) music.current?.pause()
    else playMusic()
  }

  function onInterfaceClick(event: MouseEvent<HTMLElement>) {
    if (event.defaultPrevented || !(event.target instanceof Element)) return
    const target = event.target
    if (musicEnabled && !target.closest('[data-background-music]')) playMusic()
    const control = target.closest('button, a[href], input[type="button"], input[type="submit"], [role="button"], [role="tab"]')
    if (!control || control.closest(':disabled, [aria-disabled="true"], [data-ui-sound="off"]')) return
    if (!soundEnabled || (lastBrush.current && !lastBrush.current.paused)) return
    const audio = control.getAttribute('data-ui-sound') === 'long' ? sounds.current?.long : sounds.current?.short
    if (!audio) return

    audio.currentTime = 0
    lastBrush.current = audio
    void audio.play().catch(() => {})
  }

  return { soundEnabled, musicEnabled, toggleSound, toggleMusic, onInterfaceClick }
}
