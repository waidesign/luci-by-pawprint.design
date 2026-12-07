import './ContainerCard.css';

export function ContainerCard() {
  return (
    <div id="cq-layout" className="cq-layout">
      <aside id="cq-sidebar" className="cq-sidebar">
        Sidebar
      </aside>
      <div className="cq-slot">
        <div id="cq-card" className="cq-card">
          Kiln Slot
        </div>
      </div>
    </div>
  );
}
