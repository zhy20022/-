import { getProfessionLabel } from '../services/professionLabels'
﻿import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import axios from 'axios'
import { io, Socket } from 'socket.io-client'
import { getSocketUrl } from '../config'
import { useAuthStore } from '../stores/authStore'
import { createIdempotencyKey, getOnlineModeError, isFormalOnlineMode, loadOnlineProfile, mapOnlineDungeon, onlineApi } from '../services/onlineGameAdapter'
import type { OnlineLegacyCharacter, OnlineLegacyDungeon } from '../services/onlineGameAdapter'
import './MultiplayerRoomPage.css'
import ElementBadge from '../components/ElementBadge'
import { elementThemeStyle } from '../services/elementTheme'
import { connectRoom } from '../services/realtimeSocket'
import { reduceRoomSnapshot } from '../services/roomRealtimeState'

interface Dungeon {
  dungeon_id: string
  name: string
  dungeon_type: string
  attribute_type: string
  difficulty?: string
  difficulty_key?: string
  is_unlocked: boolean
  recommendation?: {
    recommended_level: number
    summary: string
  }
}

interface Character {
  character_id: string
  name: string
  level: number
  attribute_type: string
  profession_type: string
}

type TeamRole = 'tank' | 'healer' | 'support' | 'dps'

interface RoomMember {
  player_id: string
  username: string
  character_ids: string[]
  selected_characters?: Partial<Character>[]
  is_ready: boolean
  connection_status?: string
  reconnect_remaining_seconds?: number | null
}

interface MultiplayerRoom {
  room_id: string
  dungeon_id: string
  dungeon_type: string
  leader_id: string
  capacity: number
  max_characters_per_member: number
  status: string
  battle_id?: string | null
  members: RoomMember[]
}

interface RoomChatMessage {
  message_id: string
  room_id: string
  player_id: string
  username: string
  message: string
  created_at: string
}

interface RoomInvitation {
  invitation_id: string
  room_id: string
  inviter_id: string
  invitee_id: string
  invitee_username: string
  inviter_username?: string
  status: string
  is_available?: boolean
  dungeon?: {
    dungeon_id: string
    name: string
    dungeon_type: string
    attribute_type: string
    difficulty: string
  } | null
  room?: MultiplayerRoom | null
  created_at: string
}

const normalizeDungeonType = (type: string) => {
  if (type === 'SQUAD' || type.includes('5')) return 'SQUAD'
  if (type === 'TEAM' || type.includes('20')) return 'TEAM'
  if (type === 'SERVER_BOSS' || type.toLowerCase().includes('boss')) return 'SERVER_BOSS'
  return 'SINGLE'
}

const TEAM_ROLE_IDEAL: Record<TeamRole, { min: number; max: number; label: string }> = {
  tank: { min: 3, max: 4, label: 'Tank' },
  healer: { min: 3, max: 5, label: 'Healer' },
  support: { min: 2, max: 4, label: 'Support' },
  dps: { min: 9, max: 12, label: 'DPS' }
}

const classifyTeamRole = (professionType?: string): TeamRole => {
  const text = String(professionType || '').toLowerCase()
  if (text.includes('support') || text.includes('aux') || text.includes('\u8f85\u52a9')) return 'support'
  if (text.includes('healer') || text.includes('heal') || text.includes('\u6cbb\u7597')) return 'healer'
  if (text.includes('tank') || text.includes('\u5766\u514b')) return 'tank'
  if (text.includes('dps') || text.includes('\u8f93\u51fa')) return 'dps'
  return 'dps'
}

const getTeamRewardTier = (score: number) => {
  if (score >= 90) return 'S'
  if (score >= 78) return 'A'
  if (score >= 62) return 'B'
  return 'C'
}

const LegacyMultiplayerRoomPage: React.FC = () => {
  const navigate = useNavigate()
  const location = useLocation()
  const { player } = useAuthStore()
  const initialDungeonId = (location.state as { dungeon_id?: string } | null)?.dungeon_id
  const [dungeons, setDungeons] = useState<Dungeon[]>([])
  const [characters, setCharacters] = useState<Character[]>([])
  const [rooms, setRooms] = useState<MultiplayerRoom[]>([])
  const [selectedDungeonId, setSelectedDungeonId] = useState(initialDungeonId || '')
  const [selectedCharacterIds, setSelectedCharacterIds] = useState<string[]>([])
  const [currentRoomId, setCurrentRoomId] = useState<string | null>(() => window.localStorage.getItem('gamer_current_room_id'))
  const [message, setMessage] = useState('')
  const [chatMessages, setChatMessages] = useState<RoomChatMessage[]>([])
  const [chatDraft, setChatDraft] = useState('')
  const [inviteName, setInviteName] = useState('')
  const [invitations, setInvitations] = useState<RoomInvitation[]>([])
  const [loading, setLoading] = useState(true)
  const socketRef = useRef<Socket | null>(null)
  const watchedRoomRef = useRef<string | null>(null)

  const multiplayerDungeons = useMemo(
    () => dungeons.filter((dungeon) => normalizeDungeonType(dungeon.dungeon_type) !== 'SINGLE'),
    [dungeons]
  )
  const selectedDungeon = multiplayerDungeons.find((dungeon) => dungeon.dungeon_id === selectedDungeonId)
  const currentRoom = rooms.find((room) => room.room_id === currentRoomId) || null
  const currentMember = currentRoom?.members.find((member) => member.player_id === player?.player_id) || null
  const isLeader = !!currentRoom && currentRoom.leader_id === player?.player_id
  const activeDungeonType = normalizeDungeonType(currentRoom?.dungeon_type || selectedDungeon?.dungeon_type || '')
  const selectedCharacterTotal = currentRoom?.members.reduce((total, member) => total + member.character_ids.length, 0) || 0
  const requiredCharacterTotal = activeDungeonType === 'TEAM' || activeDungeonType === 'SERVER_BOSS' ? 20 : currentRoom?.capacity || 5
  const requiredPlayerTotal = activeDungeonType === 'TEAM' ? currentRoom?.capacity || 4 : activeDungeonType === 'SERVER_BOSS' ? 1 : currentRoom?.capacity || 5
  const roomReadyBasic = !!currentRoom && isLeader && currentRoom.status === 'waiting' && currentRoom.members.length > 0 && currentRoom.members.every((member) => member.is_ready && member.character_ids.length > 0)
  const teamReady = activeDungeonType === 'TEAM'
    ? !!currentRoom && currentRoom.members.length >= (currentRoom.capacity || 4) && selectedCharacterTotal >= 20
    : true
  const serverBossReady = activeDungeonType === 'SERVER_BOSS'
    ? !!currentRoom && currentRoom.members.length === 1 && selectedCharacterTotal >= 20
    : true
  const canStart = roomReadyBasic && teamReady && serverBossReady
  const selectedDungeonType = normalizeDungeonType(selectedDungeon?.dungeon_type || '')
  const maxPick = currentRoom?.max_characters_per_member || (selectedDungeonType === 'SERVER_BOSS' ? 20 : selectedDungeonType === 'TEAM' ? 5 : 1)
  const teamCompositionHint = useMemo(() => {
    if (!currentRoom || activeDungeonType !== 'TEAM') return null
    const selectedById = new Map(characters.map((character) => [character.character_id, character]))
    const pickedCharacters = currentRoom.members.flatMap((member) => {
      if (member.player_id === player?.player_id && selectedCharacterIds.length > 0) {
        return selectedCharacterIds.map((characterId) => selectedById.get(characterId) || {
          character_id: characterId,
          name: characterId
        })
      }
      if (member.selected_characters && member.selected_characters.length > 0) {
        return member.selected_characters
      }
      return member.character_ids.map((characterId) => selectedById.get(characterId) || {
        character_id: characterId,
        name: characterId
      })
    })
    const counts: Record<TeamRole, number> = { tank: 0, healer: 0, support: 0, dps: 0 }
    pickedCharacters.forEach((character) => {
      counts[classifyTeamRole(character.profession_type)] += 1
    })
    let score = 100
    const gaps = (Object.keys(TEAM_ROLE_IDEAL) as TeamRole[]).map((role) => {
      const target = TEAM_ROLE_IDEAL[role]
      const value = counts[role]
      const missing = Math.max(0, target.min - value)
      const excess = Math.max(0, value - target.max)
      if (missing > 0) score -= missing * 12
      if (excess > 0) score -= excess * 6
      return {
        role,
        label: target.label,
        value,
        min: target.min,
        max: target.max,
        missing,
        excess,
        status: missing > 0 ? 'missing' : excess > 0 ? 'excess' : 'ok'
      }
    })
    const missingCharacters = Math.max(0, 20 - pickedCharacters.length)
    if (missingCharacters > 0) score -= missingCharacters * 8
    score = Math.max(0, Math.min(100, score))
    const missingPlayers = Math.max(0, (currentRoom.capacity || 4) - currentRoom.members.length)
    const readyMembers = currentRoom.members.filter((member) => member.is_ready && member.character_ids.length > 0).length
    return {
      counts,
      gaps,
      totalCharacters: pickedCharacters.length,
      missingCharacters,
      missingPlayers,
      readyMembers,
      score,
      tier: getTeamRewardTier(score),
      hasRoleGap: gaps.some((gap) => gap.missing > 0)
    }
  }, [currentRoom, activeDungeonType, characters, selectedCharacterIds, player?.player_id])

  useEffect(() => {
    loadInitialData()
    connectRoomSocket()
    return () => {
      socketRef.current?.disconnect()
      socketRef.current = null
    }
  }, [])

  useEffect(() => {
    const timer = window.setInterval(loadRooms, 3000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    loadInvitations()
    const timer = window.setInterval(loadInvitations, 5000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    if (!selectedDungeonId && multiplayerDungeons.length > 0) {
      setSelectedDungeonId(multiplayerDungeons[0].dungeon_id)
    }
  }, [selectedDungeonId, multiplayerDungeons])

  useEffect(() => {
    if (currentRoom?.status === 'in_battle' && currentRoom.battle_id) {
      enterBattle(currentRoom)
    }
  }, [currentRoom?.status, currentRoom?.battle_id])

  useEffect(() => {
    if (currentRoomId) {
      window.localStorage.setItem('gamer_current_room_id', currentRoomId)
      watchRoom(currentRoomId)
      loadRoomChat(currentRoomId)
      updateConnection(currentRoomId, true)
    } else {
      window.localStorage.removeItem('gamer_current_room_id')
      setChatMessages([])
    }
  }, [currentRoomId])

  const mergeRoom = (room: MultiplayerRoom | null | undefined) => {
    if (!room) return
    setRooms((prev) => {
      const exists = prev.some((item) => item.room_id === room.room_id)
      return exists
        ? prev.map((item) => item.room_id === room.room_id ? room : item)
        : [room, ...prev]
    })
  }

  const connectRoomSocket = () => {
    const socket = io(getSocketUrl(), { transports: ['websocket'] })
    socket.on('connect', () => {
      socket.emit('multiplayer_lobby_join', {})
      if (player?.player_id) {
        socket.emit('multiplayer_player_join', { player_id: player.player_id })
      }
      if (currentRoomId) {
        socket.emit('multiplayer_room_join', { room_id: currentRoomId, player_id: player?.player_id })
      }
    })
    socket.on('multiplayer_rooms', (data: { rooms: MultiplayerRoom[] }) => {
      setRooms(data.rooms || [])
    })
    socket.on('multiplayer_room_update', (data: { room: MultiplayerRoom | null; room_id?: string; event_type?: string }) => {
      if (data.room) {
        mergeRoom(data.room)
        if (data.room.members.some((member) => member.player_id === player?.player_id)) {
          setCurrentRoomId(data.room.room_id)
        }
      } else if (data.room_id || currentRoomId) {
        const removedRoomId = data.room_id || currentRoomId
        setRooms((prev) => prev.filter((room) => room.room_id !== removedRoomId))
        setCurrentRoomId(null)
      }
    })
    socket.on('multiplayer_battle_started', (data: { room: MultiplayerRoom; battle_id: string }) => {
      if (!data.room || !data.battle_id) return
      const isMember = data.room.members.some((member) => member.player_id === player?.player_id)
      if (isMember) {
        enterBattle({ ...data.room, battle_id: data.battle_id, status: 'in_battle' })
      }
    })
    socket.on('multiplayer_room_chat', (data: { message: RoomChatMessage }) => {
      if (data.message) {
        setChatMessages((prev) => [...prev.filter((item) => item.message_id !== data.message.message_id), data.message].slice(-50))
      }
    })
    socket.on('multiplayer_room_invitation', (data: { invitation: { invitee_username: string } }) => {
      if (data.invitation) {
        setMessage(`Invited ${data.invitation.invitee_username}`)
        loadInvitations()
      }
    })
    socketRef.current = socket
  }

  const watchRoom = (roomId: string) => {
    if (!socketRef.current || watchedRoomRef.current === roomId) return
    if (watchedRoomRef.current) {
      socketRef.current.emit('multiplayer_room_leave', { room_id: watchedRoomRef.current })
    }
    socketRef.current.emit('multiplayer_room_join', { room_id: roomId, player_id: player?.player_id })
    watchedRoomRef.current = roomId
  }

  const loadInitialData = async () => {
    setLoading(true)
    try {
      const [dungeonResponse, characterResponse, roomResponse] = await Promise.all([
        axios.get('/api/dungeons'),
        axios.get('/api/characters'),
        axios.get('/api/dungeons/multiplayer/rooms')
      ])
      if (dungeonResponse.data.success) {
        setDungeons(dungeonResponse.data.dungeons || [])
      }
      if (characterResponse.data.success) {
        setCharacters(characterResponse.data.characters || [])
      }
      if (roomResponse.data.success) {
        setRooms(roomResponse.data.rooms || [])
      }
      await loadInvitations()
      const currentResponse = await axios.get('/api/dungeons/multiplayer/rooms/current')
      if (currentResponse.data.success && currentResponse.data.room) {
        setCurrentRoomId(currentResponse.data.room.room_id)
        mergeRoom(currentResponse.data.room)
        setSelectedCharacterIds(
          currentResponse.data.room.members.find((member: RoomMember) => member.player_id === player?.player_id)?.character_ids || []
        )
        setMessage('Restored your active multiplayer room')
      }
    } catch (error: any) {
      setMessage(error.response?.data?.message || 'Failed to load multiplayer room data')
    } finally {
      setLoading(false)
    }
  }

  const loadRooms = async () => {
    try {
      const response = await axios.get('/api/dungeons/multiplayer/rooms')
      if (response.data.success) {
        setRooms(response.data.rooms || [])
      }
    } catch (error) {
      console.error('refresh multiplayer rooms failed', error)
    }
  }

  const loadRoomChat = async (roomId: string) => {
    try {
      const response = await axios.get(`/api/dungeons/multiplayer/rooms/${roomId}/chat`)
      if (response.data.success) {
        setChatMessages(response.data.messages || [])
      }
    } catch (error) {
      console.error('load room chat failed', error)
    }
  }

  const loadInvitations = async () => {
    try {
      const response = await axios.get('/api/dungeons/multiplayer/invitations?status=pending')
      if (response.data.success) {
        setInvitations(response.data.invitations || [])
      }
    } catch (error) {
      console.error('load multiplayer invitations failed', error)
    }
  }

  const updateConnection = async (roomId: string, isOnline: boolean) => {
    try {
      await axios.post(`/api/dungeons/multiplayer/rooms/${roomId}/connection`, { is_online: isOnline })
    } catch (error) {
      console.error('update connection failed', error)
    }
  }

  const toggleCharacter = (characterId: string) => {
    if (selectedCharacterIds.includes(characterId)) {
      setSelectedCharacterIds(selectedCharacterIds.filter((id) => id !== characterId))
      return
    }
    if (selectedCharacterIds.length >= maxPick) {
      setSelectedCharacterIds([...selectedCharacterIds.slice(1), characterId])
      return
    }
    setSelectedCharacterIds([...selectedCharacterIds, characterId])
  }

  const createRoom = async () => {
    if (!selectedDungeonId) {
      setMessage('Please select a multiplayer dungeon')
      return
    }
    try {
      const response = await axios.post('/api/dungeons/multiplayer/rooms', { dungeon_id: selectedDungeonId })
      if (response.data.success) {
        setCurrentRoomId(response.data.room.room_id)
        setRooms((prev) => [response.data.room, ...prev.filter((room) => room.room_id !== response.data.room.room_id)])
        setMessage('Room created. Select characters and ready up.')
      }
    } catch (error: any) {
      setMessage(error.response?.data?.message || 'Failed to create room')
    }
  }

  const joinRoom = async (room: MultiplayerRoom) => {
    if (selectedCharacterIds.length === 0) {
      setMessage('Please select characters first')
      return
    }
    try {
      const response = await axios.post(`/api/dungeons/multiplayer/rooms/${room.room_id}/join`, {
        character_ids: selectedCharacterIds
      })
      if (response.data.success) {
        setCurrentRoomId(room.room_id)
        setRooms((prev) => prev.map((item) => item.room_id === room.room_id ? response.data.room : item))
        setMessage('Joined room')
      }
    } catch (error: any) {
      setMessage(error.response?.data?.message || 'Failed to join room')
    }
  }

  const setReady = async (ready: boolean) => {
    if (!currentRoom) return
    if (ready && selectedCharacterIds.length === 0) {
      setMessage('Please select characters first')
      return
    }
    try {
      const response = await axios.post(`/api/dungeons/multiplayer/rooms/${currentRoom.room_id}/ready`, {
        is_ready: ready,
        character_ids: selectedCharacterIds
      })
      if (response.data.success) {
        setRooms((prev) => prev.map((item) => item.room_id === currentRoom.room_id ? response.data.room : item))
        setMessage(ready ? 'Ready' : 'Ready canceled')
      }
    } catch (error: any) {
      setMessage(error.response?.data?.message || 'Failed to update ready state')
    }
  }

  const leaveRoom = async () => {
    if (!currentRoom) return
    try {
      await axios.post(`/api/dungeons/multiplayer/rooms/${currentRoom.room_id}/leave`)
      setCurrentRoomId(null)
      setMessage('Left room')
      await loadRooms()
    } catch (error: any) {
      setMessage(error.response?.data?.message || 'Failed to leave room')
    }
  }

  const sendChat = async () => {
    if (!currentRoom || !chatDraft.trim()) return
    try {
      const response = await axios.post(`/api/dungeons/multiplayer/rooms/${currentRoom.room_id}/chat`, {
        message: chatDraft.trim()
      })
      if (response.data.success) {
        setChatDraft('')
      }
    } catch (error: any) {
      setMessage(error.response?.data?.message || 'Failed to send chat message')
    }
  }

  const invitePlayer = async () => {
    if (!currentRoom || !inviteName.trim()) return
    try {
      const response = await axios.post(`/api/dungeons/multiplayer/rooms/${currentRoom.room_id}/invite`, {
        username: inviteName.trim()
      })
      if (response.data.success) {
        setInviteName('')
        setMessage(`Invitation sent to ${response.data.invitation.invitee_username}`)
      }
    } catch (error: any) {
      setMessage(error.response?.data?.message || 'Failed to invite player')
    }
  }

  const acceptInvitation = async (invitation: RoomInvitation) => {
    if (selectedCharacterIds.length === 0) {
      setMessage('Please select characters before accepting an invitation')
      return
    }
    try {
      const response = await axios.post(`/api/dungeons/multiplayer/invitations/${invitation.invitation_id}/accept`, {
        character_ids: selectedCharacterIds
      })
      if (response.data.success) {
        mergeRoom(response.data.room)
        setCurrentRoomId(response.data.room.room_id)
        setInvitations((prev) => prev.filter((item) => item.invitation_id !== invitation.invitation_id))
        setMessage('Invitation accepted. Joined room.')
        await loadRooms()
      }
    } catch (error: any) {
      setMessage(error.response?.data?.message || 'Failed to accept invitation')
      await loadInvitations()
    }
  }

  const rejectInvitation = async (invitation: RoomInvitation) => {
    try {
      const response = await axios.post(`/api/dungeons/multiplayer/invitations/${invitation.invitation_id}/reject`)
      if (response.data.success) {
        setInvitations((prev) => prev.filter((item) => item.invitation_id !== invitation.invitation_id))
        setMessage('Invitation rejected')
      }
    } catch (error: any) {
      setMessage(error.response?.data?.message || 'Failed to reject invitation')
      await loadInvitations()
    }
  }

  const transferLeader = async (targetPlayerId: string) => {
    if (!currentRoom) return
    try {
      const response = await axios.post(`/api/dungeons/multiplayer/rooms/${currentRoom.room_id}/transfer-leader`, {
        target_player_id: targetPlayerId
      })
      if (response.data.success) {
        mergeRoom(response.data.room)
        setMessage('Leader transferred')
      }
    } catch (error: any) {
      setMessage(error.response?.data?.message || 'Failed to transfer leader')
    }
  }

  const startBattle = async () => {
    if (!currentRoom) return
    try {
      const response = await axios.post(`/api/battle/multiplayer/${currentRoom.room_id}/start`, { battle_speed: 1 })
      if (response.data.success) {
        navigate('/battle', {
          state: {
            battle_id: response.data.battle_id,
            dungeon_id: currentRoom.dungeon_id,
            character_ids: selectedCharacterIds,
            battle_already_started: true,
            is_multiplayer: true
          }
        })
      }
    } catch (error: any) {
      setMessage(error.response?.data?.message || 'Failed to start multiplayer battle')
    }
  }

  const enterBattle = (room: MultiplayerRoom) => {
    if (!room.battle_id) return
    navigate('/battle', {
      state: {
        battle_id: room.battle_id,
        dungeon_id: room.dungeon_id,
        battle_already_started: true,
        is_multiplayer: true
      }
    })
  }

  const dungeonName = (dungeonId: string) => dungeons.find((dungeon) => dungeon.dungeon_id === dungeonId)?.name || dungeonId
  const memberCharacterLabel = (member: RoomMember) => {
    const selected: Partial<Character>[] = member.selected_characters && member.selected_characters.length > 0
      ? member.selected_characters
      : member.character_ids.map((characterId) => characters.find((character) => character.character_id === characterId) || { character_id: characterId, name: characterId })
    return selected.map((character) => {
      const name = character.name || character.character_id || 'Unknown'
      const level = character.level ? `Lv.${character.level}` : ''
      const profession = character.profession_type || ''
      return [name, level, profession].filter(Boolean).join(' / ')
    }).join(', ') || 'No characters selected'
  }
  const getFrameworkRuleText = (dungeonType: string) => {
    const normalized = normalizeDungeonType(dungeonType)
    if (normalized === 'TEAM') return '20-player team: 4 players, up to 5 characters each, 20 total characters recommended before battle.'
    if (normalized === 'SERVER_BOSS') return 'Server boss: send 20 characters, then record real damage into server boss progress.'
    if (normalized === 'SQUAD') return '5-player dungeon: up to 5 players, 1 character each.'
    return 'Solo dungeon'
  }

  return (
    <div className="multiplayer-page">
      <div className="multiplayer-container">
        <div className="multiplayer-header">
          <button onClick={() => navigate('/dungeons')} className="room-back">Back to dungeons</button>
          <div>
            <h1>Multiplayer Rooms</h1>
            <p>Create rooms, invite players, ready up, start battles, and review 20-player team clears.</p>
          </div>
          <button onClick={() => navigate('/team-records')} className="room-back">20P Review</button>
        </div>

        {message && <div className="room-message">{message}</div>}

        {loading ? (
          <div className="room-message">Loading...</div>
        ) : (
          <div className="room-layout">
            <section className="room-panel setup-panel">
              <h2>Room Setup</h2>
              <label>
                Multiplayer dungeon
                <select value={selectedDungeonId} onChange={(event) => setSelectedDungeonId(event.target.value)} disabled={!!currentRoom}>
                  {multiplayerDungeons.map((dungeon) => (
                    <option key={dungeon.dungeon_id} value={dungeon.dungeon_id}>
                      {dungeon.name} / {dungeon.attribute_type} / {dungeon.difficulty_key || dungeon.difficulty || 'normal'}
                    </option>
                  ))}
                </select>
              </label>
              {selectedDungeon && (
                <div className="dungeon-summary">
                  <strong>{selectedDungeon.name}</strong>
                  <span>{selectedDungeon.recommendation?.summary || `Recommended level ${selectedDungeon.recommendation?.recommended_level || 1}`}</span>
                  <span>{getFrameworkRuleText(selectedDungeon.dungeon_type)}</span>
                </div>
              )}
              <div className="setup-actions">
                <button onClick={createRoom} disabled={!selectedDungeonId || !!currentRoom}>Create room</button>
                {currentRoom && <button onClick={leaveRoom}>Leave room</button>}
              </div>
              <div className="invitation-inbox">
                <div className="room-title-line">
                  <h2>Invitations</h2>
                  <button onClick={loadInvitations}>Refresh</button>
                </div>
                {invitations.length === 0 ? (
                  <div className="empty-room">No pending invitations.</div>
                ) : (
                  <div className="invitation-list">
                    {invitations.map((invitation) => (
                      <div className="invitation-card" key={invitation.invitation_id}>
                        <div>
                          <strong>{invitation.dungeon?.name || invitation.room_id}</strong>
                          <span>From {invitation.inviter_username || invitation.inviter_id}</span>
                          <span>{invitation.is_available ? 'Waiting for response' : 'Room unavailable'}</span>
                        </div>
                        <div className="room-card-actions">
                          <button onClick={() => acceptInvitation(invitation)} disabled={!invitation.is_available}>Accept</button>
                          <button onClick={() => rejectInvitation(invitation)}>Reject</button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div className="pick-title">Select characters, up to {maxPick}</div>
              <div className="character-room-grid">
                {characters.map((character) => (
                  <button
                    key={character.character_id}
                    className={selectedCharacterIds.includes(character.character_id) ? 'selected' : ''}
                    onClick={() => toggleCharacter(character.character_id)}
                  >
                    <strong>{character.name}</strong>
                    <span>Lv.{character.level} / {character.attribute_type} / {getProfessionLabel(character.profession_type)}</span>
                  </button>
                ))}
              </div>
            </section>

            <section className="room-panel">
              <div className="room-title-line">
                <h2>Current Room</h2>
                <button onClick={loadRooms}>Refresh</button>
              </div>
              {currentRoom ? (
                <div className="current-room">
                  <div className="room-meta">
                    <strong>{dungeonName(currentRoom.dungeon_id)}</strong>
                    <span>{currentRoom.status} / {currentRoom.members.length}/{currentRoom.capacity}</span>
                  </div>
                  <div className="team-readiness-panel">
                    <div>
                      <span>Players</span>
                      <strong>{currentRoom.members.length}/{requiredPlayerTotal}</strong>
                    </div>
                    <div>
                      <span>Characters</span>
                      <strong>{selectedCharacterTotal}/{requiredCharacterTotal}</strong>
                    </div>
                    <p>{getFrameworkRuleText(currentRoom.dungeon_type)}</p>
                  </div>
                  {teamCompositionHint && (
                    <div className={`team-composition-panel tier-${teamCompositionHint.tier.toLowerCase()}`}>
                      <div className="team-composition-header">
                        <div>
                          <span>20P Composition</span>
                          <strong>{teamCompositionHint.score} / {teamCompositionHint.tier}</strong>
                        </div>
                        <div>
                          <span>Ready</span>
                          <strong>{teamCompositionHint.readyMembers}/{currentRoom.members.length}</strong>
                        </div>
                        <div>
                          <span>Slots</span>
                          <strong>{teamCompositionHint.totalCharacters}/20</strong>
                        </div>
                      </div>
                      {(teamCompositionHint.missingPlayers > 0 || teamCompositionHint.missingCharacters > 0 || teamCompositionHint.hasRoleGap) && (
                        <div className="team-composition-alert">
                          {teamCompositionHint.missingPlayers > 0 && <span>Need {teamCompositionHint.missingPlayers} more player(s)</span>}
                          {teamCompositionHint.missingCharacters > 0 && <span>Need {teamCompositionHint.missingCharacters} more character(s)</span>}
                          {teamCompositionHint.hasRoleGap && <span>Role gaps will raise battle pressure</span>}
                        </div>
                      )}
                      <div className="team-role-grid">
                        {teamCompositionHint.gaps.map((gap) => (
                          <div key={gap.role} className={`team-role-card ${gap.status}`}>
                            <span>{gap.label}</span>
                            <strong>{gap.value}</strong>
                            <small>Target {gap.min}-{gap.max}</small>
                            {gap.missing > 0 && <em>Missing {gap.missing}</em>}
                            {gap.excess > 0 && <em>Over {gap.excess}</em>}
                            {gap.status === 'ok' && <em>OK</em>}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="member-list">
                    {currentRoom.members.map((member) => (
                      <div className="member-row" key={member.player_id}>
                        <div>
                          <strong>{member.username}{member.player_id === currentRoom.leader_id ? '锛堟埧涓伙級' : ''}</strong>
                          <span>{memberCharacterLabel(member)}</span>
                          <span>
                            {member.connection_status === 'offline'
                              ? `绂荤嚎锛岄噸杩炲€掕鏃?${member.reconnect_remaining_seconds ?? 0}s`
                              : '鍦ㄧ嚎'}
                          </span>
                        </div>
                        <div className="member-actions">
                          <em className={member.is_ready ? 'ready' : ''}>{member.is_ready ? 'Ready' : 'Not ready'}</em>
                          {isLeader && member.player_id !== currentRoom.leader_id && (
                            <button onClick={() => transferLeader(member.player_id)}>Transfer leader</button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                  <div className="setup-actions">
                    <button onClick={() => setReady(!currentMember?.is_ready)}>
                      {currentMember?.is_ready ? 'Cancel ready' : 'Ready'}
                    </button>
                    <button onClick={startBattle} disabled={!canStart}>Start battle</button>
                    {currentRoom.battle_id && <button onClick={() => enterBattle(currentRoom)}>Enter battle</button>}
                  </div>
                  <div className="room-form-row">
                    <input
                      value={inviteName}
                      onChange={(event) => setInviteName(event.target.value)}
                      placeholder="Invite player by username"
                    />
                    <button onClick={invitePlayer} disabled={!inviteName.trim()}>Invite</button>
                  </div>
                  <div className="room-chat">
                    <div className="room-chat-list">
                      {chatMessages.length === 0 && <div className="room-chat-empty">No room messages yet</div>}
                      {chatMessages.map((item) => (
                        <div className="room-chat-message" key={item.message_id}>
                          <strong>{item.username}</strong>
                          <span>{item.message}</span>
                        </div>
                      ))}
                    </div>
                    <div className="room-form-row">
                      <input
                        value={chatDraft}
                        onChange={(event) => setChatDraft(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            sendChat()
                          }
                        }}
                        placeholder="Send room chat"
                      />
                      <button onClick={sendChat} disabled={!chatDraft.trim()}>Send</button>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="empty-room">You have not joined a room yet.</div>
              )}

              <h2 className="room-list-heading">Room List</h2>
              <div className="room-list">
                {rooms.length === 0 && <div className="empty-room">No rooms yet.</div>}
                {rooms.map((room) => (
                  <div className="room-card" key={room.room_id}>
                    <div>
                      <strong>{dungeonName(room.dungeon_id)}</strong>
                      <span>{room.status} / {room.members.length}/{room.capacity}</span>
                    </div>
                    <div className="room-card-members">
                      {room.members.map((member) => `${member.username}${member.is_ready ? ' ready' : ''}`).join(', ')}
                    </div>
                    <div className="room-card-actions">
                      {room.status === 'waiting' ? (
                        <button onClick={() => joinRoom(room)} disabled={room.room_id === currentRoomId}>Join / update picks</button>
                      ) : (
                        <button onClick={() => enterBattle(room)} disabled={!room.battle_id}>Enter battle</button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          </div>
        )}
      </div>
    </div>
  )
}

interface FormalFriend {
  friend?: { id: string; displayName?: string }
}

interface FormalRoomMember {
  player_id: string
  username: string
  character_ids: string[]
  is_ready: boolean
  connection_status: 'online' | 'offline'
  reconnect_remaining_seconds?: number | null
}

interface FormalRoom {
  version: string
  room_id: string
  dungeon_id: string
  dungeon_type: string
  leader_id: string
  capacity: number
  max_characters_per_member: number
  status: 'waiting' | 'starting' | 'in_battle' | 'finished' | 'cancelled'
  battle_seed?: string | null
  battle_record_id?: string | null
  character_ids: string[]
  members: FormalRoomMember[]
}

interface FormalInvitation {
  invitation_id: string
  room_id: string
  inviter_id: string
  inviter_username: string
  invitee_id: string
  status: string
  room?: FormalRoom | null
}

const FormalOnlineMultiplayerPage: React.FC = () => {
  const navigate = useNavigate()
  const location = useLocation()
  const { player, token } = useAuthStore()
  const initialDungeonId = (location.state as { dungeon_id?: string } | null)?.dungeon_id
  const [dungeons, setDungeons] = useState<OnlineLegacyDungeon[]>([])
  const [characters, setCharacters] = useState<OnlineLegacyCharacter[]>([])
  const [friends, setFriends] = useState<FormalFriend[]>([])
  const [invitations, setInvitations] = useState<FormalInvitation[]>([])
  const [room, commitRoom] = useState<FormalRoom | null>(null)
  const roomRef = useRef<FormalRoom | null>(null)
  const draftRevision = useRef(0)
  const loadRevision = useRef(0)
  const mounted = useRef(true)
  const isCurrentSession = () => mounted.current && useAuthStore.getState().player?.player_id === player?.player_id &&
    useAuthStore.getState().token === token
  const setRoom = (next: FormalRoom | null) => {
    if (!isCurrentSession()) return
    const accepted = next ? reduceRoomSnapshot(roomRef.current, next) : null
    roomRef.current = accepted
    commitRoom(accepted)
  }
  const [selectedDungeonId, setSelectedDungeonId] = useState(initialDungeonId || '')
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [selectedInviteeId, setSelectedInviteeId] = useState('')
  const [message, setMessage] = useState('')
  const [loading, setLoading] = useState(true)
  const [starting, setStarting] = useState(false)
  const [connectionState, setConnectionState] = useState<'online' | 'offline' | 'reconnecting'>(() => (
    typeof navigator === 'undefined' || navigator.onLine ? 'online' : 'offline'
  ))
  const refreshInFlightRef = useRef(false)

  const multiplayerDungeons = useMemo(
    () => dungeons.filter((dungeon) => dungeon.dungeon_type !== 'SINGLE'),
    [dungeons],
  )
  const selectedDungeon = multiplayerDungeons.find((dungeon) => dungeon.dungeon_id === selectedDungeonId)
  const activeDungeon = multiplayerDungeons.find((dungeon) => dungeon.dungeon_id === room?.dungeon_id) || selectedDungeon
  const requiredCount = activeDungeon?.dungeon_type === 'TEAM' || activeDungeon?.dungeon_type === 'SERVER_BOSS' ? 20 : 5
  const currentMember = room?.members.find((member) => member.player_id === player?.player_id)
  const isLeader = Boolean(room && player?.player_id === room.leader_id)
  const teamCharacterIds = room?.status === 'waiting'
    ? room.members.flatMap((member) => member.character_ids)
    : room?.character_ids || []
  const totalSelectedCount = teamCharacterIds.length
  const allCharactersById = useMemo(() => new Map(characters.map((character) => [character.character_id, character])), [characters])
  const isRaid = activeDungeon?.dungeon_type === 'TEAM'
  const battleReady = Boolean(room && room.status === 'waiting' && room.members.length >= 2 &&
    (!isRaid || (room.members.length === 4 && room.members.every(member => member.character_ids.length === 5))) &&
    room.members.every((member) => member.is_ready && member.connection_status === 'online' && member.character_ids.length > 0) &&
    totalSelectedCount === requiredCount && new Set(teamCharacterIds).size === totalSelectedCount)
  const navigationRoomRef = useRef<string | null>(null)

  useEffect(() => {
    mounted.current = true
    roomRef.current = null
    commitRoom(null)
    setSelectedIds([])
    draftRevision.current++
    void loadFormalData()
    return () => { mounted.current = false; loadRevision.current++ }
  }, [player?.player_id, token])

  useEffect(() => {
    if (!room || !token) return
    return connectRoom({
      initial: room, token,
      onRoom: next => {
        if (roomRef.current?.room_id === next.room_id) setRoom(next)
      },
      onFallback: () => void refreshFormalState(),
    })
  }, [room?.room_id, player?.player_id, token])

  useEffect(() => {
    if (!selectedDungeonId && multiplayerDungeons.length > 0) {
      setSelectedDungeonId(multiplayerDungeons[0].dungeon_id)
    }
  }, [multiplayerDungeons, selectedDungeonId])

  const loadFormalData = async () => {
    if (!player) return
    const requestRevision = ++loadRevision.current
    const startingDraft = draftRevision.current
    const startingRoom = roomRef.current
    setLoading(true)
    try {
      const profile = await loadOnlineProfile(player)
      const [dungeonResponse, friendsResponse, invitationResponse, currentResponse, progressResponse] = await Promise.all([
        onlineApi.get('/dungeons'),
        onlineApi.get(`/friends-assist/${profile.session.player.id}`),
        onlineApi.get('/multiplayer-rooms/invitations?status=pending'),
        onlineApi.get('/multiplayer-rooms/current'),
        onlineApi.get(`/battle-settlement/${profile.session.player.id}/progress`),
      ])
      const mappedDungeons = (dungeonResponse.data?.dungeons || [])
        .map((dungeon: unknown) => mapOnlineDungeon(dungeon, progressResponse.data || [], profile.characters))
        .filter((dungeon: OnlineLegacyDungeon) => dungeon.dungeon_type !== 'SINGLE')
      if (!isCurrentSession() || requestRevision !== loadRevision.current) return
      setDungeons(mappedDungeons)
      setCharacters(profile.characters)
      setFriends((friendsResponse.data || []) as FormalFriend[])
      setInvitations((invitationResponse.data || []) as FormalInvitation[])
      const currentRoom = (currentResponse.data || null) as FormalRoom | null
      if (roomRef.current === startingRoom || currentRoom?.room_id === roomRef.current?.room_id) setRoom(currentRoom)
      if (currentRoom) {
        setSelectedDungeonId(currentRoom.dungeon_id)
        if (draftRevision.current === startingDraft && roomRef.current?.room_id === currentRoom.room_id &&
          roomRef.current.version === currentRoom.version) {
          setSelectedIds(currentRoom.members.find((member) => member.player_id === profile.session.player.id)?.character_ids || [])
        }
      }
      if (!selectedDungeonId && mappedDungeons.length > 0) {
        setSelectedDungeonId(mappedDungeons[0].dungeon_id)
      }
      setConnectionState('online')
    } catch (error) {
      if (!isCurrentSession() || requestRevision !== loadRevision.current) return
      setConnectionState(typeof navigator !== 'undefined' && navigator.onLine ? 'reconnecting' : 'offline')
      setMessage(getOnlineModeError(error, '正式线上多人副本加载失败'))
    } finally {
      if (isCurrentSession() && requestRevision === loadRevision.current) setLoading(false)
    }
  }

  const refreshFormalState = async () => {
    if (!player || refreshInFlightRef.current || (typeof navigator !== 'undefined' && !navigator.onLine)) return
    refreshInFlightRef.current = true
    const before = roomRef.current
    try {
      const [roomResponse, invitationResponse] = await Promise.all([
        onlineApi.get('/multiplayer-rooms/current'),
        onlineApi.get('/multiplayer-rooms/invitations?status=pending'),
      ])
      if (!isCurrentSession()) return
      const next = (roomResponse.data || null) as FormalRoom | null
      if (roomRef.current === before || (next && next.room_id === roomRef.current?.room_id)) setRoom(next)
      setInvitations((invitationResponse.data || []) as FormalInvitation[])
      setConnectionState('online')
    } catch {
      setConnectionState(typeof navigator !== 'undefined' && navigator.onLine ? 'reconnecting' : 'offline')
    } finally {
      refreshInFlightRef.current = false
    }
  }

  const heartbeatRoom = async (roomId: string) => {
    if (!player || (typeof navigator !== 'undefined' && !navigator.onLine)) return
    try {
      const response = await onlineApi.post(`/multiplayer-rooms/${roomId}/heartbeat`)
      if (roomRef.current?.room_id === roomId) setRoom(response.data as FormalRoom)
      setConnectionState('online')
    } catch {
      setConnectionState(typeof navigator !== 'undefined' && navigator.onLine ? 'reconnecting' : 'offline')
    }
  }

  const toggleCharacter = (characterId: string) => {
    draftRevision.current++
    if (selectedIds.includes(characterId)) {
      setSelectedIds((current) => current.filter((id) => id !== characterId))
      return
    }
    const maxPick = room?.max_characters_per_member || (selectedDungeon?.dungeon_type === 'TEAM' ? 5 : 1)
    if (selectedIds.length >= maxPick) {
      setMessage(`该副本需要 ${requiredCount} 名角色`)
      return
    }
    setSelectedIds((current) => [...current, characterId])
  }

  const createRoom = async () => {
    if (!selectedDungeon) return
    setStarting(true)
    try {
      const response = await onlineApi.post('/multiplayer-rooms', { dungeonId: selectedDungeon.dungeon_id })
      if (!isCurrentSession()) return
      draftRevision.current++
      setRoom(response.data as FormalRoom)
      setSelectedIds([])
      setMessage('房间已创建，请选择角色并邀请好友。')
    } catch (error) {
      setMessage(getOnlineModeError(error, '创建正式房间失败'))
    } finally {
      setStarting(false)
    }
  }

  const saveMember = async (ready: boolean) => {
    if (!room) return
    try {
      const response = await onlineApi.post(`/multiplayer-rooms/${room.room_id}/member`, { characterIds: selectedIds, isReady: ready })
      if (!isCurrentSession() || roomRef.current?.room_id !== room.room_id) return
      setRoom(response.data as FormalRoom)
      setMessage(ready ? '已准备，等待其他成员。' : '已取消准备。')
    } catch (error) {
      setMessage(getOnlineModeError(error, '更新房间状态失败'))
    }
  }

  const inviteFriend = async () => {
    if (!room || !selectedInviteeId) return
    try {
      await onlineApi.post(`/multiplayer-rooms/${room.room_id}/invite`, { inviteePlayerId: selectedInviteeId })
      setMessage('邀请已发送。')
      setSelectedInviteeId('')
    } catch (error) {
      setMessage(getOnlineModeError(error, '发送邀请失败'))
    }
  }

  const acceptInvitation = async (invitation: FormalInvitation) => {
    try {
      const response = await onlineApi.post(`/multiplayer-rooms/invitations/${invitation.invitation_id}/accept`, { characterIds: selectedIds })
      if (!isCurrentSession()) return
      draftRevision.current++
      setRoom(response.data as FormalRoom)
      setSelectedDungeonId((response.data as FormalRoom).dungeon_id)
      setInvitations((current) => current.filter((item) => item.invitation_id !== invitation.invitation_id))
      setMessage('已加入房间，请准备。')
    } catch (error) {
      setMessage(getOnlineModeError(error, '接受邀请失败'))
    }
  }

  const leaveRoom = async () => {
    if (!room) return
    try {
      await onlineApi.post(`/multiplayer-rooms/${room.room_id}/leave`)
      if (!isCurrentSession()) return
      draftRevision.current++
      setRoom(null)
      setSelectedIds([])
      setMessage('已离开房间。')
    } catch (error) {
      setMessage(getOnlineModeError(error, '离开房间失败'))
    }
  }

  const startRoom = async () => {
    if (!room || !isLeader) return
    if (!battleReady) {
      setMessage(`需要至少两名已准备成员，并凑齐 ${requiredCount} 名角色。`)
      return
    }
    setStarting(true)
    try {
      const key = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : createIdempotencyKey('room-start').split(':').pop()!
      const response = await onlineApi.post(`/multiplayer-rooms/${room.room_id}/start`, {}, { headers: { 'Idempotency-Key': key } })
      if (!isCurrentSession() || roomRef.current?.room_id !== room.room_id) return
      await enterRoomBattle(response.data as FormalRoom)
    } catch (error) {
      setMessage(getOnlineModeError(error, '房间开战失败'))
    } finally {
      setStarting(false)
    }
  }

  const enterRoomBattle = async (nextRoom: FormalRoom) => {
    if (!isCurrentSession() || !player || !nextRoom.battle_seed || navigationRoomRef.current === nextRoom.room_id) return
    navigationRoomRef.current = nextRoom.room_id
    const profile = await loadOnlineProfile(player)
    if (!isCurrentSession()) return
    navigate('/battle', {
      state: {
        online_mode: true,
        is_multiplayer: true,
        multiplayer_room_id: nextRoom.room_id,
        room_members: nextRoom.members.map(member => ({ id: member.player_id, name: member.username })),
        player_id: profile.session.player.id,
        dungeon_id: nextRoom.dungeon_id,
        dungeon: multiplayerDungeons.find((item) => item.dungeon_id === nextRoom.dungeon_id),
        character_ids: nextRoom.character_ids,
        characters: nextRoom.character_ids.map((id) => allCharactersById.get(id)).filter(Boolean),
        settlement_key: nextRoom.battle_seed,
      },
    })
  }

  useEffect(() => {
    if (room?.status === 'in_battle' && room.battle_seed) void enterRoomBattle(room)
  }, [room?.status, room?.battle_seed])

  useEffect(() => {
    if (!player) return
    const handleOnline = () => {
      setConnectionState('reconnecting')
      void refreshFormalState().then(() => void loadFormalData())
    }
    const handleOffline = () => setConnectionState('offline')
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') void refreshFormalState()
    }
    const timer = window.setInterval(() => void refreshFormalState(), 2500)
    const heartbeatTimer = window.setInterval(() => {
      if (room?.room_id) void heartbeatRoom(room.room_id)
    }, 5000)
    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      window.clearInterval(timer)
      window.clearInterval(heartbeatTimer)
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [player?.player_id, room?.room_id])

  const renderCharacterButton = (character: OnlineLegacyCharacter) => (
    <button
      key={character.character_id}
      className={`element-themed ${selectedIds.includes(character.character_id) ? 'selected' : ''}`}
      style={elementThemeStyle(character.attribute_type)}
      disabled={isRaid && (character.level < 100 || character.attribute_type !== activeDungeon?.attribute_type ||
        (!selectedIds.includes(character.character_id) && selectedIds.some(id => allCharactersById.get(id)?.profession_type === character.profession_type)))}
      onClick={() => toggleCharacter(character.character_id)}
    >
      <strong>{character.name}</strong>
      <span>Lv.{character.level} / <ElementBadge attribute={character.attribute_type} /> / {getProfessionLabel(character.profession_type)}</span>
      <small>我的角色</small>
    </button>
  )

  const editRaidCharacter = async (characterId: string, tab: 'skills' | 'equipment') => {
    if (!room || room.status !== 'waiting') return
    try {
      const response = await onlineApi.post(`/multiplayer-rooms/${room.room_id}/member`, { characterIds: selectedIds, isReady: false })
      if (!isCurrentSession() || roomRef.current?.room_id !== room.room_id || response.data.status !== 'waiting') return
      const query = new URLSearchParams({ from: 'raid', character: characterId, tab })
      navigate(`/characters?${query}`)
    } catch (error) { setMessage(getOnlineModeError(error, '更新备战阵容失败')) }
  }

  return (
    <div className="multiplayer-page">
      <div className="multiplayer-container">
          <div className="multiplayer-header">
          <button onClick={() => navigate('/dungeons')} className="room-back">返回副本</button>
          <div>
            <h1>正式线上多人副本</h1>
            <p>邀请好友进入同一房间，双方选择自己的角色并同步准备后开战。</p>
          </div>
          <span className={`room-connection-state ${connectionState}`}>
            {connectionState === 'online' ? '线上已连接' : connectionState === 'offline' ? '网络已断开，等待恢复' : '正在重新连接线上服务...'}
          </span>
        </div>
        {message && <div className="room-message">{message}</div>}
        {loading ? (
          <div className="room-message">正在加载线上副本与好友名册...</div>
        ) : (
          <div className="room-layout">
            <section className="room-panel setup-panel">
              <h2>副本与房间</h2>
              <label>
                多人副本
                <select value={room?.dungeon_id || selectedDungeonId} disabled={Boolean(room)} onChange={(event) => {
                  setSelectedDungeonId(event.target.value)
                  setSelectedIds([])
                  setMessage('')
                }}>
                  {multiplayerDungeons.map((dungeon) => (
                    <option key={dungeon.dungeon_id} value={dungeon.dungeon_id}>
                      {dungeon.name} / {dungeon.dungeon_type} / {dungeon.attribute_type}
                    </option>
                  ))}
                </select>
              </label>
              {activeDungeon && (
                <div className="dungeon-summary">
                  <strong>{activeDungeon.name}</strong>
                  <span>{isRaid && activeDungeon.difficulty_unlock ? activeDungeon.difficulty_unlock : activeDungeon.recommendation.summary}</span>
                  <span>{room ? `房间成员 ${room.members.length}/${room.capacity}，角色 ${totalSelectedCount}/${requiredCount}` : `需要 ${requiredCount} 名角色，先创建房间再邀请好友。`}</span>
                </div>
              )}
              <div className="team-readiness-panel">
                <div><span>房间状态</span><strong>{room?.status || '未创建'}</strong></div>
                <div><span>我的角色</span><strong>{selectedIds.length}/{room?.max_characters_per_member || 1}</strong></div>
                <p>{room ? '每个玩家只提交自己的角色；服务器开战票据会对所有房间成员同步。' : '创建房间后可邀请已接受好友。'}</p>
              </div>
              <div className="setup-actions">
                {!room && <button onClick={() => void createRoom()} disabled={!selectedDungeon || starting || (isRaid && !selectedDungeon.is_unlocked)}>
                  {starting ? '正在创建...' : '创建房间'}
                </button>}
                {room && (
                  <button onClick={() => void saveMember(!currentMember?.is_ready)} disabled={starting || room.status !== 'waiting' || (isRaid && !currentMember?.is_ready && selectedIds.length !== 5)}>
                    {currentMember?.is_ready ? '取消准备' : '准备'}
                  </button>
                )}
                {room && isLeader && (
                  <button onClick={() => void startRoom()} disabled={starting || !battleReady}>
                    {starting ? '正在开战...' : '房主开战'}
                  </button>
                )}
                {room && (
                  <button onClick={() => void leaveRoom()} disabled={!['waiting', 'finished', 'cancelled'].includes(room.status)}>离开房间</button>
                )}
                <button onClick={() => void loadFormalData()} disabled={loading}>刷新名册</button>
              </div>
              {room && isLeader && (
                <div className="room-form-row">
                  <select value={selectedInviteeId} onChange={(event) => setSelectedInviteeId(event.target.value)}>
                    <option value="">选择好友邀请</option>
                    {friends.filter((item) => item.friend && !room.members.some((member) => member.player_id === item.friend?.id)).map((item) => (
                      <option key={item.friend!.id} value={item.friend!.id}>{item.friend!.displayName || item.friend!.id}</option>
                    ))}
                  </select>
                  <button onClick={() => void inviteFriend()} disabled={!selectedInviteeId}>邀请</button>
                </div>
              )}
              {room && <div className="member-list">
                {room.members.map((member) => (
                  <div className="member-row" key={member.player_id} data-player-id={member.player_id}>
                    <div><strong>{member.username}{member.player_id === room.leader_id ? '（房主）' : ''}</strong><span>{member.character_ids.length} 名角色</span></div>
                    <em className={`${member.is_ready ? 'ready' : ''} ${member.connection_status}`}>
                      {member.connection_status === 'offline'
                        ? `已断线，${member.reconnect_remaining_seconds ?? 0}s 后移出`
                        : member.is_ready ? '已准备，在线' : '未准备，在线'}
                    </em>
                    {isRaid && isLeader && room.status === 'waiting' && member.player_id !== player?.player_id &&
                      <button onClick={async () => {
                        try {
                          const response = await onlineApi.post(`/multiplayer-rooms/${room.room_id}/kick/${member.player_id}`)
                          setRoom(response.data as FormalRoom)
                        } catch (error) { setMessage(getOnlineModeError(error, '移出成员失败')) }
                      }}>移出</button>}
                  </div>
                ))}
              </div>}
              {invitations.length > 0 && <div className="invitation-list">
                {invitations.map((invitation) => (
                  <div className="invitation-card" key={invitation.invitation_id}>
                    <div><strong>{invitation.inviter_username} 邀请你加入房间</strong><span>{invitation.room?.dungeon_id || invitation.room_id}</span></div>
                    <button onClick={() => void acceptInvitation(invitation)}>接受邀请</button>
                  </div>
                ))}
              </div>}
            </section>
            <section className="room-panel">
              <h2>{room ? '选择我的角色' : '选择副本'}</h2>
              <div className="character-room-grid">
                {characters.map((character) => renderCharacterButton(character))}
              </div>
              {isRaid && room?.status === 'waiting' && selectedIds.length > 0 && (
                <div className="member-list">
                  {selectedIds.map(id => allCharactersById.get(id)).filter(Boolean).map(character => character && (
                    <div key={character.character_id} className="member-row">
                      <strong>{character.name}</strong>
                      <button onClick={() => void editRaidCharacter(character.character_id, 'skills')}>技能</button>
                      <button onClick={() => void editRaidCharacter(character.character_id, 'equipment')}>装备</button>
                    </div>
                  ))}
                </div>
              )}
              {!room && <div className="empty-room">正式房间中好友提交自己的角色，不再把好友角色伪装成本账号助战。</div>}
            </section>
          </div>
        )}
      </div>
    </div>
  )
}

const MultiplayerRoomPage: React.FC = () => (
  isFormalOnlineMode() ? <FormalOnlineMultiplayerPage /> : <LegacyMultiplayerRoomPage />
)

export default MultiplayerRoomPage
