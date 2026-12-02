import { PrismaClient } from '@prisma/client';

export interface BroadcastTargetInput {
  target?: string | null;
  targetRoom?: string | null;
  targetFloor?: number | string | null;
  targetGroupId?: string | null;
}

/**
 * Normalise a list of room numbers: trim, de-duplicate, drop empties,
 * and expand simple ranges such as "1801-1816".
 */
export function normalizeRoomNumbers(input: unknown): string[] {
  const raw: string[] = Array.isArray(input)
    ? input.map(v => String(v))
    : typeof input === 'string'
      ? input.split(/[,\s\n]+/)
      : [];

  const out = new Set<string>();
  for (const token of raw) {
    const t = token.trim();
    if (!t) continue;
    const range = t.match(/^(\d+)\s*-\s*(\d+)$/);
    if (range) {
      const from = parseInt(range[1], 10);
      const to = parseInt(range[2], 10);
      if (to >= from && to - from <= 500) {
        const width = range[1].length;
        for (let n = from; n <= to; n++) out.add(String(n).padStart(width, '0'));
        continue;
      }
    }
    out.add(t);
  }
  return Array.from(out).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

/** Parse a comma separated targetRoom value ("101, 102") into a list. */
function parseRoomList(targetRoom?: string | null): string[] {
  return normalizeRoomNumbers(targetRoom || '');
}

/**
 * Resolve the Prisma `room` filter for a broadcast target.
 * Returns `null` when the broadcast targets all rooms.
 */
export async function resolveRoomFilter(prisma: PrismaClient, input: BroadcastTargetInput): Promise<any | null> {
  const target = input.target || 'all';

  if (target === 'room') {
    const rooms = parseRoomList(input.targetRoom);
    return { roomNumber: { in: rooms } };
  }
  if (target === 'floor' && input.targetFloor !== null && input.targetFloor !== undefined && input.targetFloor !== '') {
    return { floor: typeof input.targetFloor === 'number' ? input.targetFloor : parseInt(String(input.targetFloor), 10) };
  }
  if (target === 'group') {
    const group = input.targetGroupId
      ? await prisma.roomGroup.findUnique({ where: { id: input.targetGroupId } })
      : null;
    return { roomNumber: { in: group?.roomNumbers ?? [] } };
  }
  return null;
}

/**
 * Resolve the device IDs (DB uuid) that a broadcast should reach.
 * Returns `null` for "all".
 */
export async function resolveTargetDeviceIds(
  prisma: PrismaClient,
  hotelId: string,
  input: BroadcastTargetInput
): Promise<string[] | null> {
  const roomFilter = await resolveRoomFilter(prisma, input);
  if (roomFilter === null) return null;

  const devices = await prisma.device.findMany({
    where: { hotelId, room: roomFilter },
    select: { id: true }
  });
  return devices.map(d => d.id);
}

// ─────────────────────────────────────────────────────────────
// Targeted Socket.IO delivery
// Each TV socket joins room `device_<boxSerial>` on register_device,
// so targeted broadcasts are emitted only to those rooms. The TV portal
// does not filter by target itself, so delivery MUST be scoped here.
// ─────────────────────────────────────────────────────────────

export interface BroadcastRecord extends BroadcastTargetInput {
  id: string;
  message: string;
  type: string;
  createdAt?: Date;
}

/** Box serials (socket room ids) a broadcast targets. `null` = every TV. */
export async function resolveTargetSerials(
  prisma: PrismaClient,
  hotelId: string,
  input: BroadcastTargetInput
): Promise<string[] | null> {
  const roomFilter = await resolveRoomFilter(prisma, input);
  if (roomFilter === null) return null;
  const devices = await prisma.device.findMany({
    where: { hotelId, room: roomFilter },
    select: { boxSerial: true }
  });
  return devices.map(d => d.boxSerial);
}

/** Emit an event either to all TVs (serials = null) or only to the given TVs. */
export function emitToSerials(io: any, serials: string[] | null, event: string, payload: any) {
  if (serials === null) {
    io.emit(event, payload);
  } else if (serials.length > 0) {
    io.to(serials.map(s => `device_${s}`)).emit(event, payload);
  }
}

function showPayload(b: BroadcastRecord, deviceIds: string[] | null, speed?: number) {
  return {
    id: b.id,
    message: b.message,
    type: b.type,
    ...(speed ? { speed } : {}),
    targetDeviceIds: deviceIds
  };
}

/** Show a broadcast on its target TVs only. Returns number of targeted TVs (null = all). */
export async function emitBroadcastShow(
  io: any,
  prisma: PrismaClient,
  hotelId: string,
  b: BroadcastRecord,
  speed?: number
): Promise<number | null> {
  const serials = await resolveTargetSerials(prisma, hotelId, b);
  const deviceIds = serials === null ? null : await resolveTargetDeviceIds(prisma, hotelId, b);
  emitToSerials(io, serials, b.type === 'alert' ? 'show_modal' : 'show_marquee', showPayload(b, deviceIds, speed));
  return serials === null ? null : serials.length;
}

const intersect = (a: string[] | null, b: string[] | null): string[] | null => {
  if (a === null) return b;
  if (b === null) return a;
  const set = new Set(b);
  return a.filter(x => set.has(x));
};

/**
 * Called after a broadcast has been stopped/deleted (already inactive or removed in DB).
 * Hides it on its target TVs, then restores the newest still-running marquee
 * for each affected TV. Alerts are not re-popped.
 */
export async function handleBroadcastStopped(io: any, prisma: PrismaClient, hotelId: string, stopped: BroadcastRecord) {
  const stoppedSerials = await resolveTargetSerials(prisma, hotelId, stopped);

  if (stopped.type === 'alert') {
    emitToSerials(io, stoppedSerials, 'hide_modal', { id: stopped.id });
    return;
  }

  emitToSerials(io, stoppedSerials, 'hide_marquee', { id: stopped.id });

  const now = new Date();
  const stillRunning = await prisma.activeBroadcast.findMany({
    where: {
      hotelId,
      isActive: true,
      id: { not: stopped.id },
      type: { not: 'alert' },
      OR: [{ startTime: null }, { startTime: { lte: now } }],
      AND: [{ OR: [{ endTime: null }, { endTime: { gt: now } }] }]
    },
    orderBy: { createdAt: 'asc' } // oldest first so the newest wins on each TV
  });

  for (const b of stillRunning) {
    const serials = await resolveTargetSerials(prisma, hotelId, b);
    const recipients = intersect(stoppedSerials, serials);
    emitToSerials(io, recipients, 'show_marquee', showPayload(b, recipients));
  }
}

/**
 * On TV (re)connect: send the newest running marquee and newest running alert
 * that target this TV.
 */
export async function sendActiveBroadcastsToDevice(socket: any, prisma: PrismaClient, hotelId: string, boxSerial: string) {
  const now = new Date();
  const running = await prisma.activeBroadcast.findMany({
    where: {
      hotelId,
      isActive: true,
      OR: [{ startTime: null }, { startTime: { lte: now } }],
      AND: [{ OR: [{ endTime: null }, { endTime: { gt: now } }] }]
    },
    orderBy: { createdAt: 'desc' }
  });

  let sentMarquee = false;
  let sentAlert = false;
  for (const b of running) {
    const isAlert = b.type === 'alert';
    if ((isAlert && sentAlert) || (!isAlert && sentMarquee)) continue;
    const serials = await resolveTargetSerials(prisma, hotelId, b);
    if (serials !== null && !serials.includes(boxSerial)) continue;
    socket.emit(isAlert ? 'show_modal' : 'show_marquee', { id: b.id, message: b.message, type: b.type });
    if (isAlert) sentAlert = true; else sentMarquee = true;
    if (sentAlert && sentMarquee) break;
  }
}
