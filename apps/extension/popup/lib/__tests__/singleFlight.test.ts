import { describe, expect, it, vi } from "vitest";
import { createSingleFlight } from "../singleFlight";

describe("createSingleFlight", () => {
  it("drops overlapping calls while a request is in flight and toggles state around it", async () => {
    const states: boolean[] = [];
    const guard = createSingleFlight((next) => states.push(next));

    let resolvePending!: () => void;
    const action = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolvePending = () => resolve("ok");
        })
    );

    const first = guard.run(action);
    const second = guard.run(action);

    expect(guard.isInFlight()).toBe(true);
    expect(action).toHaveBeenCalledTimes(1);
    expect(states).toEqual([true]);
    await expect(second).resolves.toBeUndefined();

    resolvePending();
    await expect(first).resolves.toBe("ok");
    expect(guard.isInFlight()).toBe(false);
    expect(states).toEqual([true, false]);

    await expect(guard.run(async () => "again")).resolves.toBe("again");
    expect(states).toEqual([true, false, true, false]);
  });

  it("clears the in-flight lock when the request rejects", async () => {
    const states: boolean[] = [];
    const guard = createSingleFlight((next) => states.push(next));

    await expect(
      guard.run(async () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");

    expect(guard.isInFlight()).toBe(false);
    expect(states).toEqual([true, false]);
    await expect(guard.run(async () => "recovered")).resolves.toBe("recovered");
  });
});
