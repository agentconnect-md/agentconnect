// Time as a dependency, so tests run the service on a fake clock.
export interface Clock {
  now(): Date
}

export const systemClock: Clock = { now: () => new Date() }
