export function ListSection() {
  const items = [
    { key: 'alpha', label: 'Alpha Bench' },
    { key: 'beta', label: 'Beta Bench' }
  ];
  return (
    <ul id="keyed-list">
      {items.map((item) => (
        <li key={item.key} id={`list-item-${item.key}`} className="list-item">
          {item.label}
        </li>
      ))}
    </ul>
  );
}
