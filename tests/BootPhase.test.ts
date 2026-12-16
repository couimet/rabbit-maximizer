import { BootPhase } from '../src/services.js';

import { getUniqueString } from '@couimet/dynamic-testing';
import { createMockLogger } from '@couimet/logger-contract-testing';
import { beforeEach, describe, expect, it } from '@jest/globals';

let log: ReturnType<typeof createMockLogger>;

const createBootPhase = () => new BootPhase(log);

describe('BootPhase', () => {
  beforeEach(() => {
    log = createMockLogger();
  });

  it('starts at the starting phase with no detail', () => {
    const bootPhase = createBootPhase();

    expect(bootPhase.snapshot()).toStrictEqual({ phase: 'starting', detail: null });
  });

  it('moves from starting to ready and logs the transition', () => {
    const bootPhase = createBootPhase();

    bootPhase.scanSettled();

    expect(bootPhase.snapshot()).toStrictEqual({ phase: 'ready', detail: null });
    expect(log.info).toHaveBeenCalledWith({ fn: 'BootPhase.scanSettled' }, 'Boot phase ready: the first scan settled');
  });

  it('moves from failed to ready when a later scan settles', () => {
    const bootPhase = createBootPhase();
    bootPhase.scanFailed(new Error(getUniqueString()));

    bootPhase.scanSettled();

    expect(bootPhase.snapshot()).toStrictEqual({ phase: 'ready', detail: null });
    expect(log.info).toHaveBeenCalledTimes(1);
  });

  it('ignores a settle after the phase is ready', () => {
    const bootPhase = createBootPhase();
    bootPhase.scanSettled();

    bootPhase.scanSettled();

    expect(bootPhase.snapshot()).toStrictEqual({ phase: 'ready', detail: null });
    expect(log.info).toHaveBeenCalledTimes(1);
  });

  it('moves from starting to failed and carries the error message', () => {
    const bootPhase = createBootPhase();
    const error = new Error(getUniqueString());

    bootPhase.scanFailed(error);

    expect(bootPhase.snapshot()).toStrictEqual({ phase: 'failed', detail: error.message });
    expect(log.error).toHaveBeenCalledWith({ fn: 'BootPhase.scanFailed', error }, 'Boot phase failed: the first scan raised an error');
  });

  it('stringifies a thrown value that is not an Error', () => {
    const bootPhase = createBootPhase();
    const thrownValue = getUniqueString();

    bootPhase.scanFailed(thrownValue);

    expect(bootPhase.snapshot()).toStrictEqual({ phase: 'failed', detail: thrownValue });
  });

  it('replaces the detail on a second failure without a second log line', () => {
    const bootPhase = createBootPhase();
    bootPhase.scanFailed(new Error(getUniqueString()));
    const laterMessage = getUniqueString();

    bootPhase.scanFailed(new Error(laterMessage));

    expect(bootPhase.snapshot()).toStrictEqual({ phase: 'failed', detail: laterMessage });
    expect(log.error).toHaveBeenCalledTimes(1);
  });

  it('ignores a failure after the phase is ready', () => {
    const bootPhase = createBootPhase();
    bootPhase.scanSettled();

    bootPhase.scanFailed(new Error(getUniqueString()));

    expect(bootPhase.snapshot()).toStrictEqual({ phase: 'ready', detail: null });
    expect(log.error).not.toHaveBeenCalled();
  });
});
