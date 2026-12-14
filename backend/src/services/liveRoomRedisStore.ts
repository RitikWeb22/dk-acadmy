import type { Redis } from 'ioredis';
import { getRedisClient, isRedisReady, sanitizeRedisError } from '../config/redis.js';
import { LiveSession } from '../models/LiveSession.js';
import { logger } from '../config/logger.js';

export const LIVE_ROOM_STATE_TTL_SECONDS = 4 * 60 * 60; // 4 hours active room ceiling
export const LIVE_ROOM_EMPTY_TTL_SECONDS = 5 * 60; // 5 minutes grace after last user leaves
export const LIVE_PRESENCE_STALE_MS = 3 * 60 * 1000; // 3 minutes idle socket expiry

export interface LiveRoomSettings {
  allowChat: boolean;
  chatDelaySeconds: number;
  hydrated: boolean;
}

export interface LiveRoomParticipantRecord {
  participantKey: string;
  userId: string;
  name: string;
  role: 'teacher' | 'student';
  joinedAt: number;
}

export interface LiveRoomPollOption {
  id: string;
  label: string;
  votes: number;
}

export interface SerializedLivePoll {
  id: string;
  roomId: string;
  question: string;
  options: LiveRoomPollOption[];
  totalVotes: number;
  status: 'open' | 'closed';
  createdAt: number;
  closedAt?: number;
}

export const roomKeys = (roomId: string) => ({
  settings: `live:room:${roomId}:settings`,
  banned: `live:room:${roomId}:banned`,
  participants: `live:room:${roomId}:participants`,
  counts: `live:room:${roomId}:counts`,
  sockets: `live:room:${roomId}:sockets`,
  presence: `live:room:${roomId}:presence`,
  polls: `live:room:${roomId}:polls`,
  pollVoters: (pollId: string) => `live:room:${roomId}:poll_voters:${pollId}`,
  slowmode: (userId: string) => `live:room:${roomId}:slowmode:${userId}`
});

const JOIN_PARTICIPANT_LUA = `
local settingsKey = KEYS[1]
local bannedKey = KEYS[2]
local participantsKey = KEYS[3]
local countsKey = KEYS[4]
local socketsKey = KEYS[5]
local presenceKey = KEYS[6]

local socketId = ARGV[1]
local mapKey = ARGV[2]
local participantKey = ARGV[3]
local userId = ARGV[4]
local name = ARGV[5]
local role = ARGV[6]
local nowMs = tonumber(ARGV[7])
local cutoffMs = tonumber(ARGV[8])
local ttlSec = tonumber(ARGV[9])

-- 1. Prune bounded batch of stale presence sockets from crashed/abruptly closed workers
local staleSockets = redis.call('ZRANGEBYSCORE', presenceKey, '-inf', cutoffMs, 'LIMIT', 0, 100)
for _, sid in ipairs(staleSockets) do
  local staleMapKey = redis.call('HGET', socketsKey, sid)
  redis.call('HDEL', socketsKey, sid)
  redis.call('ZREM', presenceKey, sid)
  if staleMapKey then
    local rem = tonumber(redis.call('HINCRBY', countsKey, staleMapKey, -1))
    if rem <= 0 then
      redis.call('HDEL', countsKey, staleMapKey)
      redis.call('HDEL', participantsKey, staleMapKey)
    end
  end
end

-- 2. Handle socket re-join cleanly without duplicate participant entries
local prevMapKey = redis.call('HGET', socketsKey, socketId)
if prevMapKey and prevMapKey ~= mapKey then
  local oldRem = tonumber(redis.call('HINCRBY', countsKey, prevMapKey, -1))
  if oldRem <= 0 then
    redis.call('HDEL', countsKey, prevMapKey)
    redis.call('HDEL', participantsKey, prevMapKey)
  end
  prevMapKey = false
end

if not prevMapKey then
  redis.call('HSET', socketsKey, socketId, mapKey)
  redis.call('HINCRBY', countsKey, mapKey, 1)
end

redis.call('ZADD', presenceKey, nowMs, socketId)

local joinedAt = nowMs
local existingJson = redis.call('HGET', participantsKey, mapKey)
if existingJson then
  local ok, decoded = pcall(cjson.decode, existingJson)
  if ok and decoded and decoded.joinedAt then
    joinedAt = tonumber(decoded.joinedAt) or nowMs
  end
end

local record = cjson.encode({
  participantKey = participantKey,
  userId = userId,
  name = name,
  role = role,
  joinedAt = joinedAt
})
redis.call('HSET', participantsKey, mapKey, record)

redis.call('EXPIRE', settingsKey, ttlSec)
redis.call('EXPIRE', bannedKey, ttlSec)
redis.call('EXPIRE', participantsKey, ttlSec)
redis.call('EXPIRE', countsKey, ttlSec)
redis.call('EXPIRE', socketsKey, ttlSec)
redis.call('EXPIRE', presenceKey, ttlSec)

return joinedAt
`;

const LEAVE_PARTICIPANT_LUA = `
local participantsKey = KEYS[1]
local countsKey = KEYS[2]
local socketsKey = KEYS[3]
local presenceKey = KEYS[4]
local settingsKey = KEYS[5]
local bannedKey = KEYS[6]

local socketId = ARGV[1]
local mapKeyArg = ARGV[2]
local nowMs = tonumber(ARGV[3])
local cutoffMs = tonumber(ARGV[4])
local activeTtlSec = tonumber(ARGV[5])
local emptyTtlSec = tonumber(ARGV[6])

-- Remove leaving socket
local mapKey = redis.call('HGET', socketsKey, socketId)
if not mapKey and mapKeyArg ~= '' then
  mapKey = mapKeyArg
end
redis.call('ZREM', presenceKey, socketId)
if mapKey then
  local existed = redis.call('HDEL', socketsKey, socketId)
  if existed == 1 then
    local rem = tonumber(redis.call('HINCRBY', countsKey, mapKey, -1))
    if rem <= 0 then
      redis.call('HDEL', countsKey, mapKey)
      redis.call('HDEL', participantsKey, mapKey)
    end
  end
end

-- Prune any stale crashed-worker sockets opportunistically
local staleSockets = redis.call('ZRANGEBYSCORE', presenceKey, '-inf', cutoffMs, 'LIMIT', 0, 100)
for _, sid in ipairs(staleSockets) do
  local staleMapKey = redis.call('HGET', socketsKey, sid)
  redis.call('HDEL', socketsKey, sid)
  redis.call('ZREM', presenceKey, sid)
  if staleMapKey then
    local rem = tonumber(redis.call('HINCRBY', countsKey, staleMapKey, -1))
    if rem <= 0 then
      redis.call('HDEL', countsKey, staleMapKey)
      redis.call('HDEL', participantsKey, staleMapKey)
    end
  end
end

local remaining = tonumber(redis.call('HLEN', participantsKey))
if remaining == 0 then
  redis.call('DEL', participantsKey, countsKey, socketsKey, presenceKey)
  if redis.call('EXISTS', settingsKey) == 1 then
    redis.call('EXPIRE', settingsKey, emptyTtlSec)
  end
  if redis.call('EXISTS', bannedKey) == 1 then
    redis.call('EXPIRE', bannedKey, emptyTtlSec)
  end
else
  redis.call('EXPIRE', participantsKey, activeTtlSec)
  redis.call('EXPIRE', countsKey, activeTtlSec)
  redis.call('EXPIRE', socketsKey, activeTtlSec)
  redis.call('EXPIRE', presenceKey, activeTtlSec)
end

return remaining
`;

const CHECK_AND_SET_SLOWMODE_LUA = `
local lastTs = tonumber(redis.call('GET', KEYS[1]))
local nowMs = tonumber(ARGV[1])
local delayMs = tonumber(ARGV[2])
if lastTs and (nowMs - lastTs) < delayMs then
  return { 0, delayMs - (nowMs - lastTs) }
end
redis.call('SET', KEYS[1], tostring(nowMs), 'PX', delayMs)
return { 1, 0 }
`;

const VOTE_POLL_LUA = `
local pollsKey = KEYS[1]
local votersKey = KEYS[2]

local pollId = ARGV[1]
local voterKey = ARGV[2]
local optionId = ARGV[3]
local ttlSec = tonumber(ARGV[4])

local activeId = redis.call('HGET', pollsKey, 'id')
if not activeId or activeId ~= pollId then
  return { 0, 'POLL_NOT_FOUND' }
end

local status = redis.call('HGET', pollsKey, 'status')
if status ~= 'open' then
  return { 0, 'POLL_CLOSED' }
end

if redis.call('HEXISTS', votersKey, voterKey) == 1 then
  return { 0, 'ALREADY_VOTED' }
end

local optField = 'votes:' .. optionId
if redis.call('HEXISTS', pollsKey, optField) == 0 then
  return { 0, 'INVALID_OPTION' }
end

redis.call('HSET', votersKey, voterKey, optionId)
redis.call('HINCRBY', pollsKey, optField, 1)
redis.call('EXPIRE', pollsKey, ttlSec)
redis.call('EXPIRE', votersKey, ttlSec)

return { 1, 'OK' }
`;

function requireLiveRedisClient(overrideClient?: Redis | null): Redis {
  const client = overrideClient || getRedisClient();
  if (!client || (!overrideClient && !isRedisReady()) || (overrideClient && overrideClient.status !== 'ready')) {
    throw new Error('REDIS_LIVE_STATE_UNAVAILABLE');
  }
  return client;
}

export class LiveRoomRedisStore {
  private readonly overrideClient?: Redis | null;

  constructor(overrideClient?: Redis | null) {
    this.overrideClient = overrideClient;
  }

  private getClient(): Redis {
    return requireLiveRedisClient(this.overrideClient);
  }

  public isAvailable(): boolean {
    if (this.overrideClient) {
      return this.overrideClient.status === 'ready';
    }
    return isRedisReady() && getRedisClient() !== null;
  }

  public async ensureRoomHydrated(roomId: string): Promise<LiveRoomSettings> {
    const client = this.getClient();
    const keys = roomKeys(roomId);

    const existing = await client.hgetall(keys.settings);
    if (existing && existing.hydrated === '1') {
      return {
        allowChat: existing.allowChat !== 'false',
        chatDelaySeconds: Math.max(0, Math.min(300, Number(existing.chatDelaySeconds) || 0)),
        hydrated: true
      };
    }

    let allowChat = true;
    let chatDelaySeconds = 0;
    let bannedIds: string[] = [];

    try {
      const sess = await LiveSession.findOne({ roomId })
        .select('allowChat chatDelaySeconds bannedChatUserIds')
        .lean();
      if (sess) {
        allowChat = sess.allowChat !== false;
        chatDelaySeconds = Math.max(0, Math.min(300, Number(sess.chatDelaySeconds) || 0));
        bannedIds = Array.isArray(sess.bannedChatUserIds) ? sess.bannedChatUserIds.map(String).filter(Boolean) : [];
      }
    } catch (err: any) {
      logger.warn({ roomId, err: err?.message }, '[LiveRoomRedis] Failed loading session settings from MongoDB; using defaults');
    }

    const pipeline = client.pipeline();
    pipeline.hset(keys.settings, {
      allowChat: String(allowChat),
      chatDelaySeconds: String(chatDelaySeconds),
      hydrated: '1'
    });
    pipeline.expire(keys.settings, LIVE_ROOM_STATE_TTL_SECONDS);
    if (bannedIds.length > 0) {
      pipeline.sadd(keys.banned, ...bannedIds);
      pipeline.expire(keys.banned, LIVE_ROOM_STATE_TTL_SECONDS);
    }
    await pipeline.exec();

    return { allowChat, chatDelaySeconds, hydrated: true };
  }

  public async getSettings(roomId: string): Promise<LiveRoomSettings> {
    return this.ensureRoomHydrated(roomId);
  }

  public async updateModerationSettings(
    roomId: string,
    updates: {
      allowChat?: boolean;
      chatDelaySeconds?: number;
      bannedChatUserIds?: string[];
    }
  ): Promise<LiveRoomSettings & { bannedUserIds: string[] }> {
    const client = this.getClient();
    const current = await this.ensureRoomHydrated(roomId);
    const keys = roomKeys(roomId);

    const nextAllowChat = typeof updates.allowChat === 'boolean' ? updates.allowChat : current.allowChat;
    const nextDelay =
      typeof updates.chatDelaySeconds === 'number' && Number.isFinite(updates.chatDelaySeconds)
        ? Math.max(0, Math.min(300, Math.round(updates.chatDelaySeconds)))
        : current.chatDelaySeconds;

    const pipeline = client.pipeline();
    pipeline.hset(keys.settings, {
      allowChat: String(nextAllowChat),
      chatDelaySeconds: String(nextDelay),
      hydrated: '1'
    });
    pipeline.expire(keys.settings, LIVE_ROOM_STATE_TTL_SECONDS);

    if (Array.isArray(updates.bannedChatUserIds)) {
      const cleanIds = updates.bannedChatUserIds.map(String).filter(Boolean);
      pipeline.del(keys.banned);
      if (cleanIds.length > 0) {
        pipeline.sadd(keys.banned, ...cleanIds);
        pipeline.expire(keys.banned, LIVE_ROOM_STATE_TTL_SECONDS);
      }
    }

    await pipeline.exec();
    const bannedUserIds = await this.getBannedUsers(roomId);

    return {
      allowChat: nextAllowChat,
      chatDelaySeconds: nextDelay,
      hydrated: true,
      bannedUserIds
    };
  }

  public async setUserBanStatus(roomId: string, targetUserId: string, ban: boolean): Promise<string[]> {
    const client = this.getClient();
    await this.ensureRoomHydrated(roomId);
    const keys = roomKeys(roomId);

    if (ban) {
      await client.sadd(keys.banned, targetUserId);
      await client.expire(keys.banned, LIVE_ROOM_STATE_TTL_SECONDS);
    } else {
      await client.srem(keys.banned, targetUserId);
    }
    return this.getBannedUsers(roomId);
  }

  public async isUserBanned(roomId: string, userId: string): Promise<boolean> {
    const client = this.getClient();
    const keys = roomKeys(roomId);
    const res = await client.sismember(keys.banned, userId);
    return res === 1;
  }

  public async getBannedUsers(roomId: string): Promise<string[]> {
    const client = this.getClient();
    const keys = roomKeys(roomId);
    return await client.smembers(keys.banned);
  }

  public async checkAndRecordSlowMode(
    roomId: string,
    userId: string,
    chatDelaySeconds: number
  ): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
    if (chatDelaySeconds <= 0) {
      return { allowed: true, retryAfterSeconds: 0 };
    }
    const client = this.getClient();
    const key = roomKeys(roomId).slowmode(userId);
    const nowMs = Date.now();
    const delayMs = chatDelaySeconds * 1000;

    const reply = (await client.eval(CHECK_AND_SET_SLOWMODE_LUA, 1, key, String(nowMs), String(delayMs))) as [
      number,
      number
    ];
    const allowed = Number(reply?.[0]) === 1;
    const waitMs = Number(reply?.[1]) || 0;
    return {
      allowed,
      retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil(waitMs / 1000))
    };
  }

  public async joinParticipant(
    roomId: string,
    socketId: string,
    participant: { participantKey: string; userId: string; name: string; role: 'teacher' | 'student' }
  ): Promise<void> {
    const client = this.getClient();
    await this.ensureRoomHydrated(roomId);
    const keys = roomKeys(roomId);
    const mapKey = `${participant.role}:${participant.participantKey}`;
    const nowMs = Date.now();
    const cutoffMs = nowMs - LIVE_PRESENCE_STALE_MS;

    await client.eval(
      JOIN_PARTICIPANT_LUA,
      6,
      keys.settings,
      keys.banned,
      keys.participants,
      keys.counts,
      keys.sockets,
      keys.presence,
      socketId,
      mapKey,
      participant.participantKey,
      participant.userId,
      participant.name.slice(0, 60),
      participant.role,
      String(nowMs),
      String(cutoffMs),
      String(LIVE_ROOM_STATE_TTL_SECONDS)
    );
  }

  public async leaveParticipant(roomId: string, socketId: string, mapKeyHint?: string): Promise<number> {
    const client = this.getClient();
    const keys = roomKeys(roomId);
    const nowMs = Date.now();
    const cutoffMs = nowMs - LIVE_PRESENCE_STALE_MS;

    const remaining = await client.eval(
      LEAVE_PARTICIPANT_LUA,
      6,
      keys.participants,
      keys.counts,
      keys.sockets,
      keys.presence,
      keys.settings,
      keys.banned,
      socketId,
      mapKeyHint || '',
      String(nowMs),
      String(cutoffMs),
      String(LIVE_ROOM_STATE_TTL_SECONDS),
      String(LIVE_ROOM_EMPTY_TTL_SECONDS)
    );
    return Number(remaining) || 0;
  }

  public async touchPresence(roomIds: string[], socketId: string): Promise<void> {
    if (!this.isAvailable() || roomIds.length === 0) return;
    const client = this.getClient();
    const nowMs = Date.now();
    const pipeline = client.pipeline();
    for (const roomId of roomIds) {
      const keys = roomKeys(roomId);
      pipeline.zadd(keys.presence, 'XX', String(nowMs), socketId);
      pipeline.expire(keys.presence, LIVE_ROOM_STATE_TTL_SECONDS);
      pipeline.expire(keys.sockets, LIVE_ROOM_STATE_TTL_SECONDS);
      pipeline.expire(keys.counts, LIVE_ROOM_STATE_TTL_SECONDS);
      pipeline.expire(keys.participants, LIVE_ROOM_STATE_TTL_SECONDS);
    }
    await pipeline.exec().catch(() => {});
  }

  public async getRoomParticipants(roomId: string): Promise<{
    roomId: string;
    participants: Array<{ userId: string; name: string; joinedAt: number; isBanned: boolean }>;
    viewerCount: number;
    count: number;
  }> {
    const client = this.getClient();
    const keys = roomKeys(roomId);
    const [rawParticipants, bannedMembers] = await Promise.all([
      client.hgetall(keys.participants),
      client.smembers(keys.banned)
    ]);
    const bannedSet = new Set(bannedMembers);

    const students: Array<{ userId: string; name: string; joinedAt: number; isBanned: boolean }> = [];
    for (const raw of Object.values(rawParticipants || {})) {
      try {
        const p = JSON.parse(raw) as LiveRoomParticipantRecord;
        if (p && p.role === 'student') {
          students.push({
            userId: p.participantKey,
            name: p.name,
            joinedAt: Number(p.joinedAt) || 0,
            isBanned: bannedSet.has(p.participantKey)
          });
        }
      } catch {
        // Ignore malformed entry safely
      }
    }

    students.sort((a, b) => a.joinedAt - b.joinedAt);
    return {
      roomId,
      participants: students,
      viewerCount: students.length,
      count: students.length
    };
  }

  public async createPoll(
    roomId: string,
    question: string,
    optionLabels: string[]
  ): Promise<SerializedLivePoll> {
    const client = this.getClient();
    await this.ensureRoomHydrated(roomId);
    const keys = roomKeys(roomId);

    // Clear previous poll voters if replacing an active/closed poll
    const prevPollId = await client.hget(keys.polls, 'id');
    const pollId = `lpoll_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const createdAt = Date.now();
    const optionsMeta = optionLabels.slice(0, 6).map((label, idx) => ({
      id: `opt_${idx + 1}`,
      label
    }));

    const hashPayload: Record<string, string> = {
      id: pollId,
      roomId,
      question,
      status: 'open',
      createdAt: String(createdAt),
      optionsMeta: JSON.stringify(optionsMeta)
    };
    for (const opt of optionsMeta) {
      hashPayload[`votes:${opt.id}`] = '0';
    }

    const pipeline = client.pipeline();
    if (prevPollId) {
      pipeline.del(keys.pollVoters(prevPollId));
    }
    pipeline.del(keys.polls);
    pipeline.hset(keys.polls, hashPayload);
    pipeline.expire(keys.polls, LIVE_ROOM_STATE_TTL_SECONDS);
    await pipeline.exec();

    return {
      id: pollId,
      roomId,
      question,
      options: optionsMeta.map((o) => ({ id: o.id, label: o.label, votes: 0 })),
      totalVotes: 0,
      status: 'open',
      createdAt
    };
  }

  public async getActivePoll(
    roomId: string,
    voterKey?: string
  ): Promise<{ poll: SerializedLivePoll | null; myVoteOptionId: string | null }> {
    const client = this.getClient();
    const keys = roomKeys(roomId);
    const raw = await client.hgetall(keys.polls);
    if (!raw || !raw.id) {
      return { poll: null, myVoteOptionId: null };
    }

    let optionsMeta: Array<{ id: string; label: string }> = [];
    try {
      optionsMeta = JSON.parse(raw.optionsMeta || '[]');
    } catch {
      optionsMeta = [];
    }

    const options: LiveRoomPollOption[] = optionsMeta.map((o) => ({
      id: o.id,
      label: o.label,
      votes: Number(raw[`votes:${o.id}`]) || 0
    }));
    const totalVotes = options.reduce((sum, o) => sum + o.votes, 0);

    const poll: SerializedLivePoll = {
      id: raw.id,
      roomId: raw.roomId || roomId,
      question: raw.question || '',
      options,
      totalVotes,
      status: raw.status === 'closed' ? 'closed' : 'open',
      createdAt: Number(raw.createdAt) || 0,
      ...(raw.closedAt ? { closedAt: Number(raw.closedAt) } : {})
    };

    const myVoteOptionId = voterKey ? await client.hget(keys.pollVoters(raw.id), voterKey) : null;
    return { poll, myVoteOptionId: myVoteOptionId || null };
  }

  public async votePoll(
    roomId: string,
    pollId: string,
    voterKey: string,
    optionId: string
  ): Promise<{ ok: boolean; errorCode?: string; poll?: SerializedLivePoll | null }> {
    const client = this.getClient();
    const keys = roomKeys(roomId);

    const reply = (await client.eval(
      VOTE_POLL_LUA,
      2,
      keys.polls,
      keys.pollVoters(pollId),
      pollId,
      voterKey,
      optionId,
      String(LIVE_ROOM_STATE_TTL_SECONDS)
    )) as [number, string];

    const success = Number(reply?.[0]) === 1;
    if (!success) {
      return { ok: false, errorCode: String(reply?.[1] || 'VOTE_FAILED') };
    }

    const { poll } = await this.getActivePoll(roomId);
    return { ok: true, poll };
  }

  public async closePoll(roomId: string, pollId?: string): Promise<SerializedLivePoll | null> {
    const client = this.getClient();
    const keys = roomKeys(roomId);
    const activeId = await client.hget(keys.polls, 'id');
    if (!activeId) return null;
    if (pollId && activeId !== pollId) return null;

    const closedAt = Date.now();
    await client.hset(keys.polls, {
      status: 'closed',
      closedAt: String(closedAt)
    });
    await client.expire(keys.polls, LIVE_ROOM_STATE_TTL_SECONDS);
    const { poll } = await this.getActivePoll(roomId);
    return poll;
  }

  public async clearPoll(roomId: string): Promise<void> {
    const client = this.getClient();
    const keys = roomKeys(roomId);
    const pollId = await client.hget(keys.polls, 'id');
    const pipeline = client.pipeline();
    pipeline.del(keys.polls);
    if (pollId) {
      pipeline.del(keys.pollVoters(pollId));
    }
    await pipeline.exec();
  }

  public async cleanupRoom(roomId: string): Promise<void> {
    if (!this.isAvailable()) return;
    try {
      const client = this.getClient();
      const keys = roomKeys(roomId);
      const pollId = await client.hget(keys.polls, 'id').catch(() => null);
      const allKeys = [
        keys.settings,
        keys.banned,
        keys.participants,
        keys.counts,
        keys.sockets,
        keys.presence,
        keys.polls,
        ...(pollId ? [keys.pollVoters(pollId)] : [])
      ];
      await client.del(...allKeys);
    } catch (err: any) {
      logger.warn({ roomId, err: sanitizeRedisError(err) }, '[LiveRoomRedis] Cleanup warning');
    }
  }
}

export const liveRoomStore = new LiveRoomRedisStore();
