/**
 * Video slots (task 16.1). The two chambers render empty `<video>` elements. The comparison engine
 * (task 16.3) reads the refs through `useVideoSlots()` and passes each element to its own player
 * session, so the two players never share an element or a handler.
 */
import { createContext, createElement, useContext, useRef } from 'react';
import type { ReactNode, RefObject } from 'react';

export interface VideoSlots {
  readonly left: RefObject<HTMLVideoElement | null>;
  readonly right: RefObject<HTMLVideoElement | null>;
}

const VideoSlotsContext = createContext<VideoSlots | null>(null);

export function VideoSlotsProvider({ children }: { readonly children: ReactNode }) {
  const left = useRef<HTMLVideoElement | null>(null);
  const right = useRef<HTMLVideoElement | null>(null);
  const slotsRef = useRef<VideoSlots>({ left, right });
  return createElement(VideoSlotsContext.Provider, { value: slotsRef.current }, children);
}

export function useVideoSlots(): VideoSlots {
  const slots = useContext(VideoSlotsContext);
  if (slots === null) throw new Error('useVideoSlots must be used inside <VideoSlotsProvider>');
  return slots;
}
