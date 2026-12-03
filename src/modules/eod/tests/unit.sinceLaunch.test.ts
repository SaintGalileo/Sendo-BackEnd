/**
 * The reporting views default to everything since launch, never to a fixed number of days.
 */
import { describe, expect, it } from 'vitest';

import { sinceLaunchWindow } from '../coverage';

const at = (iso: string) => new Date(`${iso}T10:00:00Z`);

describe('sinceLaunchWindow', () => {
  it('starts on the launch day and ends today', () => {
    expect(sinceLaunchWindow(at('2026-12-03'))).toEqual({ from: '2026-12-02', to: '2026-12-03' });
  });

  it('keeps growing past two weeks instead of rolling forward', () => {
    expect(sinceLaunchWindow(at('2027-02-10'))).toEqual({ from: '2026-12-02', to: '2027-02-10' });
  });

  it('collapses to today before launch, so the range is never reversed', () => {
    expect(sinceLaunchWindow(at('2026-11-20'))).toEqual({ from: '2026-11-20', to: '2026-11-20' });
  });
});
