export function CurrentColorBox({ children }) {
  return (
    <div id="current-color-wrap" className="current-color-wrap" style={{ color: '#1f4e5f' }}>
      <span>Ink</span>
      {children}
    </div>
  );
}
