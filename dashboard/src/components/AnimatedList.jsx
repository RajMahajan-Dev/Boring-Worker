'use client';

import { useEffect, useRef, useState } from 'react';
import { animate, useMotionValue, useReducedMotion } from 'motion/react';
import { HugeiconsIcon } from '@hugeicons/react';
import './AnimatedList.css';

const BUTTON_DELAY = 0.05;

const EASE_OUT = [0.23, 1, 0.32, 1];
const EASE_IN_OUT = [0.77, 0, 0.175, 1];
const SPRING = { type: 'spring', duration: 0.55, bounce: 0.15 };

const SCROLL_DURATION = 0.4;
const SCROLL_EASE = EASE_IN_OUT;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const ChevronRightIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m9 18 6-6-6-6" />
  </svg>
);

const MinusIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5 12h14" />
  </svg>
);

export function AnimatedList({
  items = [],
  onItemSelect,
  renderItem,
  theme = 'dark',
  maxHeight = '60vh',
  width,
  className = ''
}) {
  const [heights, setHeights] = useState({});
  const [frames, setFrames] = useState({});
  const [open, setOpen] = useState({});
  const [focusedIndex, setFocusedIndex] = useState(null);
  const reduce = useReducedMotion();
  const indicatorRef = useRef(null);
  const ringRef = useRef(null);
  const listRef = useRef(null);
  const itemsRef = useRef(null);

  const scrollIndex = useMotionValue(0);
  const indicatorY = useMotionValue(0);
  const indicatorHeight = useMotionValue(0);
  const indicatorOpacity = useMotionValue(0);

  useEffect(() => {
    if (!listRef.current) return;
    const { height: itemHeight } = listRef.current.getBoundingClientRect();
    if (itemHeight > 0) {
      scrollIndex.set(0);
    }
  }, []);

  const scrollTo = index => {
    const { height: itemHeight } = listRef.current.getBoundingClientRect();
    if (itemHeight > 0) {
      animate(scrollIndex, index, { duration: SCROLL_DURATION, ease: SCROLL_EASE });
    }
  };

  const handleItemEnter = (entry, index) => {
    const h = entry.target.getBoundingClientRect().height;
    setHeights(prev => ({ ...prev, [index]: h }));
    if (index === focusedIndex) {
      animate(indicatorY, index * h, SPRING);
      animate(indicatorHeight, h, SPRING);
      animate(indicatorOpacity, 1, { duration: 0.2, ease: EASE_OUT });
    }
  };

  const handleItemExit = index => {
    if (focusedIndex === index) {
      animate(indicatorOpacity, 0, { duration: 0.15, ease: EASE_IN_OUT });
    }
  };

  const handleFocus = index => {
    setFocusedIndex(index);
    const h = heights[index] || 0;
    animate(indicatorY, index * h, SPRING);
    animate(indicatorHeight, h, SPRING);
    animate(indicatorOpacity, 1, { duration: 0.2, ease: EASE_OUT });
    scrollTo(index);
  };

  const handleBlur = () => {
    animate(indicatorOpacity, 0, { duration: 0.15, ease: EASE_IN_OUT });
  };

  const toggleOpen = index => {
    setOpen(prev => ({ ...prev, [index]: !prev[index] }));
    setTimeout(() => {
      const h = itemsRef.current?.[index]?.getBoundingClientRect().height;
      if (h) {
        animate(indicatorHeight, h, SPRING);
      }
    }, 0);
  };

  const indicatorStyle = {
    transform: indicatorY.get().toFixed(2) !== '0' ? `translateY(${indicatorY}px)` : 'none',
    height: indicatorHeight.get().toFixed(2) !== '0' ? `${indicatorHeight}px` : 'auto',
    opacity: indicatorOpacity.get()
  };

  return (
    <div
      ref={listRef}
      className={`animated-list ${theme} ${className}`}
      style={{ maxHeight, width, '--al-item-height': 'auto' }}
      role="list"
      aria-label="Animated list"
    >
      <div className="animated-list__container">
        <ul className="animated-list__list">
          {items.map((entry, index) => {
            const isOpen = open[index];
            const ChevronRightIcon = () => (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m9 18 6-6-6-6" />
              </svg>
            );
            const MinusIcon = () => (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M5 12h14" />
              </svg>
            );
            const content = renderItem
              ? renderItem(entry, index, isOpen, () => toggleOpen(index))
              : (
                <>
                  <span className="animated-list__title">{entry.title}</span>
                  {entry.description && <span className="animated-list__description">{entry.description}</span>}
                  {entry.meta && <span className="animated-list__meta">{entry.meta}</span>}
                  {isOpen && <ChevronRightIcon />}
                  {!isOpen && <MinusIcon />}
                </>
              );

            return (
              <li
                ref={el => { itemsRef.current = itemsRef.current || []; itemsRef.current[index] = el; }}
                key={entry.id}
                className="animated-list__item"
                role="listitem"
                tabIndex={0}
                onMouseEnter={() => handleItemEnter({ target: itemsRef.current[index] }, index)}
                onMouseLeave={() => handleItemExit(index)}
                onFocus={() => handleFocus(index)}
                onBlur={handleBlur}
                onClick={() => onItemSelect?.(entry, index)}
                style={{
                  '--al-height': heights[index] ? `${heights[index]}px` : 'auto'
                }}
              >
                <div className="animated-list__content">
                  {content}
                </div>
                <span className="animated-list__rim" aria-hidden="true" />
              </li>
            );
          })}
          <span ref={indicatorRef} className="animated-list__indicator" aria-hidden="true" style={indicatorStyle}>
            <span ref={ringRef} className="animated-list__ring" />
          </span>
        </ul>
      </div>
      {false && <span className="animated-list__frame-rim" aria-hidden="true" />}
    </div>
  );
}

export default AnimatedList;