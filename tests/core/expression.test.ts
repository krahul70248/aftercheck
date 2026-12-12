import { describe, expect, it } from "vitest";
import { evaluatePass, ExpressionError, parseExpression, variablesIn } from "../../src/core/expression.js";

describe("pass expressions", () => {
  const vars = { after: 0.19, baseline: 0.184, new_issues: 0, regressed_issues: 2 };

  it.each([
    ["after >= baseline - 0.01", true],
    ["after >= baseline + 0.01", false],
    ["new_issues == 0 and regressed_issues == 0", false],
    ["new_issues == 0 && regressed_issues <= 2", true],
    ["new_issues > 0 or regressed_issues > 1", true],
    ["not (regressed_issues > 1)", false],
    ["!(new_issues != 0)", true],
    ["after >= 18%", true],
    ["abs(after - baseline) < 1%", true],
    ["max(new_issues, regressed_issues) == 2", true],
    ["min(1, 2, 3) == 1", true],
    ["after / baseline >= 0.95", true],
    ["-new_issues == 0", true],
    ["2 + 3 * 4 == 14", true],
    ["(2 + 3) * 4 == 20", true],
    ["true", true],
    ["false or after > .1", true],
  ])("%s → %s", (source, expected) => {
    expect(evaluatePass(source, vars)).toBe(expected);
  });

  it("compares floats with a tolerance", () => {
    expect(evaluatePass("0.1 + 0.2 == 0.3", {})).toBe(true);
  });

  it.each([
    ["", /empty/],
    ["after >=", /ends too early/],
    ["after >= baseline)", /Unexpected/],
    ["after $ 2", /Unexpected "\$"/],
    ["(after > 1", /Expected "\)"/],
  ])("rejects malformed %j", (source, message) => {
    expect(() => parseExpression(source)).toThrow(message);
  });

  it("explains unknown values and functions", () => {
    expect(() => evaluatePass("users > 1", vars)).toThrow(/Unknown value "users". Available: after, baseline/);
    expect(() => evaluatePass("sqrt(after) > 1", vars)).toThrow(/Unknown function "sqrt"/);
  });

  it("needs a true/false result and the right types", () => {
    expect(() => evaluatePass("after - baseline", vars)).toThrow(/needs a comparison/);
    expect(() => evaluatePass("after and baseline", vars)).toThrow(ExpressionError);
    expect(() => evaluatePass("(after > 1) + 1 > 0", vars)).toThrow(/needs a number/);
    expect(() => evaluatePass("abs(1, 2) > 0", vars)).toThrow(/takes 1 argument/);
  });

  it("refuses to divide by zero", () => {
    expect(() => evaluatePass("after / 0 > 1", vars)).toThrow(/Division by zero/);
  });

  it("lists the variables an expression reads", () => {
    expect(variablesIn(parseExpression("after >= baseline * 0.95 and abs(change) < 1"))).toEqual(["after", "baseline", "change"]);
  });

  it("recognizes own metric names that match Object.prototype properties", () => {
    expect(evaluatePass("constructor == 1 and toString == 2", { constructor: 1, toString: 2 })).toBe(true);
    expect(() => evaluatePass("constructor > 0", {})).toThrow(/Unknown value "constructor"/);
    expect(() => evaluatePass("toString() == 1", {})).toThrow(/Unknown function "toString"/);
    const inherited = Object.create({ metric: 42 }) as Record<string, number>;
    expect(() => evaluatePass("metric > 0", inherited)).toThrow(/Unknown value "metric"/);
  });

  it.each([NaN, Infinity, -Infinity])("rejects non-finite metric %s", (value) => {
    expect(() => evaluatePass("value != value", { value })).toThrow(ExpressionError);
  });

  it("rejects numeric overflow before marking a check as passed", () => {
    expect(() => evaluatePass("value * value > 0", { value: 1e308 })).toThrow(ExpressionError);
    expect(() => evaluatePass("value / tiny > 0", { value: 1e308, tiny: 1e-308 })).toThrow(ExpressionError);
    expect(() => evaluatePass("9".repeat(400) + " > 0", {})).toThrow(ExpressionError);
  });

  it("never evaluates JavaScript", () => {
    expect(() => evaluatePass("process.exit(1)", {})).toThrow(ExpressionError);
    expect(() => evaluatePass("constructor.constructor('x')()", {})).toThrow(ExpressionError);
  });
});
