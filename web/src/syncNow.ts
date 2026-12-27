import { api, formatError } from './api.js';
import { toastError, toastSuccess } from './components/index.js';

/** Fetches the latest from Instagram and says what changed. Sends nothing. */
export async function syncFromInstagram(): Promise<void> {
  try {
    const { newComments, alreadyAnswered, failedReels } = await api.syncNow();
    const found = `${String(newComments)} new, ${String(alreadyAnswered)} already answered`;
    if (failedReels > 0) {
      toastError(`Synced with problems: ${found}`, `${String(failedReels)} reel(s) could not be read.`);
    } else {
      toastSuccess(`Synced from Instagram: ${found}`);
    }
  } catch (error) {
    toastError(formatError(error), 'Nothing was sent. Try Sync again.');
  }
}
