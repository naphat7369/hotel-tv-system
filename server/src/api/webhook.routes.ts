import { Router, Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import { connectedDevices } from '../websocket/socket';
import { clearGuestApps, pendingClearRooms } from '../services/adb.service';
import { IncidentService } from '../services/incident.service';
import fs from 'fs';
import path from 'path';

const router = Router();
export const prisma = new PrismaClient(); // Exported for easy mocking in tests

// Middleware to verify the API key
export const verifyApiKey = (req: Request, res: Response, next: Function) => {
  const apiKey = req.headers['x-api-key'];
  const expectedKey = process.env.WEBHOOK_API_KEY || 'default-secret-key-123';

  if (!apiKey || apiKey !== expectedKey) {
    return res.status(401).json({ error: 'Unauthorized: Invalid API Key' });
  }
  next();
};

router.use(verifyApiKey);

// Webhook: Handle new Check-in
router.post('/checkin', async (req: Request, res: Response) => {
  try {
    const rawPayload = JSON.stringify(req.body, null, 2);
    console.log('\n--- [Webhook] RAW PAYLOAD RECEIVED ---');
    console.log(rawPayload);
    console.log('--------------------------------------\n');
    
    // Save to file for easy viewing
    const logPath = path.join(__dirname, '../../webhook_payloads.log');
    const logEntry = `\n[${new Date().toISOString()}] CHECK-IN PAYLOAD:\n${rawPayload}\n------------------------\n`;
    fs.appendFileSync(logPath, logEntry);

    const payloadRoom = req.body.roomNumber || req.body.room;
    const payloadGuest = req.body.guestName || req.body.guest;
    const language = req.body.language || req.body.nation;
    const vipStatus = req.body.vipStatus || req.body.vip || req.body.VIP;
    const gender = req.body.gender || req.body.sex;
    const title = req.body.title || req.body.salutation || req.body.prefix;

    if (!payloadRoom) {
      return res.status(400).json({ error: 'roomNumber or room is required' });
    }

    // Ensure roomNumber is string for the TV Box deviceId match
    const roomNumber = String(payloadRoom);
    
    let guestName = payloadGuest ? String(payloadGuest).trim() : 'Guest';

    // Add title prefix if available and not already present
    if (guestName !== 'Guest') {
      let prefix = '';
      if (title) {
        prefix = String(title).trim();
      } else if (gender) {
        const g = String(gender).toLowerCase();
        if (g === 'm' || g === 'male') prefix = 'Mr.';
        else if (g === 'f' || g === 'female') prefix = 'Ms.';
      }
      
      if (prefix && !guestName.toLowerCase().startsWith(prefix.toLowerCase().replace('.', ''))) {
        // Ensure prefix ends with a dot if it's Mr or Ms
        if ((prefix === 'Mr' || prefix === 'Ms') && !prefix.endsWith('.')) prefix += '.';
        guestName = `${prefix} ${guestName}`;
      }
    }

    // If this is actually a Check-out payload (service: 'delete'), redirect to checkout logic
    if (req.body.service === 'delete') {
      console.log(`[Webhook] 'delete' service detected in /checkin route. Redirecting to checkout logic for Room: ${roomNumber}`);
      // We will handle checkout directly here to avoid duplicate code
      const hotel = await prisma.hotel.findFirst();
      if (hotel) {
        const room = await prisma.room.findFirst({
          where: { roomNumber: String(roomNumber), hotelId: hotel.id }
        });
        if (room) {
          const activeReservations = await prisma.reservation.findMany({
            where: { roomId: room.id, status: 'In-House' }
          });
          for (const resRecord of activeReservations) {
            await prisma.reservation.update({
              where: { id: resRecord.id },
              data: { status: 'Checked-Out', checkOut: new Date() }
            });
          }
        }
      }

      // Socket update & ADB Clear
      const io = req.app.get('io');
      if (io) {
        let clearedAny = false;
        // A room may have multiple TV boxes — notify and clear all of them
        for (const [targetDeviceId, device] of connectedDevices.entries()) {
          if (device.roomNumber !== String(roomNumber)) continue;
          const targetIp = device.ipAddress || null;

          io.to(`device_${targetDeviceId}`).emit('guest_update', {
            status: 'checked_out',
            guestName: null,
            guestTag: null,
          });
          console.log(`[Webhook] Sent guest_update(checked_out) to device_${targetDeviceId} (Room ${roomNumber})`);
          
          if (targetIp) {
            clearedAny = true;
            try {
              console.log(`[Webhook] Initiating ADB auto-clear for IP: ${targetIp}`);
              clearGuestApps(targetIp).then(() => {
                console.log(`[Webhook] Auto-clear finished for ${targetIp}.`);
              }).catch(err => console.error(`[Webhook Error] Auto-clear failed:`, err));
            } catch(e) {}
          }
        }
        if (!clearedAny) {
          pendingClearRooms.add(String(roomNumber));
        }
      }

      try {
        if (IncidentService.isEnabled()) {
          IncidentService.recordPmsActivity(true);
        }
      } catch {
        // Non-blocking fire-and-forget guard
      }

      return res.status(200).json({ message: 'Check-out (via delete service) processed successfully' });
    }

    console.log(`[Webhook] Check-in received for Room: ${roomNumber}, Guest: ${guestName || 'Unknown'}`);

    // Fetch the first active hotel
    const hotel = await prisma.hotel.findFirst();
    if (!hotel) {
      return res.status(500).json({ error: 'No active hotel found in the database.' });
    }

    // Find or create the room
    let room = await prisma.room.findFirst({
      where: { roomNumber: String(roomNumber), hotelId: hotel.id }
    });

    if (!room) {
      room = await prisma.room.create({
        data: {
          hotelId: hotel.id,
          roomNumber: String(roomNumber)
        }
      });
    }

    let checkOutDate: Date | undefined;
    if (req.body.checkout || req.body.expired) {
      checkOutDate = new Date(req.body.checkout || req.body.expired);
    }
    
    let checkInDate: Date = new Date();
    if (req.body.checkin) {
      checkInDate = new Date(req.body.checkin);
    }

    const reservationData = {
      hotelId: hotel.id,
      roomId: room.id,
      guestFirstName: guestName,
      guestLanguage: language,
      guestLoyaltyTier: vipStatus,
      status: 'In-House',
      checkIn: checkInDate,
      checkOut: checkOutDate
    };
    const activeReservation = await prisma.reservation.findFirst({
      where: { roomId: room.id, status: 'In-House' },
      orderBy: { createdAt: 'desc' }
    });

    // PMS re-sends "update" payloads for every in-house room every ~5 minutes.
    // Only wipe guest apps for a genuinely NEW guest; otherwise `pm clear` kills
    // whatever app (Netflix/YouTube) the current guest is watching.
    const normalizeName = (n: any) => String(n || '').trim().toLowerCase();
    const isNewGuest =
      !activeReservation ||
      normalizeName(activeReservation.guestFirstName) !== normalizeName(guestName);

    if (activeReservation) {
      await prisma.reservation.update({
        where: { id: activeReservation.id },
        data: reservationData
      });
    } else {
      await prisma.reservation.create({
        data: {
          hotelId: hotel.id,
          roomId: room.id,
          guestFirstName: guestName,
          guestLanguage: language,
          guestLoyaltyTier: vipStatus,
          status: 'In-House',
          checkIn: checkInDate,
          checkOut: checkOutDate
        }
      });
    }

    const io = req.app.get('io');
    if (io) {
      // Find all devices that match this room number (a room may have multiple TV boxes)
      let foundAny = false;
      for (const [targetDeviceId, device] of connectedDevices.entries()) {
        if (device.roomNumber !== String(roomNumber)) continue;
        foundAny = true;
        const targetIp = device.ipAddress || null;

        // Clear apps before showing new guest name to ensure privacy
        if (targetIp && isNewGuest) {
          try {
            console.log(`[Webhook] New Check-in! Initiating ADB auto-clear for IP: ${targetIp} to ensure clean state.`);
            clearGuestApps(targetIp).then(() => {
              console.log(`[Webhook] Auto-clear finished for ${targetIp}.`);
            }).catch(err => console.error(`[Webhook Error] Auto-clear failed:`, err));
          } catch(e) {}
        }
        
        io.to(`device_${targetDeviceId}`).emit('guest_update', {
          status: 'checked_in',
          guestName,
          guestTag: vipStatus // Mapping vipStatus to guestTag for the TV frontend
        });
        console.log(`[Webhook] Sent guest_update(checked_in) to device_${targetDeviceId} (Room ${roomNumber})`);
      }

      if (!foundAny && isNewGuest) {
        pendingClearRooms.add(String(roomNumber));
        console.log(`[Webhook Warning] TV for room ${roomNumber} is currently offline. Queued pending auto-clear for when it wakes up.`);
      }
      if (!isNewGuest) {
        console.log(`[Webhook] Room ${roomNumber}: same in-house guest (update), skipped ADB auto-clear.`);
      }
    }

    try {
      if (IncidentService.isEnabled()) {
        IncidentService.recordPmsActivity(true);
      }
    } catch {
      // Non-blocking fire-and-forget guard
    }

    res.status(200).json({ message: 'Check-in processed successfully' });
  } catch (error: any) {
    console.error('[Webhook] Check-in Error:', error);
    try {
      if (IncidentService.isEnabled()) {
        IncidentService.recordPmsActivity(false, error?.message || 'Check-in webhook error');
      }
    } catch {
      // Non-blocking fire-and-forget guard
    }
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Webhook: Handle new Check-out
router.post('/checkout', async (req: Request, res: Response) => {
  try {
    const rawPayload = JSON.stringify(req.body, null, 2);
    const logPath = path.join(__dirname, '../../webhook_payloads.log');
    const logEntry = `\n[${new Date().toISOString()}] CHECK-OUT PAYLOAD:\n${rawPayload}\n------------------------\n`;
    fs.appendFileSync(logPath, logEntry);

    const payloadRoom = req.body.roomNumber || req.body.room;

    if (!payloadRoom) {
      return res.status(400).json({ error: 'roomNumber or room is required' });
    }

    const roomNumber = String(payloadRoom);

    console.log(`[Webhook] Check-out received for Room: ${roomNumber}`);

    const hotel = await prisma.hotel.findFirst();
    if (!hotel) {
      return res.status(500).json({ error: 'No active hotel found in the database.' });
    }

    const room = await prisma.room.findFirst({
      where: { roomNumber: String(roomNumber), hotelId: hotel.id }
    });

    if (room) {
      // Find active reservation for this room
      const activeReservations = await prisma.reservation.findMany({
        where: { roomId: room.id, status: 'In-House' }
      });

      // Update to Checked-Out
      for (const resRecord of activeReservations) {
        await prisma.reservation.update({
          where: { id: resRecord.id },
          data: { status: 'Checked-Out', checkOut: new Date() }
        });
      }
    }

    const io = req.app.get('io');
    if (io) {
      // Find all devices that match this room number (a room may have multiple TV boxes)
      let foundAny = false;
      for (const [targetDeviceId, device] of connectedDevices.entries()) {
        if (device.roomNumber !== String(roomNumber)) continue;
        foundAny = true;
        const targetIp = device.ipAddress || null;

        io.to(`device_${targetDeviceId}`).emit('guest_update', {
          status: 'checked_out',
          guestName: null,
          guestTag: null,
        });
        console.log(`[Webhook] Sent guest_update(checked_out) to device_${targetDeviceId} (Room ${roomNumber})`);
        
        if (targetIp) {
          try {
            console.log(`[Webhook] Initiating ADB auto-clear for IP: ${targetIp}`);
            clearGuestApps(targetIp).then(() => {
              console.log(`[Webhook] Auto-clear finished for ${targetIp}.`);
            }).catch(err => console.error(`[Webhook Error] Auto-clear failed:`, err));
          } catch(e) {}
        }
      }

      if (!foundAny) {
        pendingClearRooms.add(String(roomNumber));
        console.log(`[Webhook Warning] TV for room ${roomNumber} is currently offline. Queued pending auto-clear for when it wakes up.`);
      }
    }

    try {
      if (IncidentService.isEnabled()) {
        IncidentService.recordPmsActivity(true);
      }
    } catch {
      // Non-blocking fire-and-forget guard
    }

    res.status(200).json({ message: 'Check-out processed successfully' });
  } catch (error: any) {
    console.error('[Webhook] Check-out Error:', error);
    try {
      if (IncidentService.isEnabled()) {
        IncidentService.recordPmsActivity(false, error?.message || 'Check-out webhook error');
      }
    } catch {
      // Non-blocking fire-and-forget guard
    }
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
