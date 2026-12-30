import { initializeApp, getApps, getApp, cert, type AppOptions } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import defaultFirebaseConfig from '../../firebase-applet-config.json';

let hasServiceAccountCredential = false;

function buildAdminOptions(): AppOptions {
  const rawProjectId = (process.env['FIREBASE_PROJECT_ID'] ?? '').trim();
  const projectId = /^[a-z][a-z0-9-]{4,29}$/i.test(rawProjectId)
    ? rawProjectId
    : defaultFirebaseConfig.projectId;
  const serviceAccountRaw = process.env['FIREBASE_SERVICE_ACCOUNT'];
  if (serviceAccountRaw && serviceAccountRaw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(serviceAccountRaw);
      if (parsed && typeof parsed.client_email === 'string' && typeof parsed.private_key === 'string') {
        hasServiceAccountCredential = true;
        return {
          credential: cert(parsed),
          projectId: typeof parsed.project_id === 'string' && parsed.project_id ? parsed.project_id : projectId,
        };
      }
    } catch (err) {
      console.error('Failed to parse FIREBASE_SERVICE_ACCOUNT JSON, falling back to projectId:', err);
    }
  }
  return { projectId };
}

const adminApp = getApps().length ? getApp() : initializeApp(buildAdminOptions());

export const hasFirebaseServiceAccount = hasServiceAccountCredential;
export const adminAuth = getAuth(adminApp);
