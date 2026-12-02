import { Router, Request, Response } from 'express';
import os from 'os';
import { connectedDevices, broadcastDeviceList } from '../websocket/socket';
import { wakeDeviceById } from '../services/wol.service';
import { rebootDevice } from '../services/adb.service';
import { PrismaClient } from '@prisma/client';
import { normalizeRoomNumbers } from '../services/broadcastTarget.service';

const router = Router();
const prisma = new PrismaClient();

// Maximum number of TV boxes that can share the same room number
const MAX_DEVICES_PER_ROOM = 2;

// Helper to get the actual LAN IP of the Node.js server
function getLocalIpAddress() {
  if (process.env.SERVER_IP) {
    return process.env.SERVER_IP;
  }
  const interfaces = os.networkInterfaces();
  for (const devName in interfaces) {
    const iface = interfaces[devName];
    if (iface) {
      for (let i = 0; i < iface.length; i++) {
        const alias = iface[i];
        if (alias.family === 'IPv4' && alias.address !== '127.0.0.1' && !alias.internal) {
          return alias.address;
        }
      }
    }
  }
  return '127.0.0.1';
}

// Get list of all known devices and their status
router.get('/devices', async (req: Request, res: Response) => {
  try {
    const dbDevices = await prisma.device.findMany({
      include: { room: true },
      orderBy: { registeredAt: 'desc' }
    });

    const devicesList = dbDevices.map(dbDevice => {
      // Find in-memory device to get transient properties like socketId, wifiSignal, deviceName if needed
      // But we mostly rely on DB now
      const inMemory = connectedDevices.get(dbDevice.boxSerial);

      return {
        deviceId: dbDevice.boxSerial,
        isOnline: inMemory ? inMemory.isOnline : dbDevice.isOnline,
        lastSeen: inMemory?.lastSeen || (dbDevice.lastSeen ? dbDevice.lastSeen.toISOString() : null),
        ipAddress: inMemory?.ipAddress || dbDevice.ipAddress || undefined,
        macAddress: inMemory?.macAddress || dbDevice.macAddress || undefined,
        wifiSignal: inMemory?.wifiSignal,
        socketId: inMemory?.socketId,
        roomNumber: inMemory?.roomNumber || dbDevice.room?.roomNumber || undefined,
        deviceName: inMemory?.deviceName || dbDevice.deviceName || undefined
      };
    });

    res.json(devicesList);
  } catch (error) {
    console.error('[MDM] Error fetching devices from DB:', error);
    res.status(500).json({ error: 'Failed to fetch devices' });
  }
});

// Send an MDM command to a specific device
router.post('/devices/:id/command', async (req: Request, res: Response) => {
  const { id } = req.params;
  let { command, payload } = req.body;

  const io = req.app.get('io');
  if (!io) {
    return res.status(500).json({ error: 'WebSocket server not initialized' });
  }

  // Intercept install_apk to prepend the exact LAN IP so the TV Box can reach the server
  if (command === 'install_apk' && payload && payload.url) {
    if (payload.url.startsWith('/')) {
      const ip = getLocalIpAddress();
      const port = process.env.PORT || 3000;
      payload.url = `http://${ip}:${port}${payload.url}`;
    }
  }

  // Handle specific hardware/network commands
  if (command === 'screen_on') {
    await wakeDeviceById(id);
  } else if (command === 'set_device_name') {
    const newName = String(payload?.name || '').trim();
    if (!newName) {
      return res.status(400).json({ error: 'Device name is required' });
    }
    const device = connectedDevices.get(id);
    if (device && device.ipAddress) {
      const { setDeviceName } = require('../services/adb.service');
      await setDeviceName(device.ipAddress, newName);
      // Save in memory
      device.deviceName = newName;
      connectedDevices.set(id, device);
    }
    // Persist device name in DB so it survives server restarts
    try {
      await prisma.device.update({
        where: { boxSerial: id },
        data: { deviceName: newName }
      });
    } catch (dbErr) {
      console.error('[MDM Error] Failed to persist device name in DB:', dbErr);
    }
    // Broadcast full merged device list to CMS
    await broadcastDeviceList(io);
  } else if (command === 'set_room_number') {
    const targetRoomNumber = String(payload?.roomNumber || '').trim();

    if (targetRoomNumber && targetRoomNumber !== 'Unassigned') {
      // A room may have up to MAX_DEVICES_PER_ROOM TV boxes (e.g. bedroom + living room).
      // Collect other devices already assigned to this room (excluding this device itself).
      const otherDevices = new Set<string>();

      // 1. Check connected devices in memory
      for (const [existingDeviceId, existingDevice] of connectedDevices.entries()) {
        if (existingDeviceId !== id && existingDevice.roomNumber === targetRoomNumber) {
          otherDevices.add(existingDeviceId);
        }
      }

      // 2. Check Database records (to cover offline devices as well)
      try {
        const dbDevices = await prisma.device.findMany({
          where: {
            boxSerial: { not: id },
            room: { roomNumber: targetRoomNumber }
          },
          select: { boxSerial: true }
        });
        for (const d of dbDevices) otherDevices.add(d.boxSerial);
      } catch (err) {
        console.error('[MDM Error] Error checking room conflict in DB:', err);
      }

      if (otherDevices.size >= MAX_DEVICES_PER_ROOM) {
        const assigned = Array.from(otherDevices).join(', ');
        console.warn(`[MDM Warning] Cannot set room ${targetRoomNumber} for ${id}: Room already has ${otherDevices.size} device(s): ${assigned}`);
        return res.status(400).json({
          error: `Cannot assign: Room ${targetRoomNumber} already has the maximum of ${MAX_DEVICES_PER_ROOM} devices (${assigned})`
        });
      }
    }

    // Persist room assignment to Database immediately
    try {
      let roomId: string | null = null;
      if (targetRoomNumber && targetRoomNumber !== 'Unassigned') {
        const hotel = await prisma.hotel.findFirst();
        const hotelId = hotel?.id || '123e4567-e89b-12d3-a456-426614174000';
        let room = await prisma.room.findFirst({
          where: { roomNumber: targetRoomNumber, hotelId }
        });
        if (!room) {
          room = await prisma.room.create({
            data: { roomNumber: targetRoomNumber, hotelId }
          });
        }
        roomId = room.id;
      }
      await prisma.device.update({
        where: { boxSerial: id },
        data: { roomId }
      });
    } catch (dbErr) {
      console.error('[MDM Error] Failed to persist room number in DB:', dbErr);
    }

    const device = connectedDevices.get(id);
    if (device) {
      device.roomNumber = payload.roomNumber;
      connectedDevices.set(id, device);
      // Broadcast update immediately to CMS
      const devicesList = Array.from(connectedDevices.values());
      io.emit('device_status_update', devicesList);
    }
  } else if (command === 'reboot') {
    const device = connectedDevices.get(id);
    if (device && device.ipAddress) {
      const { rebootDevice } = require('../services/adb.service');
      await rebootDevice(device.ipAddress);
      return res.json({ status: 'success', message: `Reboot command sent to ${id} via ADB` });
    } else {
      return res.status(400).json({ error: `Cannot reboot: IP address for device ${id} is missing` });
    }
  }

  // For all other software commands (reload UI, clear cache, messages), emit via WebSocket
  io.to(`device_${id}`).emit('mdm_command', { command, payload });
  
  console.log(`[MDM] Sent command '${command}' to device ${id}`);
  res.json({ status: 'success', message: `Command ${command} dispatched to ${id}` });
});

// Delete a device record from the database
router.delete('/devices/:serial', async (req: Request, res: Response) => {
  const { serial } = req.params;
  try {
    const device = await prisma.device.findUnique({ where: { boxSerial: serial } });
    if (!device) {
      return res.status(404).json({ error: `Device ${serial} not found` });
    }
    const live = connectedDevices.get(serial);
    if (live && live.isOnline) {
      return res.status(409).json({ error: 'Only offline devices can be deleted' });
    }
    // Remove dependent records first to avoid foreign key errors
    await prisma.$transaction([
      prisma.usageEvent.deleteMany({ where: { deviceId: device.id } }),
      prisma.deviceCommand.deleteMany({ where: { deviceId: device.id } }),
      prisma.device.delete({ where: { id: device.id } })
    ]);
    // Also remove from in-memory map
    connectedDevices.delete(serial);
    console.log(`[MDM] Deleted device ${serial} from DB`);
    res.json({ status: 'success', message: `Device ${serial} deleted` });
  } catch (error) {
    console.error('[MDM] Error deleting device:', error);
    res.status(500).json({ error: `Failed to delete device ${serial}` });
  }
});

// ─────────────────────────────────────────────────────────────
// Room Groups — named sets of rooms used as Broadcast targets
// ─────────────────────────────────────────────────────────────
const ROOM_GROUP_HOTEL_ID = '123e4567-e89b-12d3-a456-426614174000';

// List all room groups
router.get('/room-groups', async (_req: Request, res: Response) => {
  try {
    const groups = await prisma.roomGroup.findMany({
      where: { hotelId: ROOM_GROUP_HOTEL_ID },
      orderBy: { name: 'asc' }
    });
    res.json(groups);
  } catch (error) {
    console.error('[MDM] Error fetching room groups:', error);
    res.status(500).json({ error: 'Failed to fetch room groups' });
  }
});

// Create a room group
router.post('/room-groups', async (req: Request, res: Response) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Group name is required' });
  try {
    const group = await prisma.roomGroup.create({
      data: {
        hotelId: ROOM_GROUP_HOTEL_ID,
        name,
        description: req.body?.description ? String(req.body.description).trim() : null,
        color: req.body?.color ? String(req.body.color) : null,
        roomNumbers: normalizeRoomNumbers(req.body?.roomNumbers)
      }
    });
    res.status(201).json(group);
  } catch (error: any) {
    if (error?.code === 'P2002') {
      return res.status(409).json({ error: `Group "${name}" already exists` });
    }
    console.error('[MDM] Error creating room group:', error);
    res.status(500).json({ error: 'Failed to create room group' });
  }
});

// Update a room group (name / description / color / rooms)
router.put('/room-groups/:id', async (req: Request, res: Response) => {
  const { id } = req.params;
  const data: any = {};
  if (req.body?.name !== undefined) {
    const name = String(req.body.name).trim();
    if (!name) return res.status(400).json({ error: 'Group name is required' });
    data.name = name;
  }
  if (req.body?.description !== undefined) data.description = req.body.description ? String(req.body.description).trim() : null;
  if (req.body?.color !== undefined) data.color = req.body.color ? String(req.body.color) : null;
  if (req.body?.roomNumbers !== undefined) data.roomNumbers = normalizeRoomNumbers(req.body.roomNumbers);
  try {
    const group = await prisma.roomGroup.update({ where: { id }, data });
    res.json(group);
  } catch (error: any) {
    if (error?.code === 'P2025') return res.status(404).json({ error: 'Group not found' });
    if (error?.code === 'P2002') return res.status(409).json({ error: `Group "${data.name}" already exists` });
    console.error('[MDM] Error updating room group:', error);
    res.status(500).json({ error: 'Failed to update room group' });
  }
});

// Delete a room group
router.delete('/room-groups/:id', async (req: Request, res: Response) => {
  const { id } = req.params;
  try {
    const inUse = await prisma.activeBroadcast.count({
      where: { target: 'group', targetGroupId: id, isActive: true }
    });
    if (inUse > 0) {
      return res.status(409).json({ error: `This group is used by ${inUse} active/scheduled broadcast(s). Stop them first.` });
    }
    await prisma.roomGroup.delete({ where: { id } });
    res.json({ status: 'success' });
  } catch (error: any) {
    if (error?.code === 'P2025') return res.status(404).json({ error: 'Group not found' });
    console.error('[MDM] Error deleting room group:', error);
    res.status(500).json({ error: 'Failed to delete room group' });
  }
});

export default router;
