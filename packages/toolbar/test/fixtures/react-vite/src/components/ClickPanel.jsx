import { useState } from 'react';

export function ClickPanel() {
  const [open, setOpen] = useState(false);
  return (
    <div id="click-panel-section">
      <button id="open-panel-btn" type="button" onClick={() => setOpen(true)}>
        Open brief
      </button>
      {open ? (
        <div id="opened-panel" className="opened-panel">
          <p id="opened-panel-text">Autumn schedule</p>
        </div>
      ) : null}
    </div>
  );
}
