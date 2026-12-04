import { describe, expect, it } from "vitest";
import { boundedSearch } from "./bounded-search.ts";
describe("bounded native regex search", () => {
  it("keeps case, regex and context semantics without shell evaluation", async () => {
    const result = await boundedSearch([{ path: "中文.txt", content: "before\nALPHA-42\nafter\nother" }],
      { query: "^alpha-\\d+$", regex: true, ignoreCase: true, beforeContext: 1, afterContext: 1, maxMatches: 10 });
    expect(result).toEqual([{ path: "中文.txt", line: 2, text: "ALPHA-42", before: ["before"], after: ["after"] }]);
  });
  it("distinguishes an invalid pattern from no match", async () => {
    await expect(boundedSearch([], { query: "[", regex: true, maxMatches: 10 })).rejects.toThrow("Invalid search");
    expect(await boundedSearch([{ path: "a", content: "b" }], { query: "z", regex: true, maxMatches: 10 })).toEqual([]);
  });
  it("terminates pathological regex work and remains usable", async () => {
    await expect(boundedSearch([{ path: "a", content: `${"a".repeat(100_000)}!` }],
      { query: "^(a+)+$", regex: true, maxMatches: 10 }, 150)).rejects.toThrow("budget");
    expect(await boundedSearch([{ path: "a", content: "abc" }], { query: "abc", maxMatches: 1 })).toHaveLength(1);
  });
});
