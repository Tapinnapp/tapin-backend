import { logger } from '../middleware/logger';
import * as fs from 'fs';

let initialized = false;

function initFirebase() {
  if (initialized) return;
  try {
    const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
    if (!serviceAccountPath || !fs.existsSync(serviceAccountPath)) {
      logger.warn('Firebase service account not found');
      return;
    }
    const serviceAccount = JSON.parse(fs.readFileSync(serviceAccountPath, 'utf8'));
    const { initializeApp, cert } = require('firebase-admin/app');
    const { getMessaging } = require('firebase-admin/messaging');
    initializeApp({ credential: cert(serviceAccount) });
    initialized = true;
    logger.info('Firebase Admin initialized');
  } catch (err) {
    logger.error('Failed to initialize Firebase Admin', err);
  }
}

export async function sendTapInNotification(
  fcmToken: string,
  artistName: string,
  trackName: string,
  roomName: string
): Promise<boolean> {
  initFirebase();
  if (!initialized) return false;

  try {
    const { getMessaging } = require('firebase-admin/messaging');
    await getMessaging().send({
      token: fcmToken,
      notification: {
        title: 'An artist is Tapping In with you!',
        body: `${artistName} wants to connect while you listen to ${trackName}`,
      },
      webpush: {
        notification: {
          title: 'An artist is Tapping In with you!',
          body: `${artistName} wants to connect while you listen to ${trackName}`,
          requireInteraction: true,
        },
        fcmOptions: {
          link: 'http://localhost:3001',
        },
      },
    });
    logger.info('Push notification sent', { fcmToken: fcmToken.slice(0, 20) });
    return true;
  } catch (err: any) {
    logger.error('Failed to send push notification', { message: err.message, code: err.code });
    return false;
  }
}