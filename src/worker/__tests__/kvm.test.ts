import { describe, expect, it } from 'vitest';
import { kvmProblem } from '../detect.js';

const fail = (code: string) => () => { throw Object.assign(new Error(code), { code }); };

describe('kvmProblem', () => {
  it('explains a host without hardware virtualization', () => {
    expect(kvmProblem('/dev/kvm', fail('ENXIO'))).toMatch(/hardware virtualization.*nested virtualization/);
    expect(kvmProblem('/dev/kvm', fail('ENOENT'))).toMatch(/ENOENT/);
  });

  it('explains a permissions problem', () => {
    expect(kvmProblem('/dev/kvm', fail('EACCES'))).toMatch(/kvm group/);
  });
});
