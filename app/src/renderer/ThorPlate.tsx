import type { Board } from '../shared';
import './plate.css';

export function ThorPlate({ state, width }: { state: Board; width: number }) {
  return (
    <div className="thor" data-state={state} style={{ width }} aria-hidden="true">
      <div className="lid">
        <div className="glass peaks">
          {state === 'unauthorized' && (
            <div className="prompt">
              <b>Allow USB debugging?</b>
              <div>☑ Always allow from this computer</div>
              <div>
                Cancel <b>Allow</b>
              </div>
            </div>
          )}
        </div>
      </div>
      <div className="hinge" />
      <div className="deck">
        <div className="stick" />
        <div className="glass valley" />
        <div className="buttons" />
        <div className="dpad" />
        <div className="stick" />
      </div>
    </div>
  );
}
