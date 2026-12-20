import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { PrefRow, Toggle, ValueControl } from '../src/renderer/kit';

function renderRow(disabled?: boolean) {
  return renderToStaticMarkup(
    createElement(PrefRow, {
      label: 'Video',
      subtitle: 'Stream settings',
      disabled,
      trailing: createElement(
        Fragment,
        null,
        createElement(Toggle, { label: 'Stream', onChange: vi.fn() }),
        createElement(ValueControl, { label: 'Auto', options: ['Auto', 'Manual'] }),
        createElement(ValueControl, { variant: 'field', label: '10' }),
      ),
    }),
  );
}

describe('PrefRow', () => {
  it('makes the controls inert while keeping the label and subtitle accessible', () => {
    const [labels, controls] = renderRow(true).split(' inert=""');
    expect(labels).toContain('Video');
    expect(labels).toContain('Stream settings');
    expect(controls).toContain('role="switch"');
    expect(controls).toContain('<select');
    expect(controls).toContain('<input');
  });

  it('leaves controls interactive by default', () => {
    const markup = renderRow();
    expect(markup).not.toContain('inert');
    expect(markup).not.toContain('disabled');
  });
});
