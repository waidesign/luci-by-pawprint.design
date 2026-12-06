import { Button } from './Button';
import { Sidebar } from './Sidebar';

export function Layout() {
  return (
    <div id="layout-root" className="layout">
      <Sidebar />
      <Button id="layout-btn-1">Book North</Button>
      <Button id="layout-btn-2">Book South</Button>
    </div>
  );
}
