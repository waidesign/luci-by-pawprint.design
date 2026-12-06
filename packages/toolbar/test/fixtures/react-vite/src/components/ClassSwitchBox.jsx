import { useEffect, useRef, useState } from 'react';

export function ClassSwitchBox() {
  const ref = useRef(null);
  const [compact, setCompact] = useState(false);
  const [flagged, setFlagged] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? el.clientWidth;
      setCompact(w < 400);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return (
    <div>
      <div id="ro-box" ref={ref} className={`ro-box ${compact ? 'is-compact' : 'is-wide'}`}>
        Monitor
      </div>
      <button id="ro-toggle" type="button" onClick={() => setFlagged((v) => !v)}>
        {flagged ? 'Compact' : 'Wide'}
      </button>
    </div>
  );
}
