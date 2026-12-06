import './Button.css';

export function Button({ id, children, onClick }) {
  return (
    <button id={id} type="button" className="accent-btn" onClick={onClick}>
      {children}
    </button>
  );
}
