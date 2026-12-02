import cron from 'node-cron';
import { PrismaClient } from '@prisma/client';
import { emitBroadcastShow, handleBroadcastStopped } from './broadcastTarget.service';

const prisma = new PrismaClient();
const MOCK_HOTEL_ID = '123e4567-e89b-12d3-a456-426614174000';

// Keep track of what is currently shown to avoid spamming the TVs
// Map of broadcastId -> isCurrentlyShown
const shownBroadcasts = new Map<string, boolean>();

/** Mark a broadcast as already delivered (e.g. sent immediately by /send). */
export const markBroadcastShown = (id: string) => shownBroadcasts.set(id, true);
export const forgetBroadcastShown = (id: string) => shownBroadcasts.delete(id);

export const initBroadcastCron = (io: any) => {
  // Run every minute
  cron.schedule('* * * * *', async () => {
    try {
      const now = new Date();
      
      const activeBroadcasts = await prisma.activeBroadcast.findMany({
        where: {
          hotelId: MOCK_HOTEL_ID,
          isActive: true
        }
      });

      for (const broadcast of activeBroadcasts) {
        const start = broadcast.startTime ? new Date(broadcast.startTime) : null;
        const end = broadcast.endTime ? new Date(broadcast.endTime) : null;
        
        const shouldStartNow = !start || start <= now;
        const isEnded = end && end <= now;

        if (isEnded) {
          // It's time to stop this broadcast
          await prisma.activeBroadcast.update({
            where: { id: broadcast.id },
            data: { isActive: false }
          });
          
          // Hide on its target TVs and restore the newest running marquee there
          await handleBroadcastStopped(io, prisma, MOCK_HOTEL_ID, broadcast);
          
          shownBroadcasts.delete(broadcast.id);
          console.log(`[Broadcast Cron] Stopped broadcast ${broadcast.id}`);
        } else if (shouldStartNow) {
          // If we haven't shown it yet, or the server restarted and we lost state
          if (!shownBroadcasts.get(broadcast.id)) {
            // Deliver only to the target TVs (all / floor / room / group)
            await emitBroadcastShow(io, prisma, MOCK_HOTEL_ID, broadcast);
            
            shownBroadcasts.set(broadcast.id, true);
            console.log(`[Broadcast Cron] Triggered broadcast ${broadcast.id}`);
          }
        }
      }
    } catch (error) {
      console.error('[Broadcast Cron] Error processing schedules:', error);
    }
  });
};
