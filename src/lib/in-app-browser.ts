/**
 * Browsers built into other apps, such as the ones that open links in
 * Instagram or Facebook. Many of them ignore downloads without a word, so the
 * editor offers to share the file there instead.
 */

import { isIos } from "./ios-zoom";

type Device = Pick<Navigator, "userAgent" | "platform" | "maxTouchPoints"> & {
  /** Safari only: opened from the home screen, where downloads work. */
  standalone?: boolean;
};

const KNOWN_APPS =
  /\b(FBAN|FBAV|FB_IAB|Instagram|Line\/|MicroMessenger|Snapchat|musical_ly|BytedanceWebview|LinkedInApp|Pinterest|Twitter)/;

export function isInAppBrowser(device: Device = navigator): boolean {
  const { userAgent } = device;
  if (KNOWN_APPS.test(userAgent)) return true;
  if (/Android/.test(userAgent)) return /; wv\)/.test(userAgent);
  // Real browsers on iOS, also those of other makers, all name Safari.
  return isIos(device) && !device.standalone && !/Safari\//.test(userAgent);
}

/** Whether the user can hand `file` to another app or save it from there. */
export const canShareFile = (file: File): boolean =>
  !!navigator.canShare?.({ files: [file] });

/** Needs a fresh tap. False if the user backed out. */
export async function shareFile(file: File): Promise<boolean> {
  try {
    await navigator.share({ files: [file] });
    return true;
  } catch (err) {
    if ((err as { name?: unknown } | null)?.name === "AbortError") return false;
    throw err;
  }
}
