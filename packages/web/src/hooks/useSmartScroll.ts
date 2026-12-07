import { useCallback, useLayoutEffect, useRef, useState } from "react";

export interface SmartScroll {
  containerRef: React.RefObject<HTMLDivElement | null>;
  follow: boolean;
  atBottom: boolean;
  onScroll: () => void;
  scrollToBottom: (behavior?: ScrollBehavior) => void;
}

export function useSmartScroll(scrollKey: string | number): SmartScroll {
  const containerRef = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);
  const [atBottom, setAtBottom] = useState(true);
  const followRef = useRef(true);

  const update = useCallback(() => {
    const element = containerRef.current;

    if (!element) {
      return;
    }

    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    const nearBottom = distance < 96;

    if (followRef.current !== nearBottom) {
      followRef.current = nearBottom;
      setFollow(nearBottom);
    }

    const nextAtBottom = distance < 16;

    if (nextAtBottom !== atBottom) {
      setAtBottom(nextAtBottom);
    }
  }, [atBottom]);

  useLayoutEffect(() => {
    const element = containerRef.current;

    if (!element || !followRef.current) {
      return;
    }

    element.scrollTop = element.scrollHeight;
    setAtBottom(true);
  }, [scrollKey]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const element = containerRef.current;

    if (!element) {
      return;
    }

    followRef.current = true;
    setFollow(true);
    element.scrollTo({ top: element.scrollHeight, behavior });
    setAtBottom(true);
  }, []);

  return { containerRef, follow, atBottom, onScroll: update, scrollToBottom };
}
