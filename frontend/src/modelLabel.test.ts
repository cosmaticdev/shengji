import {
  countNumericLeaves,
  customModelLabel,
  formatCount,
} from "./modelLabel";

describe("countNumericLeaves", () => {
  it("counts numeric leaves in nested structures", () => {
    expect(countNumericLeaves(5)).toBe(1);
    expect(countNumericLeaves({ a: 1, b: [2, 3, { c: 4 }] })).toBe(4);
    expect(countNumericLeaves({ a: "x", b: null, c: [true] })).toBe(0);
    expect(countNumericLeaves([])).toBe(0);
    expect(countNumericLeaves({})).toBe(0);
  });
});

describe("formatCount", () => {
  it("formats counts compactly", () => {
    expect(formatCount(999)).toBe("999");
    expect(formatCount(1500)).toBe("1.5K");
    expect(formatCount(1200000)).toBe("1.2M");
  });
});

describe("customModelLabel", () => {
  it("includes name, Custom tag, size, and params", () => {
    expect(
      customModelLabel({
        id: "local-1",
        kind: "browser",
        name: "My Bot",
        size: 1.5 * 1024 * 1024,
        params: 1200000,
        createdAt: 0,
      }),
    ).toBe("My Bot (Custom) (1.5 MiB) (1.2M params)");
  });

  it("omits params when unknown", () => {
    expect(
      customModelLabel({
        id: "local-2",
        kind: "uploaded",
        name: "Weights",
        size: 512,
        createdAt: 0,
      }),
    ).toBe("Weights (Custom) (512 B)");
  });
});
