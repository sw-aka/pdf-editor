/**
 * What lies on top of the pages at the moment: the page editor and every
 * dialog, in the order they were opened. The back buttons of browsers
 * (`back-guard.ts`) and of the Android app close the top one.
 */

import { useEffect, useEffectEvent } from "react";

type Layer = { close: () => void };

const layers: Layer[] = [];

/** While the calling component is there, going back calls `close`. */
export function useBackToClose(close: () => void) {
  const onBack = useEffectEvent(close);
  useEffect(() => {
    const layer: Layer = { close: () => onBack() };
    layers.push(layer);
    return () => {
      layers.splice(layers.indexOf(layer), 1);
    };
  }, []);
}

/** Close what is on top. False if there was nothing. */
export function closeTopLayer(): boolean {
  const top = layers.at(-1);
  top?.close();
  return top !== undefined;
}
