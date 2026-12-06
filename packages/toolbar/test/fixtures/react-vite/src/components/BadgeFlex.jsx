export function BadgeFlex() {
  return (
    <div id="badge-flex-section">
      <div className="badge-wrap">
        <span id="centred-badge" className="centred-badge">New</span>
        <button id="badge-btn" type="button" className="primary-btn">Go</button>
      </div>
      <div className="flex-row">
        <button id="flex-btn" type="button" className="primary-btn">
          Save
        </button>
        <div id="flex-sibling" className="flex-sibling">
          Flexible column
        </div>
      </div>
    </div>
  );
}
