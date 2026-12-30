/**
 * The dev toolbar's Blink button: the same control, in the same place (just before Close), on every
 * mode's bar. It opens and closes the Blink panel. The extension's bar never gets it.
 */
import { useEffect, useState } from 'preact/hooks';
import { Button, IconOnSpec } from '@luci-dev/ui';

export interface BlinkButtonState {
  /** How many things need the person: components, side effects, Figma questions and changes. */
  count: number;
  /** A check is running. */
  checking: boolean;
  /** The Blink panel is open. */
  open: boolean;
}

export interface BlinkButtonProps {
  get: () => BlinkButtonState;
  subscribe: (fn: () => void) => () => void;
  onToggle: () => void;
}

export function BlinkButton(props: BlinkButtonProps) {
  const [state, setState] = useState(props.get);
  useEffect(() => {
    const sync = () => setState(props.get());
    sync();
    return props.subscribe(sync);
  }, []);
  return (
    <>
      <span class="bar-sep" aria-hidden="true" />
      <span class="blink-tool">
        <Button iconOnly size="lg" class="tool" icon={IconOnSpec} label="Blink" badge={state.count || undefined}
          {...(state.count ? { 'aria-label': `Blink (${state.count})` } : {})}
          aria-pressed={state.open} data-action="blink" onClick={props.onToggle} />
        {state.checking && <span class="blink-dot" data-part="blink-dot" aria-hidden="true" />}
      </span>
    </>
  );
}
