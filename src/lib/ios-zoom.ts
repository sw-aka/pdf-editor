/**
 * Safari on iPhone zooms into every text field with letters smaller than 16 px
 * and does not zoom back. In the page editor that happens with every text box,
 * whose letters are as small as on the page, and pushes the tools off screen.
 *
 * `maximum-scale` stops that. Safari on iPhone still lets people pinch the page
 * larger, but browsers on Android would not, so it is only added on iOS.
 * Known limit: the browser inside another iOS app may stop pinching as well.
 */

type Device = Pick<Navigator, "userAgent" | "platform" | "maxTouchPoints">;

export function isIos(device: Device): boolean {
  if (/iPhone|iPad|iPod/.test(device.userAgent)) return true;
  // An iPad calls itself a Mac, but no Mac has a touch screen.
  return device.platform === "MacIntel" && device.maxTouchPoints > 1;
}

export function stopZoomIntoFields(device: Device = navigator) {
  if (!isIos(device)) return;
  const viewport = document.querySelector<HTMLMetaElement>(
    'meta[name="viewport"]'
  );
  if (!viewport || viewport.content.includes("maximum-scale")) return;
  viewport.content += ", maximum-scale=1";
}
