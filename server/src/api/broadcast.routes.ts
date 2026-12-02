import { Router, Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import { emitBroadcastShow, handleBroadcastStopped } from '../services/broadcastTarget.service';
import { markBroadcastShown, forgetBroadcastShown } from '../services/broadcast.cron';

const prisma = new PrismaClient();
const router = Router();

// Middleware to mock hotelId for now since there's no auth
const MOCK_HOTEL_ID = '123e4567-e89b-12d3-a456-426614174000';

// GET /api/v1/broadcast/messages
// Get all saved custom messages
router.get('/messages', async (req: Request, res: Response) => {
  try {
    const messages = await (prisma as any).savedMessage.findMany({
      where: { hotelId: MOCK_HOTEL_ID },
      orderBy: { createdAt: 'desc' }
    });
    res.status(200).json(messages);
  } catch (error) {
    console.error('Error fetching saved messages:', error);
    res.status(500).json({ error: 'Failed to fetch saved messages' });
  }
});

// POST /api/v1/broadcast/messages
// Save a custom message for future use
router.post('/messages', async (req: Request, res: Response) => {
  try {
    const { message, type } = req.body;
    
    if (!message) {
      return res.status(400).json({ error: 'Message content is required' });
    }

    const newMessage = await (prisma as any).savedMessage.create({
      data: {
        hotelId: MOCK_HOTEL_ID,
        message,
        type: type || 'custom'
      }
    });
    
    res.status(201).json(newMessage);
  } catch (error) {
    console.error('Error saving message:', error);
    res.status(500).json({ error: 'Failed to save message' });
  }
});

// DELETE /api/v1/broadcast/messages/:id
// Delete a saved message
router.delete('/messages/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    await (prisma as any).savedMessage.delete({ where: { id } });
    res.status(200).json({ success: true });
  } catch (error) {
    console.error('Error deleting message:', error);
    res.status(500).json({ error: 'Failed to delete message' });
  }
});

// GET /api/v1/broadcast/active
// Get all active and scheduled broadcasts
router.get('/active', async (req: Request, res: Response) => {
  try {
    const broadcasts = await (prisma as any).activeBroadcast.findMany({
      where: { hotelId: MOCK_HOTEL_ID },
      orderBy: { createdAt: 'desc' }
    });
    res.status(200).json(broadcasts);
  } catch (error) {
    console.error('Error fetching active broadcasts:', error);
    res.status(500).json({ error: 'Failed to fetch active broadcasts' });
  }
});

// DELETE /api/v1/broadcast/active/:id
// Stop/Delete an active or scheduled broadcast
router.delete('/active/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    
    // Get the broadcast before deleting
    const broadcast = await (prisma as any).activeBroadcast.findUnique({ where: { id } });
    if (!broadcast) {
      return res.status(404).json({ error: 'Broadcast not found' });
    }

    // Delete it
    await (prisma as any).activeBroadcast.delete({ where: { id } });
    
    // Hide it on its target TVs only (if it was on screen), and restore the
    // newest still-running marquee on those TVs.
    const io = req.app.get('io');
    const now = new Date();
    const wasRunning = broadcast.isActive
      && (!broadcast.startTime || new Date(broadcast.startTime) <= now)
      && (!broadcast.endTime || new Date(broadcast.endTime) > now);
    if (io && wasRunning) {
      await handleBroadcastStopped(io, prisma, MOCK_HOTEL_ID, broadcast);
    }
    forgetBroadcastShown(id);

    res.status(200).json({ success: true });
  } catch (error) {
    console.error('Error deleting active broadcast:', error);
    res.status(500).json({ error: 'Failed to delete active broadcast' });
  }
});

// POST /api/v1/broadcast/send
// Send or Schedule a broadcast message
router.post('/send', async (req: Request, res: Response) => {
  try {
    const { type, speed, message, target, targetRoom, targetFloor, targetGroupId, startTime, endTime } = req.body;
    
    if (!message) {
      return res.status(400).json({ error: 'Message content is required' });
    }

    if (target === 'room' && !String(targetRoom || '').trim()) {
      return res.status(400).json({ error: 'Please specify at least one room' });
    }

    if (target === 'group') {
      if (!targetGroupId) {
        return res.status(400).json({ error: 'Please select a room group' });
      }
      const group = await prisma.roomGroup.findUnique({ where: { id: targetGroupId } });
      if (!group) {
        return res.status(404).json({ error: 'Room group not found' });
      }
      if (group.roomNumbers.length === 0) {
        return res.status(400).json({ error: `Room group "${group.name}" has no rooms` });
      }
    }

    // Save to ActiveBroadcast
    const activeBroadcast = await (prisma as any).activeBroadcast.create({
      data: {
        hotelId: MOCK_HOTEL_ID,
        message,
        type: type || 'default',
        target: target || 'all',
        targetRoom: target === 'room' ? targetRoom : null,
        targetFloor: target === 'floor' ? parseInt(targetFloor) : null,
        targetGroupId: target === 'group' ? targetGroupId : null,
        startTime: startTime ? new Date(startTime) : null,
        endTime: endTime ? new Date(endTime) : null,
        isActive: true
      }
    });

    // Check if it should be broadcasted immediately
    const now = new Date();
    const start = activeBroadcast.startTime ? new Date(activeBroadcast.startTime) : null;
    const end = activeBroadcast.endTime ? new Date(activeBroadcast.endTime) : null;
    
    const shouldStartNow = !start || start <= now;
    const isNotEnded = !end || end > now;

    let targetedDevices: number | null = null;
    if (shouldStartNow && isNotEnded) {
      // Deliver via Socket.IO to the target TVs only
      const io = req.app.get('io');
      if (io) {
        targetedDevices = await emitBroadcastShow(io, prisma, MOCK_HOTEL_ID, activeBroadcast, speed);
        markBroadcastShown(activeBroadcast.id); // prevent the cron from re-sending it
      }
    }
    
    res.status(200).json({ 
      success: true, 
      targetedDevices, 
      message: shouldStartNow && isNotEnded ? 'Broadcast sent' : 'Broadcast scheduled', 
      broadcast: activeBroadcast
    });

  } catch (error) {
    console.error('Error sending broadcast:', error);
    res.status(500).json({ error: 'Failed to send broadcast' });
  }
});

export default router;
