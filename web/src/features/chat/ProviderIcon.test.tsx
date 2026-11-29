// review F3 (M4): the mark names its provider unless a visible label stands beside it
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ProviderIcon } from './ProviderIcon';

describe('ProviderIcon', () => {
  it('alone it is an image named by the provider', () => {
    render(<ProviderIcon provider="codex" />);
    expect(screen.getByRole('img', { name: 'Codex' })).toBeInTheDocument();
  });

  it('decorative: hidden from assistive technology, no title', () => {
    const { container } = render(<ProviderIcon provider="codex" decorative />);
    expect(screen.queryByRole('img')).toBeNull();
    const svg = container.querySelector('svg')!;
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(svg.querySelector('title')).toBeNull();
    expect(svg).not.toHaveAttribute('aria-label');
  });
});
