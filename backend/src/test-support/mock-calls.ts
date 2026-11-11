// Typed access to a vi.fn() mock's first recorded call (fails the test when never called).

export function firstCall<Args extends unknown[]>(mock: { mock: { calls: Args[] } }): Args {
  const call = mock.mock.calls[0];
  if (!call) throw new Error('expected the mock to have been called');
  return call;
}
