import thor from '../../assets/thor.svg?raw';
import type { Board } from '../shared';
import './plate.css';

export function ThorPlate({ state, width }: { state: Board; width: number }) {
  return (
    <div className="thor" data-state={state} style={{ width }} aria-hidden="true">
      <div dangerouslySetInnerHTML={{ __html: thor }} />
      <div className="glass top peaks">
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
      <div className="glass bottom valley" />
    </div>
  );
}
