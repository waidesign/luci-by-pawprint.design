function ChildTag({ label }) {
  return <span id="child-tag">{label}</span>;
}

export function ParentChild() {
  return (
    <div id="parent-box" style={{ fontSize: '14px', color: '#1e2428' }}>
      <ChildTag label="Morning shift" />
    </div>
  );
}
