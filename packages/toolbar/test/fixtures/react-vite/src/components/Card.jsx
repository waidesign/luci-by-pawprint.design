import { useState } from 'react';
import './Card.css';

export function Card({ id, title, actionLabel = 'Reserve', defaultOpen = false }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section id={id} className="card-box">
      <h3 className="card-title">{title}</h3>
      <button type="button" className="card-fixed-btn">
        {actionLabel}
      </button>
      <div className="card-accordion">
        <button
          type="button"
          className="card-acc-btn"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          Details
        </button>
        {open ? <p className="card-acc-body">Studio hours included</p> : null}
      </div>
    </section>
  );
}
